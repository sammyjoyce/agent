mod reader;

pub use reader::{Reader, WorkerEvents};

use std::{collections::HashMap, sync::Arc, time::Duration};

use tokio::{
    sync::{Mutex, Semaphore, broadcast, watch},
    time::{Instant, timeout, timeout_at},
};
use uuid::Uuid;

use crate::protocol::coding::{
    AnomalyPage, AnomalyRead, CodingEndpoint, CodingRoute, EffectTarget, Invalidation,
    ObservationSubscription, ObservationTarget, ObservationUpdate, VERSION, WorkerObservation,
};
use crate::{
    config::NodePolicy,
    coordinator_id::CoordinatorId,
    failover::OwnerEpoch,
    host::until_cancelled,
    protocol::{AgentNode, HostCommand, HostDelivery, HostResult},
    rex::{BlockId, SessionId, WindowId},
};

const READ_LIMIT: Duration = Duration::from_secs(20);
const LEASE: Duration = Duration::from_secs(600);
pub(super) const PER_NODE: usize = 2;

pub(super) fn negotiate(
    policy: Option<&NodePolicy>,
    node: &AgentNode,
    connection_id: Uuid,
    coordinator_id: CoordinatorId,
    owner_epoch: Option<OwnerEpoch>,
) -> Option<CodingRoute> {
    let access = policy?.nodes.get(&node.host_id)?;
    let capabilities = node.capabilities.as_ref()?;
    let endpoint = capabilities.coding_endpoint.as_ref()?;
    let socket = access.server.as_ref()?.strip_prefix("unix://")?;
    if capabilities.coding_version != Some(VERSION)
        || connection_id.is_nil()
        || endpoint.instance_id.is_nil()
        || *endpoint != CodingEndpoint::new(socket, endpoint.instance_id)
    {
        return None;
    }
    Some(CodingRoute {
        version: VERSION,
        host_id: node.host_id.clone(),
        profile: access.profile?,
        endpoint: endpoint.clone(),
        connection_id,
        coordinator_id,
        owner_epoch,
    })
}

pub fn handles(command: &HostCommand) -> bool {
    matches!(
        command,
        HostCommand::Describe { .. }
            | HostCommand::Observe { .. }
            | HostCommand::ReadAnomaly { .. }
    )
}

fn permits(route: &CodingRoute, command: &HostCommand) -> bool {
    let target = match command {
        HostCommand::Describe { target } => target.as_ref(),
        HostCommand::Observe { subscription, .. } if subscription.exact() => &subscription.target,
        HostCommand::ReadAnomaly { subscription, page } if subscription.exact() => {
            let (_, max_bytes) = window(*page);
            if !(16..=4096).contains(&max_bytes) {
                return false;
            }
            &subscription.target
        }
        _ => return false,
    };
    target.valid_for(route)
}

fn window(read: AnomalyRead) -> (Option<u32>, u16) {
    match read {
        AnomalyRead::Start { offset, max_bytes } => (offset, max_bytes),
        AnomalyRead::Next { offset, max_bytes } => (Some(offset.get()), max_bytes),
    }
}

fn page_sequence(read: AnomalyRead) -> u32 {
    match read {
        AnomalyRead::Start { .. } => 0,
        AnomalyRead::Next { offset, .. } => offset.get(),
    }
}

fn covers(page: &AnomalyPage, read: AnomalyRead) -> bool {
    let (offset, max_bytes) = window(read);
    let bytes = u32::from(max_bytes);
    page.start == offset.unwrap_or(page.total.saturating_sub(bytes))
        && page.end >= page.start
        && page.end <= page.total
        && (page.end > page.start || page.end == page.total)
        && (offset.is_some() || page.end == page.total)
        && page.end - page.start <= bytes
        && u32::from(page.line_breaks) <= page.end - page.start
        && page.tail.len() <= 8
        && page.tail.len() <= (page.end - page.start) as usize
        && page.tail.len() >= usize::from(page.line_breaks.min(8))
        && page.tail.len() <= usize::from(page.line_breaks) + 1
}

impl ObservationTarget {
    fn valid_for(&self, route: &CodingRoute) -> bool {
        &self.route == route
            && !self.observation_id.is_nil()
            && !self.attempt_id.is_nil()
            && self.writer_generation != 0
    }
}

impl ObservationSubscription {
    fn exact(&self) -> bool {
        !self.subscription_id.is_nil()
            && SessionId::parse(&self.session_id).is_ok_and(|id| id.as_str() == self.session_id)
            && WindowId::parse(&self.window_id).is_ok_and(|id| id.as_str() == self.window_id)
            && BlockId::parse(&self.block_id).is_ok_and(|id| id.as_str() == self.block_id)
    }
}

fn invalidated(subscription: &ObservationSubscription, reason: Invalidation) -> HostResult {
    HostResult::Observed {
        subscription: Box::new(subscription.clone()),
        sequence: if reason == Invalidation::Gap { 0 } else { 1 },
        update: ObservationUpdate::Incomplete { reason },
    }
}

struct Watch {
    subscription: ObservationSubscription,
    expires: Instant,
    change: watch::Sender<Option<Invalidation>>,
}

pub(crate) struct Channel {
    pub route: CodingRoute,
    inspections: Semaphore,
    watches: Mutex<HashMap<Uuid, Watch>>,
    closed: watch::Sender<bool>,
    releases: broadcast::Sender<ObservationSubscription>,
}

pub(crate) fn refused() -> HostResult {
    HostResult::Failed {
        delivery: Some(HostDelivery::NotStarted),
        message: "This registration does not permit that coding observation".into(),
    }
}

impl Channel {
    pub fn new(route: CodingRoute) -> Arc<Self> {
        Arc::new(Self {
            route,
            inspections: Semaphore::new(PER_NODE),
            watches: Mutex::default(),
            closed: watch::channel(false).0,
            releases: broadcast::channel(PER_NODE).0,
        })
    }

    pub fn releases(&self) -> broadcast::Receiver<ObservationSubscription> {
        self.releases.subscribe()
    }

    pub fn disconnect(&self) {
        self.closed.send_replace(true);
    }

    pub(super) fn bind_counter(&self, grant: &EffectTarget) -> Option<EffectTarget> {
        if *self.closed.borrow() {
            return None;
        }
        grant.inspection_on(&self.route)
    }

    /// Only the contiguous first edge is acknowledged. There is no history
    /// after it; a fresh inspection must use a new subscription ID.
    pub async fn publish(&self, observation: &WorkerObservation) -> bool {
        let watches = self.watches.lock().await;
        let Some(entry) = watches.get(&observation.subscription.subscription_id) else {
            return false;
        };
        if entry.subscription != observation.subscription
            || Instant::now() >= entry.expires
            || *self.closed.borrow()
        {
            return false;
        }
        let contiguous = observation.sequence == 1;
        if entry.change.borrow().is_none() {
            entry.change.send_replace(Some(if contiguous {
                observation.reason
            } else {
                Invalidation::Gap
            }));
        }
        contiguous && *entry.change.borrow() == Some(observation.reason)
    }

    pub async fn read(
        &self,
        command: &HostCommand,
        cancelled: watch::Receiver<bool>,
        limit: &Semaphore,
        dispatch: impl Future<Output = HostResult>,
    ) -> HostResult {
        if !permits(&self.route, command) || *self.closed.borrow() || *cancelled.borrow() {
            return refused();
        }
        let stopped = until_cancelled(self.closed.subscribe());
        if let HostCommand::Observe {
            subscription,
            cursor: Some(cursor),
        } = command
        {
            let mut watches = self.watches.lock().await;
            let Some(entry) = watches.get(&subscription.subscription_id) else {
                return invalidated(subscription, Invalidation::Gap);
            };
            if entry.subscription != **subscription || entry.change.receiver_count() != 0 {
                return refused();
            }
            if *cursor != 0 {
                watches.remove(&subscription.subscription_id);
                let _ = self.releases.send(*subscription.clone());
                return invalidated(subscription, Invalidation::Gap);
            }
            let mut change = entry.change.subscribe();
            let expires = entry.expires;
            drop(watches);
            let reason = tokio::select! {
                biased;
                () = stopped => Invalidation::Disconnected,
                () = until_cancelled(cancelled) => {
                    let _ = self.releases.send(*subscription.clone());
                    Invalidation::Disconnected
                },
                value = timeout_at(expires, change.wait_for(Option::is_some)) => match value {
                    Ok(Ok(value)) => value.unwrap_or(Invalidation::Gap),
                    _ => Invalidation::Expired,
                },
            };
            self.watches
                .lock()
                .await
                .remove(&subscription.subscription_id);
            return invalidated(subscription, reason);
        }
        let (Ok(_node), Ok(_global)) = (self.inspections.try_acquire(), limit.try_acquire()) else {
            return refused();
        };
        if let HostCommand::Observe { subscription, .. } = command {
            let mut watches = self.watches.lock().await;
            watches.retain(|_, entry| entry.expires > Instant::now());
            let reserved = watches.len() + self.releases.len();
            if reserved >= PER_NODE || watches.contains_key(&subscription.subscription_id) {
                return refused();
            }
            watches.insert(
                subscription.subscription_id,
                Watch {
                    subscription: *subscription.clone(),
                    expires: Instant::now() + LEASE,
                    change: watch::channel(None).0,
                },
            );
        }
        let response = tokio::select! {
            biased;
            () = stopped => refused(),
            () = until_cancelled(cancelled) => refused(),
            value = timeout(READ_LIMIT, dispatch) => value.unwrap_or_else(|_| refused()),
        };
        match (command, &response) {
            (
                HostCommand::Describe { target },
                HostResult::Described {
                    target: actual,
                    rex_api_revision: 18,
                    containment_verified: false,
                    ..
                },
            ) if target == actual => response,
            (
                HostCommand::ReadAnomaly {
                    subscription,
                    page: read,
                },
                HostResult::Observed {
                    subscription: actual,
                    sequence,
                    update,
                },
            ) if subscription == actual
                && *sequence == page_sequence(*read)
                && match update {
                    ObservationUpdate::Anomaly { page } => covers(page, *read),
                    ObservationUpdate::Incomplete { .. } => true,
                    ObservationUpdate::Snapshot { .. } => false,
                } =>
            {
                response
            }
            (HostCommand::ReadAnomaly { subscription, .. }, _) => {
                invalidated(subscription, Invalidation::Gap)
            }
            (
                HostCommand::Observe { subscription, .. },
                HostResult::Observed {
                    subscription: actual,
                    sequence: 0,
                    update: ObservationUpdate::Snapshot { .. },
                },
            ) if subscription == actual => {
                let mut watches = self.watches.lock().await;
                let invalidation = watches
                    .get(&subscription.subscription_id)
                    .and_then(|entry| *entry.change.borrow());
                if let Some(reason) = invalidation {
                    watches.remove(&subscription.subscription_id);
                    return HostResult::Observed {
                        subscription: subscription.clone(),
                        sequence: 0,
                        update: ObservationUpdate::Incomplete { reason },
                    };
                }
                response
            }
            (HostCommand::Observe { subscription, .. }, _) => {
                let mut watches = self.watches.lock().await;
                watches.remove(&subscription.subscription_id);
                match &response {
                    HostResult::Observed {
                        subscription: actual,
                        sequence: 0,
                        update: ObservationUpdate::Incomplete { .. },
                    } if subscription == actual => response,
                    _ => {
                        let _ = self.releases.send(*subscription.clone());
                        invalidated(subscription, Invalidation::Gap)
                    }
                }
            }
            _ => refused(),
        }
    }
}
