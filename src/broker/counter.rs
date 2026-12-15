//! Counter qualification only. Neither the runtime nor the worker wire can install a grant.

use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::timeout,
};
use uuid::Uuid;

use super::{
    Broker, Effect, not_started,
    observations::{Channel, Reader},
    unavailable,
};
use crate::{
    coordinator_id::CoordinatorId,
    failover::{OwnerEpoch, Sha256Hex},
    host::effects::{Admission, HostEffects},
    protocol::{
        AgentNode, HostCommand, HostResult, WorkerCapabilities,
        coding::{COUNTER_VERSION, EffectChallenge, EffectReceipt, EffectTarget},
    },
    runtime::Runtime,
};

const LIMIT: Duration = Duration::from_secs(15);

pub(super) fn target(command: &HostCommand) -> Option<&EffectTarget> {
    match command {
        HostCommand::Prepare { target } | HostCommand::InspectEffect { target } => Some(target),
        HostCommand::Apply { challenge } => Some(&challenge.target),
        _ => None,
    }
}

pub(crate) trait CounterFloor: Send + Sync {
    fn permits(&self, coordinator: CoordinatorId, epoch: Option<OwnerEpoch>) -> bool;
}

impl EffectTarget {
    fn current(&self, connection: Option<Uuid>, floor: &dyn CounterFloor) -> bool {
        connection == Some(self.route.connection_id)
            && floor.permits(self.route.coordinator_id, self.route.owner_epoch)
    }
}

pub(super) struct Authority {
    writer: Weak<Runtime>,
    grant: EffectTarget,
    local: Option<Arc<Link>>,
}

impl Broker {
    pub(super) fn counter_ready(&self, node: &AgentNode, channel: Option<&Channel>) -> bool {
        let (Some(authority), Some(channel)) = (&self.counter, channel) else {
            return false;
        };
        node.capabilities
            .as_ref()
            .and_then(|offer| offer.counter_version)
            == Some(COUNTER_VERSION)
            && channel.bind_counter(&authority.grant).is_some()
    }

    pub(super) fn counter_writer(
        &self,
        target: &EffectTarget,
        channel: Option<&Channel>,
    ) -> Option<Arc<Runtime>> {
        let authority = self.counter.as_ref()?;
        let writer = authority.writer.upgrade()?;
        (channel?.bind_counter(&authority.grant).as_ref() == Some(target)
            && writer.coordinator_id() == target.route.coordinator_id
            && writer.owner_epoch() == target.route.owner_epoch
            && writer.active_coding_writer())
        .then_some(writer)
    }

    pub(super) async fn dispatch_counter(
        &self,
        host_id: &str,
        command: HostCommand,
        cancelled: watch::Receiver<bool>,
    ) -> HostResult {
        let Some(request) = target(&command) else {
            return not_started();
        };
        if request.route.host_id != host_id || *cancelled.borrow() {
            return not_started();
        }
        if let Some((channel, _)) = &self.local_coding
            && channel.route.host_id == host_id
        {
            let Some(link) = self
                .counter
                .as_ref()
                .and_then(|authority| authority.local.as_ref())
            else {
                return not_started();
            };
            let Some(writer) = self.counter_writer(request, Some(channel)) else {
                return not_started();
            };
            return link.execute(&command, &cancelled, Some(&writer));
        }
        let (reply, received) = oneshot::channel();
        {
            let peers = self.peers.lock().await;
            let Some(peer) = peers.get(host_id) else {
                return not_started();
            };
            if !peer.counter_ready
                || self
                    .counter_writer(request, peer.coding.as_deref())
                    .is_none()
                || peer
                    .calls
                    .try_send(Effect {
                        command: command.clone(),
                        reply,
                        cancelled,
                    })
                    .is_err()
            {
                return not_started();
            }
        }
        match timeout(LIMIT, received).await {
            Ok(Ok(result)) if correlated(&command, &result) => result,
            _ => unavailable(),
        }
    }
}

fn digest(nonce: Uuid) -> Option<Sha256Hex> {
    hex::encode(Sha256::digest(nonce.to_string()))
        .try_into()
        .ok()
}

fn correlated(command: &HostCommand, result: &HostResult) -> bool {
    match (command, result) {
        (HostCommand::Prepare { target }, HostResult::Prepared { challenge }) => {
            challenge.target == **target
                && !challenge.receiver_boot.is_nil()
                && !challenge.nonce.is_nil()
        }
        (HostCommand::Apply { challenge }, HostResult::Applied { receipt }) => {
            receipt.target == challenge.target
                && receipt.receiver_boot == challenge.receiver_boot
                && digest(challenge.nonce).as_ref() == Some(&receipt.challenge_digest)
                && !receipt.receipt_id.is_nil()
        }
        (
            HostCommand::InspectEffect { target },
            HostResult::Inspected {
                target: observed,
                receipt,
            },
        ) => {
            target == observed
                && receipt.as_ref().is_none_or(|proof| {
                    proof.target.same_dispatch(target)
                        && !proof.receiver_boot.is_nil()
                        && !proof.receipt_id.is_nil()
                })
        }
        (
            _,
            HostResult::Failed {
                delivery: Some(_), ..
            },
        ) => true,
        _ => false,
    }
}

#[derive(Default)]
enum Slot {
    #[default]
    Empty,
    Prepared {
        challenge: Box<EffectChallenge>,
        deadline: Instant,
    },
    Spent(Option<Box<EffectReceipt>>),
}

#[derive(Default)]
struct State {
    connection: Option<Uuid>,
    slot: Slot,
}

impl State {
    fn reconnect(&mut self, connection: Option<Uuid>) {
        self.connection = connection;
        if matches!(self.slot, Slot::Prepared { .. }) {
            self.slot = Slot::Empty;
        }
    }
}

struct Counter {
    grant: EffectTarget,
    boot: Uuid,
    ttl: Duration,
    floor: Box<dyn CounterFloor>,
    state: Mutex<State>,
    consumed: mpsc::UnboundedSender<EffectReceipt>,
}

struct Link {
    counter: Arc<Counter>,
    target: EffectTarget,
}

impl Link {
    fn open(counter: &Arc<Counter>, target: EffectTarget) -> Result<Arc<Self>> {
        let mut state = counter
            .state
            .lock()
            .ok()
            .context("Counter is unavailable")?;
        state.reconnect(Some(target.route.connection_id));
        Ok(Arc::new(Self {
            counter: counter.clone(),
            target,
        }))
    }

    fn execute(
        &self,
        command: &HostCommand,
        cancelled: &watch::Receiver<bool>,
        writer: Option<&Runtime>,
    ) -> HostResult {
        let Ok(mut state) = self.counter.state.lock() else {
            return unavailable();
        };
        if target(command) != Some(&self.target)
            || !self.target.current(state.connection, &*self.counter.floor)
            || writer.is_some_and(|owner| !owner.active_coding_writer())
            || (*cancelled.borrow() && !matches!(command, HostCommand::Apply { .. }))
        {
            return not_started();
        }
        if let HostCommand::InspectEffect { target } = command {
            let receipt = match &state.slot {
                Slot::Spent(receipt) => receipt.clone(),
                _ => None,
            };
            return HostResult::Inspected {
                target: target.clone(),
                receipt,
            };
        }
        let Some(now) = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|time| u64::try_from(time.as_millis()).ok())
        else {
            return not_started();
        };
        if let Slot::Prepared {
            challenge,
            deadline,
        } = &state.slot
            && (Instant::now() >= *deadline || now >= challenge.expires_at_ms)
        {
            state.slot = Slot::Empty;
        }
        match (&state.slot, command) {
            (Slot::Empty, HostCommand::Prepare { .. }) => {
                let ttl = self.counter.ttl.min(LIMIT);
                let challenge = Box::new(EffectChallenge {
                    target: self.target.clone(),
                    nonce: Uuid::new_v4(),
                    receiver_boot: self.counter.boot,
                    expires_at_ms: now.saturating_add(ttl.as_millis() as u64),
                });
                state.slot = Slot::Prepared {
                    challenge: challenge.clone(),
                    deadline: Instant::now() + ttl,
                };
                HostResult::Prepared { challenge }
            }
            (
                Slot::Prepared { challenge, .. },
                HostCommand::Apply {
                    challenge: presented,
                },
            ) if challenge == presented => {
                let Some(challenge_digest) = digest(challenge.nonce) else {
                    return not_started();
                };
                let receipt = Box::new(EffectReceipt {
                    target: self.target.clone(),
                    receiver_boot: self.counter.boot,
                    challenge_digest,
                    receipt_id: Uuid::new_v4(),
                });
                state.slot = Slot::Spent(None);
                if *cancelled.borrow() {
                    return not_started();
                }
                if self.counter.consumed.send(*receipt.clone()).is_err() {
                    return unavailable();
                }
                state.slot = Slot::Spent(Some(receipt.clone()));
                HostResult::Applied { receipt }
            }
            (Slot::Spent(_), _) => unavailable(),
            _ => not_started(),
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        if let Ok(mut state) = self.counter.state.lock()
            && state.connection == Some(self.target.route.connection_id)
        {
            state.reconnect(None);
        }
    }
}

#[derive(Default)]
pub struct WorkerCounter {
    installed: Option<Arc<Counter>>,
    link: Option<Arc<Link>>,
}

#[cfg(test)]
impl Broker {
    pub(super) fn install_counter(
        &mut self,
        runtime: &Arc<Runtime>,
        floor: impl CounterFloor + 'static,
        grant: EffectTarget,
        ttl: Duration,
    ) -> Result<(WorkerCounter, mpsc::UnboundedReceiver<EffectReceipt>)> {
        let (consumed, receiver) = mpsc::unbounded_channel();
        let counter = Arc::new(Counter {
            grant: grant.clone(),
            boot: Uuid::new_v4(),
            ttl,
            floor: Box::new(floor),
            state: Mutex::default(),
            consumed,
        });
        let local = match &self.local_coding {
            Some((channel, _)) => {
                let offer = self
                    .local
                    .as_ref()
                    .and_then(|node| node.capabilities.as_ref());
                ensure!(
                    offer.and_then(|caps| caps.counter_version) == Some(COUNTER_VERSION),
                    "Local counter disabled"
                );
                let target = channel
                    .bind_counter(&grant)
                    .context("Wrong local counter registration")?;
                Some(Link::open(&counter, target)?)
            }
            None => None,
        };
        self.counter = Some(Authority {
            writer: Arc::downgrade(runtime),
            grant,
            local,
        });
        Ok((
            WorkerCounter {
                installed: Some(counter),
                link: None,
            },
            receiver,
        ))
    }
}

impl WorkerCounter {
    #[cfg(test)]
    pub(super) fn connection(&self) -> Self {
        Self {
            installed: self.installed.clone(),
            link: None,
        }
    }

    pub fn acknowledge(
        &mut self,
        offer: Option<&WorkerCapabilities>,
        reader: Option<&Reader>,
        connection_id: Uuid,
        version: u16,
    ) -> Result<()> {
        ensure!(
            self.link.is_none()
                && version == COUNTER_VERSION
                && offer.and_then(|capabilities| capabilities.counter_version) == Some(version),
            "Invalid counter negotiation"
        );
        let counter = self.installed.as_ref().context("No counter installed")?;
        let target = reader
            .and_then(|reader| reader.bind_counter(&counter.grant, connection_id))
            .context("Counter registration differs from the grant")?;
        self.link = Some(Link::open(counter, target)?);
        Ok(())
    }

    pub fn spawn(
        &self,
        effects: &mut HostEffects,
        call_id: &str,
        command: &HostCommand,
    ) -> Result<Option<Admission>> {
        if target(command).is_none() {
            return Ok(None);
        }
        let link = self.link.as_ref().map(Arc::downgrade);
        let command = command.clone();
        effects
            .spawn(call_id.to_owned(), |cancelled| async move {
                let Some(link) = link.and_then(|link| link.upgrade()) else {
                    return not_started();
                };
                link.execute(&command, &cancelled, None)
            })
            .map(Some)
    }
}
