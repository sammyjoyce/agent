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
    sync::{Mutex, Semaphore, broadcast, mpsc, oneshot, watch},
    time::{Instant, timeout},
};
use uuid::Uuid;

use super::{Channel, LEASE, PER_NODE, READ_LIMIT, refused};
use crate::{
    config::NodePolicy,
    host::until_cancelled,
    protocol::coding::{
        AnomalyRead, CodingRoute, EffectTarget, Invalidation, ObservationSubscription,
        ObservationUpdate, VERSION, WorkerObservation,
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

struct Continuation {
    subscription: ObservationSubscription,
    offset: u32,
    total: u32,
    blob: u64,
    expires: Instant,
}

#[derive(serde::Deserialize)]
struct AnomalyReply {
    blob_id: Option<u64>,
    #[serde(flatten)]
    update: ObservationUpdate,
}

pub struct Reader {
    route: CodingRoute,
    socket: PathBuf,
    helper: PathBuf,
    sink: Sink,
    capacity: Arc<Semaphore>,
    pages: Mutex<Vec<Continuation>>,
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
            pages: Mutex::default(),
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
                    anomaly_version: Some(1),
                })
            }
            HostCommand::ReadAnomaly { subscription, page } => {
                let update = self.anomaly(process, subscription, *page).await.unwrap_or(
                    ObservationUpdate::Incomplete {
                        reason: Invalidation::Gap,
                    },
                );
                Ok(HostResult::Observed {
                    subscription: subscription.clone(),
                    sequence: super::page_sequence(*page),
                    update,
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

    async fn anomaly(
        &self,
        mut process: Command,
        subscription: &ObservationSubscription,
        read: AnomalyRead,
    ) -> Result<ObservationUpdate> {
        let previous = if let AnomalyRead::Next { offset, .. } = read {
            let mut pages = self.pages.lock().await;
            let index = pages
                .iter()
                .position(|page| {
                    page.subscription == *subscription
                        && page.offset == offset.get()
                        && page.expires > Instant::now()
                })
                .context("Unknown diagnostic continuation")?;
            Some(pages.remove(index))
        } else {
            None
        };
        let (offset, max_bytes) = super::window(read);
        process
            .args([
                &subscription.session_id,
                &subscription.window_id,
                &subscription.block_id,
            ])
            .arg(max_bytes.to_string())
            .arg(offset.map_or_else(|| "tail".to_string(), |offset| offset.to_string()));
        if let Some(page) = &previous {
            process.arg(page.blob.to_string());
        }
        let AnomalyReply { blob_id, update } = Stream::start(process)?.next().await?;
        if let ObservationUpdate::Anomaly { page } = &update {
            ensure!(
                super::covers(page, read)
                    && previous.as_ref().is_none_or(
                        |prior| page.total == prior.total && blob_id == Some(prior.blob)
                    ),
                "Invalid diagnostic coverage"
            );
            if page.end < page.total {
                let blob = blob_id
                    .filter(|id| *id > 0)
                    .context("Missing diagnostic snapshot")?;
                let mut pages = self.pages.lock().await;
                ensure!(
                    !pages.iter().any(|page| page.subscription == *subscription),
                    "Repeated diagnostic snapshot"
                );
                if pages.len() == PER_NODE {
                    pages.remove(0);
                }
                pages.push(Continuation {
                    subscription: subscription.clone(),
                    blob,
                    offset: page.end,
                    total: page.total,
                    expires: previous
                        .map_or_else(|| Instant::now() + READ_LIMIT, |prior| prior.expires),
                });
            }
        }
        Ok(update)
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
