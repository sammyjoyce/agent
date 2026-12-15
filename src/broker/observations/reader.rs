use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use tokio::{
    io::BufReader,
    process::{Child, ChildStdout, Command},
    sync::{Semaphore, broadcast, mpsc, oneshot, watch},
    time::timeout,
};
use uuid::Uuid;

use super::{Channel, LEASE, PER_NODE, READ_LIMIT, refused};
use crate::{
    config::NodePolicy,
    host::until_cancelled,
    protocol::coding::{
        CodingRoute, EffectTarget, Invalidation, ObservationSubscription, ObservationUpdate,
        VERSION, WorkerObservation,
    },
    protocol::{AgentNode, HostCommand, HostResult, RuntimeEventKind},
    runtime::FrameReader,
    serialized_spawn::SerializedTokioSpawn,
};

struct Delivery {
    observation: WorkerObservation,
    ack: oneshot::Sender<()>,
}

pub struct WorkerEvents {
    events: mpsc::Receiver<Delivery>,
    pending: Vec<Delivery>,
}

impl WorkerEvents {
    pub async fn next(&mut self) -> WorkerObservation {
        let Some(delivery) = self.events.recv().await else {
            return std::future::pending().await;
        };
        self.pending.retain(|item| !item.ack.is_closed());
        let observation = delivery.observation.clone();
        self.pending.push(delivery);
        observation
    }

    pub fn acknowledge(&mut self, subscription: &ObservationSubscription, sequence: u32) {
        if let Some(index) = self.pending.iter().position(|delivery| {
            delivery.observation.subscription == *subscription
                && delivery.observation.sequence == sequence
        }) {
            let _ = self.pending.swap_remove(index).ack.send(());
        }
    }
}

#[derive(Clone)]
enum Sink {
    Worker(mpsc::Sender<Delivery>),
    Local(Arc<Channel>),
}

impl Sink {
    async fn deliver(&self, observation: WorkerObservation) {
        match self {
            Self::Worker(events) => {
                let (ack, received) = oneshot::channel();
                if events.try_send(Delivery { observation, ack }).is_ok() {
                    let _ = timeout(Duration::from_secs(5), received).await;
                }
            }
            Self::Local(channel) => {
                channel.publish(&observation).await;
            }
        }
    }
}

pub struct Reader {
    route: CodingRoute,
    socket: PathBuf,
    helper: PathBuf,
    sink: Sink,
    capacity: Arc<Semaphore>,
    closed: watch::Sender<()>,
    releases: broadcast::Sender<ObservationSubscription>,
}

impl Reader {
    pub fn worker(
        node: &AgentNode,
        policy: Option<&NodePolicy>,
        ready: &RuntimeEventKind,
    ) -> (Option<Arc<Self>>, WorkerEvents) {
        let (sender, events) = mpsc::channel(PER_NODE);
        let reader = match ready {
            RuntimeEventKind::WorkerReady {
                connection_id,
                coordinator_id: Some(coordinator),
                owner_epoch,
                coding_version: Some(VERSION),
            } => Uuid::parse_str(connection_id)
                .ok()
                .and_then(|id| super::negotiate(policy, node, id, *coordinator, *owner_epoch))
                .and_then(|route| Self::new(node, policy?, route, Sink::Worker(sender))),
            _ => None,
        };
        (
            reader,
            WorkerEvents {
                events,
                pending: Vec::new(),
            },
        )
    }

    pub(crate) fn local(
        node: &AgentNode,
        policy: &NodePolicy,
        channel: Arc<Channel>,
    ) -> Option<Arc<Self>> {
        Self::new(node, policy, channel.route.clone(), Sink::Local(channel))
    }

    fn new(
        node: &AgentNode,
        policy: &NodePolicy,
        route: CodingRoute,
        sink: Sink,
    ) -> Option<Arc<Self>> {
        if policy.local_host_id.as_ref()? != &node.host_id {
            return None;
        }
        let socket = policy
            .local()?
            .server
            .as_ref()?
            .strip_prefix("unix://")?
            .into();
        let helper = Path::new(node.launch.runtime.as_ref()?).with_file_name("coding-rex.js");
        let releases = match &sink {
            Sink::Local(channel) => channel.releases.clone(),
            Sink::Worker(_) => broadcast::channel(PER_NODE).0,
        };
        Some(Arc::new(Self {
            releases,
            route,
            socket,
            helper,
            sink,
            capacity: Arc::new(Semaphore::new(PER_NODE)),
            closed: watch::channel(()).0,
        }))
    }

    pub(crate) fn bind_counter(
        &self,
        grant: &EffectTarget,
        connection_id: Uuid,
    ) -> Option<EffectTarget> {
        if self.route.connection_id != connection_id {
            return None;
        }
        grant.inspection_on(&self.route)
    }

    pub fn cancel(&self, subscription: ObservationSubscription) {
        if subscription.target.valid_for(&self.route) && subscription.exact() {
            let _ = self.releases.send(subscription);
        }
    }

    pub async fn execute(
        &self,
        command: &HostCommand,
        cancelled: watch::Receiver<bool>,
    ) -> HostResult {
        if !super::permits(&self.route, command) {
            return refused();
        }
        tokio::select! {
            biased;
            () = until_cancelled(cancelled) => refused(),
            result = timeout(READ_LIMIT, self.inspect(command)) => match result {
                Ok(Ok(result)) => result,
                _ => refused(),
            }
        }
    }

    async fn inspect(&self, command: &HostCommand) -> Result<HostResult> {
        let permit = self.capacity.clone().try_acquire_owned()?;
        let mut process = Command::new("node");
        process
            .arg(&self.helper)
            .arg(&self.socket)
            .arg(&self.route.host_id)
            .arg(self.route.endpoint.instance_id.to_string())
            .current_dir("/")
            .env_clear()
            .env(
                "PATH",
                std::env::var_os("PATH").context("Node runtime is not configured")?,
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        match command {
            HostCommand::Describe { target } => {
                let mut stream = Stream::start(process)?;
                let revision: u16 = stream.next().await?;
                ensure!(revision == 18, "Unsupported Rex observation revision");
                Ok(HostResult::Described {
                    target: target.clone(),
                    rex_api_revision: revision,
                    observed_at_ms: SystemTime::now()
                        .duration_since(UNIX_EPOCH)?
                        .as_millis()
                        .try_into()?,
                    available_inspections: (self.capacity.available_permits() + 1).try_into()?,
                    containment_verified: false,
                })
            }
            HostCommand::Observe {
                subscription,
                cursor: None,
            } => {
                process.args([
                    &subscription.session_id,
                    &subscription.window_id,
                    &subscription.block_id,
                ]);
                let mut releases = self.releases.subscribe();
                let mut stream = Stream::start(process)?;
                let update: ObservationUpdate = stream.next().await?;
                if matches!(update, ObservationUpdate::Snapshot { .. }) {
                    let subscription = *subscription.clone();
                    let sink = self.sink.clone();
                    let mut closed = self.closed.subscribe();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let reason = tokio::select! {
                            _ = closed.changed() => return,
                            release = async {
                                loop {
                                    match releases.recv().await {
                                        Ok(release) if release != subscription => continue,
                                        result => break result,
                                    }
                                }
                            } => {
                                if release.is_ok() { return; }
                                Invalidation::Gap
                            },
                            result = timeout(LEASE, stream.next()) => match result {
                                Ok(Ok(ObservationUpdate::Incomplete { reason })) => reason,
                                Ok(_) => Invalidation::Disconnected,
                                Err(_) => Invalidation::Expired,
                            }
                        };
                        drop(stream);
                        sink.deliver(WorkerObservation {
                            subscription,
                            sequence: 1,
                            reason,
                        })
                        .await;
                    });
                }
                Ok(HostResult::Observed {
                    subscription: subscription.clone(),
                    sequence: 0,
                    update,
                })
            }
            _ => Ok(refused()),
        }
    }
}

struct Stream {
    _child: Child,
    frames: FrameReader<BufReader<ChildStdout>>,
}

impl Stream {
    fn start(mut process: Command) -> Result<Self> {
        let mut child = process.spawn_serialized()?;
        let output = child.stdout.take().context("No Rex observation pipe")?;
        Ok(Self {
            _child: child,
            frames: FrameReader::new(BufReader::new(output)),
        })
    }

    async fn next<T: serde::de::DeserializeOwned>(&mut self) -> Result<T> {
        let frame = self
            .frames
            .next_frame()
            .await?
            .context("Rex observation stream closed")?;
        Ok(serde_json::from_slice(&frame)?)
    }
}
