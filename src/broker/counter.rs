use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use async_trait::async_trait;
use sha2::{Digest, Sha256};
#[cfg(test)]
use tokio::sync::mpsc;
use tokio::{
    sync::{oneshot, watch},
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
        coding::{EffectChallenge, EffectReceipt, EffectTarget},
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

fn permits(grant: &EffectTarget, command: &HostCommand) -> bool {
    match command {
        HostCommand::InspectEffect { target } => grant.permits_inspection(target),
        HostCommand::Prepare { target } => grant.same_dispatch(target),
        HostCommand::Apply { challenge } => grant.same_dispatch(&challenge.target),
        _ => false,
    }
}

impl EffectTarget {
    fn current(&self, connection: Option<Uuid>, floor: &dyn CounterFloor) -> bool {
        connection == Some(self.route.connection_id)
            && floor.permits(self.route.coordinator_id, self.route.owner_epoch)
    }
}

pub(super) struct Authority {
    writer: Weak<Runtime>,
    grants: Arc<[EffectTarget]>,
    version: u16,
    local: Option<Arc<Link>>,
}

impl Broker {
    pub(super) fn effect_version(
        &self,
        node: &AgentNode,
        channel: Option<&Channel>,
    ) -> Option<u16> {
        let policy = self.counter.as_ref()?;
        let version = node.capabilities.as_ref()?.counter_version?;
        (version == policy.version && channel?.bind_counter(policy.grants.first()?).is_some())
            .then_some(version)
    }

    pub(super) fn counter_writer(
        &self,
        command: &HostCommand,
        channel: Option<&Channel>,
    ) -> Option<Arc<Runtime>> {
        let target = target(command)?;
        let authority = self.counter.as_ref()?;
        let writer = authority.writer.upgrade()?;
        let grant = authority
            .grants
            .iter()
            .find(|grant| permits(grant, command))?;
        (channel?.bind_counter(grant).as_ref() == Some(target)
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
            let Some(writer) = self.counter_writer(&command, Some(channel)) else {
                return not_started();
            };
            return link.execute(&command, &cancelled, Some(&writer)).await;
        }
        let (reply, received) = oneshot::channel();
        {
            let peers = self.peers.lock().await;
            let Some(peer) = peers.get(host_id) else {
                return not_started();
            };
            if !peer.counter_ready
                || self
                    .counter_writer(&command, peer.coding.as_deref())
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
                    permits(&proof.target, command)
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

struct State {
    connection: Option<Uuid>,
    slots: Vec<Slot>,
}

impl State {
    fn reconnect(&mut self, connection: Option<Uuid>) {
        self.connection = connection;
        for slot in &mut self.slots {
            if matches!(slot, Slot::Prepared { .. }) {
                *slot = Slot::Empty;
            }
        }
    }
}

#[async_trait]
pub(crate) trait Sink: Send + Sync {
    fn version(&self) -> u16;
    fn remaining(&self) -> Option<Duration>;
    async fn deliver(
        &self,
        index: usize,
        challenge: &EffectChallenge,
        receipt: &mut EffectReceipt,
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<()>;
}

#[cfg(test)]
#[async_trait]
impl Sink for mpsc::UnboundedSender<EffectReceipt> {
    fn version(&self) -> u16 {
        crate::protocol::coding::COUNTER_VERSION
    }
    fn remaining(&self) -> Option<Duration> {
        Some(LIMIT)
    }
    async fn deliver(
        &self,
        _: usize,
        _: &EffectChallenge,
        receipt: &mut EffectReceipt,
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<()> {
        ensure!(current(), "Counter revoked");
        self.send(receipt.clone())
            .map_err(|_| anyhow::anyhow!("Counter unavailable"))
    }
}

struct Receiver {
    grants: Arc<[EffectTarget]>,
    boot: Uuid,
    ttl: Duration,
    floor: Box<dyn CounterFloor>,
    state: Mutex<State>,
    sink: Arc<dyn Sink>,
}

impl Receiver {
    #[cfg(any(test, target_os = "linux"))]
    fn new(
        floor: impl CounterFloor + 'static,
        grants: Vec<EffectTarget>,
        ttl: Duration,
        sink: Arc<dyn Sink>,
    ) -> Arc<Self> {
        let slots = grants.iter().map(|_| Slot::Empty).collect();
        Arc::new(Self {
            grants: grants.into(),
            boot: Uuid::new_v4(),
            ttl,
            floor: Box::new(floor),
            state: Mutex::new(State {
                connection: None,
                slots,
            }),
            sink,
        })
    }

    fn index(&self, command: &HostCommand) -> Option<usize> {
        self.grants.iter().position(|grant| permits(grant, command))
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) async fn prepare_and_apply(
    floor: impl CounterFloor + 'static,
    target: EffectTarget,
    sink: Arc<dyn Sink>,
) -> Result<HostResult> {
    let receiver = Receiver::new(floor, vec![target.clone()], LIMIT, sink);
    let link = Link::open(&receiver, target.clone())?;
    let (_, cancelled) = watch::channel(false);
    let prepare = HostCommand::Prepare {
        target: Box::new(target),
    };
    let HostResult::Prepared { challenge } = link.execute(&prepare, &cancelled, None).await else {
        anyhow::bail!("Expected a prepared challenge");
    };
    Ok(link
        .execute(&HostCommand::Apply { challenge }, &cancelled, None)
        .await)
}

struct Link {
    receiver: Arc<Receiver>,
    connection: Uuid,
    epoch: Option<OwnerEpoch>,
}

enum Claim {
    Reply(Box<HostResult>),
    Consumed {
        index: usize,
        receipt: Box<EffectReceipt>,
        deadline: Instant,
    },
}

impl Link {
    fn open(receiver: &Arc<Receiver>, target: EffectTarget) -> Result<Arc<Self>> {
        let connection = target.route.connection_id;
        let mut state = receiver
            .state
            .lock()
            .ok()
            .context("Effect receiver unavailable")?;
        ensure!(
            receiver
                .floor
                .permits(target.route.coordinator_id, target.route.owner_epoch),
            "Counter registration is below the owner floor"
        );
        state.reconnect(Some(connection));
        Ok(Arc::new(Self {
            receiver: receiver.clone(),
            connection,
            epoch: target.route.owner_epoch,
        }))
    }

    fn claim(
        &self,
        command: &HostCommand,
        cancelled: &watch::Receiver<bool>,
        writer: Option<&Runtime>,
    ) -> Claim {
        let reply = |result| Claim::Reply(Box::new(result));
        let Some(target) = target(command) else {
            return reply(not_started());
        };
        let Some(index) = self.receiver.index(command) else {
            return reply(not_started());
        };
        let Ok(mut state) = self.receiver.state.lock() else {
            return reply(unavailable());
        };
        if target.route.connection_id != self.connection
            || target.route.owner_epoch != self.epoch
            || !target.current(state.connection, &*self.receiver.floor)
            || writer.is_some_and(|owner| !owner.active_coding_writer())
            || (*cancelled.borrow() && !matches!(command, HostCommand::Apply { .. }))
        {
            return reply(not_started());
        }
        if let HostCommand::InspectEffect { target } = command {
            let receipt = match &state.slots[index] {
                Slot::Spent(receipt) => receipt.clone(),
                _ => None,
            };
            return reply(HostResult::Inspected {
                target: target.clone(),
                receipt,
            });
        }
        if !state.slots[..index]
            .iter()
            .all(|slot| matches!(slot, Slot::Spent(Some(_))))
        {
            return reply(not_started());
        }
        let slot = &mut state.slots[index];
        if matches!(slot, Slot::Spent(_)) {
            return reply(unavailable());
        }
        let Some(remaining) = self.receiver.sink.remaining() else {
            return reply(not_started());
        };
        let Some(now) = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|time| u64::try_from(time.as_millis()).ok())
        else {
            return reply(not_started());
        };
        if let Slot::Prepared {
            challenge,
            deadline,
        } = slot
            && (Instant::now() >= *deadline || now >= challenge.expires_at_ms)
        {
            *slot = Slot::Empty;
        }
        match (&*slot, command) {
            (Slot::Empty, HostCommand::Prepare { .. }) => {
                let ttl = self.receiver.ttl.min(LIMIT).min(remaining);
                let challenge = Box::new(EffectChallenge {
                    target: target.clone(),
                    nonce: Uuid::new_v4(),
                    receiver_boot: self.receiver.boot,
                    expires_at_ms: now.saturating_add(ttl.as_millis() as u64),
                });
                *slot = Slot::Prepared {
                    challenge: challenge.clone(),
                    deadline: Instant::now() + ttl,
                };
                reply(HostResult::Prepared { challenge })
            }
            (
                Slot::Prepared {
                    challenge,
                    deadline,
                },
                HostCommand::Apply {
                    challenge: presented,
                },
            ) if challenge == presented => {
                let Some(challenge_digest) = digest(challenge.nonce) else {
                    return reply(not_started());
                };
                let receipt = Box::new(EffectReceipt {
                    target: target.clone(),
                    receiver_boot: self.receiver.boot,
                    challenge_digest,
                    receipt_id: Uuid::new_v4(),
                    proof: None,
                });
                let deadline = *deadline;
                *slot = Slot::Spent(None);
                if *cancelled.borrow() {
                    return reply(not_started());
                }
                Claim::Consumed {
                    index,
                    receipt,
                    deadline,
                }
            }
            _ => reply(not_started()),
        }
    }

    async fn execute(
        &self,
        command: &HostCommand,
        cancelled: &watch::Receiver<bool>,
        writer: Option<&Runtime>,
    ) -> HostResult {
        let (index, mut receipt, deadline) = match self.claim(command, cancelled, writer) {
            Claim::Reply(result) => return *result,
            Claim::Consumed {
                index,
                receipt,
                deadline,
            } => (index, receipt, deadline),
        };
        let HostCommand::Apply { challenge } = command else {
            return unavailable();
        };
        let current = || {
            Instant::now() < deadline
                && !*cancelled.borrow()
                && writer.is_none_or(Runtime::active_coding_writer)
                && self.receiver.state.lock().is_ok_and(|state| {
                    challenge
                        .target
                        .current(state.connection, &*self.receiver.floor)
                })
        };
        if self
            .receiver
            .sink
            .deliver(index, challenge, &mut receipt, &current)
            .await
            .is_err()
        {
            return unavailable();
        }
        let Ok(mut state) = self.receiver.state.lock() else {
            return unavailable();
        };
        state.slots[index] = Slot::Spent(Some(receipt.clone()));
        HostResult::Applied { receipt }
    }

    fn disconnect(&self) {
        if let Ok(mut state) = self.receiver.state.lock()
            && state.connection == Some(self.connection)
        {
            state.reconnect(None);
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.disconnect();
    }
}

#[derive(Default)]
pub struct WorkerCounter {
    installed: Option<Arc<Receiver>>,
    link: Option<Arc<Link>>,
}

impl Drop for WorkerCounter {
    fn drop(&mut self) {
        if let Some(link) = &self.link {
            link.disconnect();
        }
    }
}

impl Broker {
    #[cfg(test)]
    pub(super) fn install_counter(
        &mut self,
        runtime: &Arc<Runtime>,
        floor: impl CounterFloor + 'static,
        grant: EffectTarget,
        ttl: Duration,
    ) -> Result<(WorkerCounter, mpsc::UnboundedReceiver<EffectReceipt>)> {
        ensure!(
            grant.action == crate::protocol::coding::EffectAction::Counter,
            "Wrong counter action"
        );
        let (consumed, receiver) = mpsc::unbounded_channel();
        Ok((
            self.install_effects(
                runtime,
                Receiver::new(floor, vec![grant], ttl, Arc::new(consumed)),
            )?,
            receiver,
        ))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn install_ordered(
        &mut self,
        runtime: &Arc<Runtime>,
        floor: impl CounterFloor + 'static,
        grants: Vec<EffectTarget>,
        sink: Arc<dyn Sink>,
    ) -> Result<WorkerCounter> {
        ensure!(self.counter.is_none(), "Effect receiver already installed");
        self.install_effects(runtime, Receiver::new(floor, grants, LIMIT, sink))
    }

    #[cfg(any(test, target_os = "linux"))]
    fn install_effects(
        &mut self,
        runtime: &Arc<Runtime>,
        receiver: Arc<Receiver>,
    ) -> Result<WorkerCounter> {
        let local = match &self.local_coding {
            Some((channel, _)) => {
                let offer = self
                    .local
                    .as_ref()
                    .and_then(|node| node.capabilities.as_ref());
                ensure!(
                    offer.and_then(|caps| caps.counter_version) == Some(receiver.sink.version()),
                    "Local effects disabled"
                );
                let first = receiver.grants.first().context("Missing grant")?;
                let target = channel
                    .bind_counter(first)
                    .context("Wrong local effect registration")?;
                Some(Link::open(&receiver, target)?)
            }
            None => None,
        };
        self.counter = Some(Authority {
            writer: Arc::downgrade(runtime),
            grants: receiver.grants.clone(),
            version: receiver.sink.version(),
            local,
        });
        Ok(WorkerCounter::installed(receiver))
    }
}

impl WorkerCounter {
    #[cfg(any(test, target_os = "linux"))]
    fn installed(receiver: Arc<Receiver>) -> Self {
        Self {
            installed: Some(receiver),
            link: None,
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn ordered(
        floor: impl CounterFloor + 'static,
        grants: Vec<EffectTarget>,
        sink: Arc<dyn Sink>,
    ) -> Self {
        Self::installed(Receiver::new(floor, grants, LIMIT, sink))
    }

    pub fn connection(&self) -> Self {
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
                && self
                    .installed
                    .as_ref()
                    .is_some_and(|receiver| receiver.sink.version() == version)
                && offer.and_then(|capabilities| capabilities.counter_version) == Some(version),
            "Invalid counter negotiation"
        );
        let counter = self.installed.as_ref().context("No counter installed")?;
        let first = counter.grants.first().context("Missing effect grant")?;
        let target = reader
            .and_then(|reader| reader.bind_counter(first, connection_id))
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
                link.execute(&command, &cancelled, None).await
            })
            .map(Some)
    }
}
