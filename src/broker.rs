//! The coordinator owns routing; each connected node owns its local effects.

pub mod counter;
pub mod observations;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader},
    sync::{Mutex, Semaphore, mpsc, oneshot, watch},
    time::{Instant, timeout, timeout_at},
};
use uuid::Uuid;

use crate::{
    broker::observations::{Channel, Reader},
    config::NodePolicy,
    context::ContextStore,
    discovery::validate_node,
    host,
    protocol::coding::NodePlacement,
    protocol::{
        AgentNode, CoordinatorBootstrap, HostCommand, HostDelivery, HostResult, RuntimeCommand,
        RuntimeEventKind,
    },
    runtime::{FrameReader, Runtime},
};

struct Peer {
    generation: Uuid,
    coding: Option<Arc<Channel>>,
    counter_ready: bool,
    calls: mpsc::Sender<Effect>,
    stop: watch::Sender<bool>,
    resume_agent: bool,
    browser: bool,
    browser_user_tabs: bool,
    browser_screenshots: bool,
    browser_profiles: bool,
}
struct Effect {
    command: HostCommand,
    reply: oneshot::Sender<HostResult>,
    cancelled: watch::Receiver<bool>,
}

pub struct Broker {
    local: Option<AgentNode>,
    policy: Option<NodePolicy>,
    local_coding: Option<(Arc<Channel>, Arc<Reader>)>,
    counter: Option<counter::Authority>,
    inspections: Semaphore,
    contexts: ContextStore,
    executor: host::Executor,
    state: std::path::PathBuf,
    dreams: Option<crate::dreams::Dreams>,
    dreams_source: crate::dreams::DreamsPolicySource,
    dreams_available: bool,
    instructions: std::path::PathBuf,
    peers: Mutex<HashMap<String, Peer>>,
}

impl Broker {
    pub fn new(
        bootstrap: Option<&CoordinatorBootstrap>,
        state: &Path,
        rex: crate::rex::RexClient,
    ) -> Result<Self> {
        Self::with_tailscale_and_dreams(
            bootstrap,
            state,
            crate::tailnet::Daemon::default(),
            rex,
            None,
            crate::dreams::DreamsPolicySource::Unconfigured,
        )
    }

    pub fn with_tailscale_and_dreams(
        bootstrap: Option<&CoordinatorBootstrap>,
        state: &Path,
        daemon: crate::tailnet::Daemon,
        rex: crate::rex::RexClient,
        explicit_dreams: Option<crate::dreams::DreamsPolicy>,
        dreams_source: crate::dreams::DreamsPolicySource,
    ) -> Result<Self> {
        let local = bootstrap.and_then(|bootstrap| bootstrap.node.clone());
        if let Some(node) = &local {
            validate_node(node)?;
        }
        let contexts = match bootstrap {
            Some(bootstrap) => ContextStore::load(
                &bootstrap
                    .settings
                    .context_repositories
                    .iter()
                    .map(|repository| repository.root.clone().into())
                    .collect::<Vec<_>>(),
            )?,
            None => ContextStore::default(),
        };
        let mut executor = host::Executor::with_tailscale(state, daemon, rex);
        let launch = local.as_ref().map(|node| &node.launch);
        let config = launch
            .and_then(|launch| launch.config.as_ref())
            .map(|path| crate::config::load(Some(Path::new(path))))
            .transpose()?;
        if let Some(runtime) = launch.and_then(|launch| launch.runtime.as_ref()) {
            let browser = config.as_ref().and_then(|config| config.browser.clone());
            executor = executor.with_browser(Path::new(runtime), browser);
        }
        let policy = match explicit_dreams {
            Some(policy) => Some(policy),
            None => config
                .as_ref()
                .map(crate::config::ClientConfig::dreams_policy)
                .transpose()?
                .flatten(),
        };
        let dreams = policy
            .map(|policy| crate::dreams::Dreams::open(state, policy))
            .transpose()?;
        let dreams_available = dreams.is_some() || crate::dreams::DreamsStore::holds_runs(state);
        Ok(Self {
            local,
            policy: None,
            local_coding: None,
            counter: None,
            inspections: Semaphore::new(8),
            contexts,
            executor,
            state: state.to_path_buf(),
            dreams,
            dreams_source,
            dreams_available,
            instructions: bootstrap
                .and_then(|value| value.node.as_ref())
                .and_then(|node| node.launch.instructions.as_ref())
                .map(std::path::PathBuf::from)
                .unwrap_or(crate::instructions::default_path()?),
            peers: Mutex::new(HashMap::new()),
        })
    }

    pub(crate) fn with_node_policy(
        mut self,
        policy: Option<NodePolicy>,
        runtime: &Runtime,
    ) -> Result<Self> {
        if let (Some(policy), Some(node)) = (&policy, &self.local) {
            ensure!(
                policy.local_host_id.as_ref() == Some(&node.host_id),
                "Local node does not match its registered ID"
            );
            if let Some(route) = observations::negotiate(
                Some(policy),
                node,
                Uuid::new_v4(),
                runtime.coordinator_id(),
                runtime.owner_epoch(),
            ) {
                let channel = Channel::new(route);
                self.local_coding =
                    Reader::local(node, policy, channel.clone()).map(|reader| (channel, reader));
            }
        }
        self.policy = policy;
        Ok(self)
    }

    pub fn state_dir(&self) -> &Path {
        &self.state
    }

    /// The Dreams policy for one request from a device, read from the
    /// configuration now.
    pub fn dreams_policy_now(&self) -> Result<Option<crate::dreams::DreamsPolicy>> {
        self.dreams_source.load(&self.state)
    }

    pub fn dreams_available(&self) -> bool {
        self.dreams_available
    }

    fn online(&self, peers: &HashMap<String, Peer>) -> RuntimeCommand {
        let mut ids: Vec<_> = peers.keys().cloned().collect();
        if let Some(local) = &self.local {
            ids.push(local.host_id.clone());
        }
        ids.sort();
        let placement = self.policy.as_ref().map(|policy| NodePlacement {
            general_host_ids: policy
                .nodes
                .iter()
                .filter(|(_, access)| access.general())
                .map(|(id, _)| id.clone())
                .collect(),
            coding: peers
                .values()
                .filter_map(|peer| peer.coding.as_ref())
                .chain(self.local_coding.as_ref().map(|(channel, _)| channel))
                .map(|channel| channel.route.clone())
                .collect(),
        });
        RuntimeCommand::SetConnectedNodes {
            host_ids: ids,
            placement,
        }
    }

    async fn register(
        &self,
        runtime: &Runtime,
        node: &AgentNode,
        calls: mpsc::Sender<Effect>,
        stop: watch::Sender<bool>,
        authenticated_peer: Option<&str>,
    ) -> Result<(Uuid, Option<Arc<Channel>>)> {
        if let Some(policy) = &self.policy {
            let access = policy
                .nodes
                .get(&node.host_id)
                .context("This node is not permitted to register")?;
            ensure!(
                authenticated_peer.is_some() && access.peer.as_deref() == authenticated_peer,
                "This transport does not own the registered node ID"
            );
        }
        validate_node(node)?;
        ensure!(
            self.local
                .as_ref()
                .is_none_or(|local| local.host_id != node.host_id),
            "A worker cannot replace the coordinator's native node"
        );
        ensure!(
            node.coordinator.is_some(),
            "A worker must name its selected coordinator transport"
        );
        let mut peers = self.peers.lock().await;
        control(runtime, RuntimeCommand::RegisterNode { node: node.clone() }).await?;
        let generation = Uuid::new_v4();
        let coding = observations::negotiate(
            self.policy.as_ref(),
            node,
            generation,
            runtime.coordinator_id(),
            runtime.owner_epoch(),
        )
        .map(Channel::new);
        let previous = peers.insert(
            node.host_id.clone(),
            Peer {
                generation,
                coding: coding.clone(),
                counter_ready: self.counter_ready(node, coding.as_deref()),
                calls,
                stop,
                resume_agent: node
                    .capabilities
                    .as_ref()
                    .is_some_and(|capabilities| capabilities.resume_agent),
                browser: node
                    .capabilities
                    .as_ref()
                    .is_some_and(|capabilities| capabilities.browser),
                browser_user_tabs: node
                    .capabilities
                    .as_ref()
                    .is_some_and(|capabilities| capabilities.browser_user_tabs),
                browser_screenshots: node
                    .capabilities
                    .as_ref()
                    .is_some_and(|capabilities| capabilities.browser_screenshots),
                browser_profiles: node
                    .capabilities
                    .as_ref()
                    .is_some_and(|capabilities| capabilities.browser_profiles),
            },
        );
        if let Err(error) = control(runtime, self.online(&peers)).await {
            peers.remove(&node.host_id);
            if let Some(previous) = previous {
                peers.insert(node.host_id.clone(), previous);
            }
            return Err(error);
        }
        if let Some(previous) = previous {
            if let Some(channel) = previous.coding {
                channel.disconnect();
            }
            let _ = previous.stop.send(true);
        }
        Ok((generation, coding))
    }

    async fn unregister(&self, runtime: &Runtime, id: &str, generation: Uuid) {
        let mut peers = self.peers.lock().await;
        if peers
            .get(id)
            .is_none_or(|peer| peer.generation != generation)
        {
            return;
        }
        if let Some(channel) = peers.remove(id).and_then(|peer| peer.coding) {
            channel.disconnect();
        }
        let _ = control(runtime, self.online(&peers)).await;
    }

    async fn inspect(
        &self,
        id: &str,
        command: HostCommand,
        cancelled: watch::Receiver<bool>,
    ) -> HostResult {
        if let Some((channel, reader)) = &self.local_coding
            && channel.route.host_id == id
        {
            return channel
                .read(
                    &command,
                    cancelled.clone(),
                    &self.inspections,
                    reader.execute(&command, cancelled),
                )
                .await;
        }
        let remote = self
            .peers
            .lock()
            .await
            .get(id)
            .and_then(|peer| Some((peer.coding.clone()?, peer.calls.clone())));
        let Some((channel, sender)) = remote else {
            return observations::refused();
        };
        let dispatch = async {
            let (reply, received) = oneshot::channel();
            if sender
                .try_send(Effect {
                    command: command.clone(),
                    reply,
                    cancelled: cancelled.clone(),
                })
                .is_err()
            {
                return not_started();
            }
            received.await.unwrap_or_else(|_| unavailable())
        };
        channel
            .read(&command, cancelled.clone(), &self.inspections, dispatch)
            .await
    }

    async fn node(
        &self,
        id: &str,
        command: HostCommand,
        cancelled: watch::Receiver<bool>,
    ) -> HostResult {
        if self
            .policy
            .as_ref()
            .is_some_and(|policy| !policy.nodes.get(id).is_some_and(|access| access.general()))
        {
            return HostResult::Failed {
                delivery: Some(HostDelivery::NotStarted),
                message:
                    "Node policy does not allow general work on this host. No command was started."
                        .into(),
            };
        }
        if self.local.as_ref().is_some_and(|node| node.host_id == id) {
            return self.executor.execute_cancelled(command, cancelled).await;
        }
        let sender = self.peers.lock().await.get(id).map(|peer| {
            (
                peer.calls.clone(),
                peer.resume_agent,
                peer.browser,
                peer.browser_user_tabs,
                peer.browser_screenshots,
                peer.browser_profiles,
            )
        });
        let Some((
            sender,
            resume_agent,
            browser,
            browser_user_tabs,
            browser_screenshots,
            browser_profiles,
        )) = sender
        else {
            return not_started();
        };
        if let HostCommand::Browser { request, .. } = &command {
            let refusal = match request.action {
                _ if !browser => {
                    Some("Update Beep Boop on this host before using its Chrome browser tools.")
                }
                _ if request.profile.is_some() && !browser_profiles => Some(
                    "Update Beep Boop on this host before choosing a named Chrome profile. Nothing was sent, so its default profile was not used instead.",
                ),
                crate::browser::BrowserAction::ListUserTabs
                | crate::browser::BrowserAction::ClaimUserTab { .. }
                    if !browser_user_tabs =>
                {
                    Some(
                        "Update Beep Boop on this host before discovering or claiming existing Chrome tabs.",
                    )
                }
                crate::browser::BrowserAction::Screenshot { .. } if !browser_screenshots => {
                    Some("Update Beep Boop on this host before taking browser screenshots.")
                }
                _ => None,
            };
            if let Some(message) = refusal {
                return HostResult::Browser {
                    response: crate::browser::BrowserResponse::Failed {
                        session_id: request.session_id,
                        message: message.into(),
                    },
                };
            }
        }
        if matches!(command, HostCommand::ResumeAgentWorker { .. }) && !resume_agent {
            return HostResult::Failed {
                delivery: Some(HostDelivery::NotStarted),
                message: "Update agent on this host before resuming a saved child agent".into(),
            };
        }
        let deadline = match &command {
            HostCommand::Exec {
                timeout_seconds, ..
            } => Duration::from_secs(u64::from(*timeout_seconds) + 10),
            HostCommand::History { .. } | HostCommand::Embed { .. } => Duration::from_secs(930),
            _ => Duration::from_secs(305),
        };
        let (reply, received) = oneshot::channel();
        if sender
            .send(Effect {
                command,
                reply,
                cancelled,
            })
            .await
            .is_err()
        {
            return not_started();
        }
        match timeout(deadline, received).await {
            Ok(Ok(result)) => result,
            _ => unavailable(),
        }
    }

    pub async fn execute(&self, command: HostCommand) -> HostResult {
        let (_owner, cancelled) = watch::channel(false);
        self.execute_cancelled(command, cancelled).await
    }

    pub async fn execute_cancelled(
        &self,
        command: HostCommand,
        mut cancelled: watch::Receiver<bool>,
    ) -> HostResult {
        let result =
            match command {
                HostCommand::Background { request } => {
                    // Background requests are read-only. Drop the read on
                    // cancellation so its owned process-group guards stop
                    // source helpers and descendants instead of detaching them.
                    tokio::select! {
                        biased;
                        () = async {
                            loop {
                                if *cancelled.borrow_and_update() {
                                    return;
                                }
                                if cancelled.changed().await.is_err() {
                                    std::future::pending::<()>().await;
                                }
                            }
                        } => Err(anyhow::anyhow!("Background read was cancelled")),
                        response = crate::background::execute(request) => {
                            response.map(|response| HostResult::Background { response })
                        }
                    }
                }
                HostCommand::Dreams { request } => {
                    return match &self.dreams {
                        Some(dreams) => dreams.execute(request, cancelled).await,
                        None => HostResult::Failed {
                            delivery: Some(HostDelivery::NotStarted),
                            message: crate::dreams::NOT_CONFIGURED.into(),
                        },
                    };
                }
                HostCommand::ReadUsage { expected_email } => {
                    return HostResult::Usage {
                        usage: crate::usage::account(&expected_email).await,
                    };
                }
                HostCommand::ReloadGuidance => {
                    let refreshed = ContextStore::load(
                        &self
                            .contexts
                            .repositories()
                            .iter()
                            .map(|item| item.root.clone().into())
                            .collect::<Vec<_>>(),
                    );
                    match refreshed {
                        Ok(contexts) => crate::instructions::global_snapshot(&self.instructions)
                            .map(|global| HostResult::SharedGuidance {
                                global,
                                workflow_policy: crate::instructions::WORKFLOW_POLICY.into(),
                                context_repositories: contexts.repositories().to_vec(),
                                context_sources: contexts.instruction_sources().to_vec(),
                            }),
                        Err(error) => Err(error),
                    }
                }
                HostCommand::ReadContext {
                    repository_id,
                    path,
                    offset,
                    limit,
                } => {
                    self.contexts
                        .read(&repository_id, &path, offset, limit)
                        .await
                }
                HostCommand::SearchContext {
                    repository_id,
                    path,
                    query,
                    limit,
                } => {
                    self.contexts
                        .search(&repository_id, path.as_deref(), &query, limit)
                        .await
                }
                HostCommand::OnNode { host_id, command } => {
                    if matches!(
                        *command,
                        HostCommand::OnNode { .. }
                            | HostCommand::Background { .. }
                            | HostCommand::Dreams { .. }
                            | HostCommand::ReloadGuidance
                            | HostCommand::ReadContext { .. }
                            | HostCommand::SearchContext { .. }
                            | HostCommand::ReadUsage { .. }
                    ) {
                        return HostResult::Failed {
                            delivery: Some(HostDelivery::NotStarted),
                            message:
                                "Nested node routing and remote context access are unsupported"
                                    .into(),
                        };
                    }
                    if counter::target(&command).is_some() {
                        return self.dispatch_counter(&host_id, *command, cancelled).await;
                    }
                    if matches!(
                        *command,
                        HostCommand::Describe { .. } | HostCommand::Observe { .. }
                    ) {
                        return self.inspect(&host_id, *command, cancelled).await;
                    }
                    if target(&command).is_some_and(|target| target != host_id) {
                        return HostResult::Failed {
                            delivery: Some(HostDelivery::NotStarted),
                            message: "The explicit node differs from the resource's native owner"
                                .into(),
                        };
                    }
                    return self.node(&host_id, *command, cancelled).await;
                }
                command => {
                    if let Some(id) = target(&command).map(str::to_owned) {
                        return self.node(&id, command, cancelled).await;
                    }
                    if self.policy.is_some()
                        && matches!(
                            command,
                            HostCommand::MachineSnapshot
                                | HostCommand::ProjectGuidance { .. }
                                | HostCommand::Exec { .. }
                                | HostCommand::ReadFile { .. }
                                | HostCommand::EditFile { .. }
                                | HostCommand::WriteFile { .. }
                                | HostCommand::AttachmentWrite { .. }
                                | HostCommand::SpawnWorker { .. }
                                | HostCommand::SpawnWorkspaceWorker { .. }
                        )
                    {
                        let Some(local) = &self.local else {
                            return not_started();
                        };
                        return self.node(&local.host_id, command, cancelled).await;
                    }
                    return self.executor.execute_cancelled(command, cancelled).await;
                }
            };
        result.unwrap_or_else(|error| HostResult::Failed {
            delivery: None,
            message: error.to_string(),
        })
    }

    pub async fn worker<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        &self,
        mut reader: FrameReader<BufReader<R>>,
        mut writer: W,
        runtime: &Runtime,
        node: AgentNode,
        authenticated_peer: Option<&str>,
    ) -> Result<()> {
        let (calls, mut incoming) = mpsc::channel::<Effect>(32);
        let (stop, mut stopped) = watch::channel(false);
        let (generation, coding) = self
            .register(runtime, &node, calls, stop, authenticated_peer)
            .await?;
        let mut releases = coding.as_ref().map(|channel| channel.releases());
        let mut pending: HashMap<String, oneshot::Sender<HostResult>> = HashMap::new();
        let mut outstanding_inspection_replies: HashMap<String, oneshot::Sender<HostResult>> =
            HashMap::new();
        let mut cancellations = tokio::task::JoinSet::new();
        let mut draining = false;
        let result: Result<()> = async {
            crate::service::write_frame(&mut writer, &RuntimeEventKind::WorkerReady {
                connection_id: generation.to_string(),
                coding_version: coding.as_ref().map(|channel| channel.route.version),
                coordinator_id: Some(runtime.coordinator_id()),
                owner_epoch: runtime.owner_epoch(),
            }).await?;
            if self.counter_ready(&node, coding.as_deref()) {
                crate::service::write_frame(&mut writer, &RuntimeEventKind::CounterReady {
                    connection_id: generation,
                    version: crate::protocol::coding::COUNTER_VERSION,
                }).await?;
            }
            loop {
                if draining && pending.is_empty() && incoming.is_empty() { return Ok(()); }
                tokio::select! {
                    changed = stopped.changed() => { let _ = changed; anyhow::bail!("A newer connection owns this node"); }
                    _ = runtime.stopped() => anyhow::bail!("Coordinator stopped"),
                    _ = runtime.stopping(), if !draining => {
                        // Existing effects still own their remote write receipts.
                        incoming.close();
                        draining = true;
                    }
                    finished = cancellations.join_next(), if !cancellations.is_empty() => {
                        if let Some(Ok((call_id, cancelled))) = finished {
                            if cancelled && pending.contains_key(&call_id) || outstanding_inspection_replies.get(&call_id).is_some_and(|reply| cancelled || reply.is_closed()) {
                                crate::service::write_frame(&mut writer, &RuntimeEventKind::HostCancel { call_id }).await?;
                            } else if pending.get(&call_id).is_some_and(oneshot::Sender::is_closed) {
                                // A timed-out caller already received uncertainty.
                                // Its abandoned reply cannot hold shutdown open.
                                pending.remove(&call_id);
                            }
                        }
                    }
                    release = async { releases.as_mut()?.recv().await.ok() }, if releases.is_some() => {
                        if let Some(subscription) = release {
                            crate::service::write_frame(&mut writer, &RuntimeEventKind::WorkerObservationCancel {
                                subscription: Box::new(subscription),
                            }).await?;
                        }
                    }
                    effect = incoming.recv(), if !draining || !incoming.is_empty() => {
                        let Some(effect) = effect else { draining = true; continue; };
                        if let Some(target) = counter::target(&effect.command)
                            && (draining || *stopped.borrow() || effect.reply.is_closed()
                                || *effect.cancelled.borrow()
                                || self.counter_writer(target, coding.as_deref()).is_none()) {
                            let _ = effect.reply.send(not_started());
                            continue;
                        }
                        let call_id = Uuid::new_v4().to_string();
                        if matches!(effect.command, HostCommand::Describe { .. } | HostCommand::Observe { .. }) {
                            if outstanding_inspection_replies.len() >= observations::PER_NODE {
                                let _ = effect.reply.send(not_started());
                                continue;
                            }
                            outstanding_inspection_replies.insert(call_id.clone(), effect.reply);
                        } else {
                            pending.insert(call_id.clone(), effect.reply);
                        }
                        let watched = call_id.clone();
                        let mut cancelled = effect.cancelled;
                        cancellations.spawn(async move {
                            loop {
                                if *cancelled.borrow_and_update() { return (watched, true); }
                                if cancelled.changed().await.is_err() { return (watched, false); }
                            }
                        });
                        crate::service::write_frame(&mut writer, &RuntimeEventKind::HostCall { call_id, command: Box::new(effect.command) }).await?;
                    }
                    frame = reader.next_frame() => {
                        let frame = frame?.context("The node connection closed")?;
                        let command: RuntimeCommand = serde_json::from_slice(&frame).context("The node sent an invalid reply")?;
                        if let RuntimeCommand::WorkerObservation { observation } = command {
                            let channel = coding.as_ref().context("This worker did not negotiate observations")?;
                            if channel.publish(&observation).await {
                                crate::service::write_frame(&mut writer, &RuntimeEventKind::WorkerObservationAck {
                                    subscription: Box::new(observation.subscription), sequence: observation.sequence,
                                }).await?;
                            }
                            continue;
                        }
                        let RuntimeCommand::HostReply { call_id, result } = command else { anyhow::bail!("A registered node may only answer its owned host calls"); };
                        let reply = pending.remove(&call_id).or_else(|| outstanding_inspection_replies.remove(&call_id))
                            .context("Node replied to an unknown effect")?;
                        let _ = reply.send(result);
                    }
                }
            }
        }.await;
        for reply in pending.into_values() {
            let _ = reply.send(unavailable());
        }
        drop(incoming);
        self.unregister(runtime, &node.host_id, generation).await;
        result
    }
}

fn target(command: &HostCommand) -> Option<&str> {
    match command {
        HostCommand::Browser { host_id, .. } => Some(host_id),
        HostCommand::ResourceAllocate { request } => Some(&request.host_id),
        HostCommand::ResourceInspect { record }
        | HostCommand::ResourcePlanCleanup { record }
        | HostCommand::ResourceCollect { record, .. } => Some(&record.host_id),
        HostCommand::SpawnWorker { host, .. } | HostCommand::SpawnWorkspaceWorker { host, .. } => {
            host.host_id.as_deref()
        }
        HostCommand::SpawnSubagent { parent, .. } => Some(&parent.host_id),
        HostCommand::ResumeWorker { binding, .. }
        | HostCommand::ResumeAgentWorker { binding, .. }
        | HostCommand::InspectWorker { binding } => Some(&binding.host_id),
        _ => None,
    }
}

/// Durable migrations run before the first coordinator request can complete.
/// Startup owns one bounded budget; connected-node metadata keeps its deadline.
pub(crate) async fn initialize(
    runtime: &Runtime,
    bootstrap: CoordinatorBootstrap,
    broker: &Broker,
) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(10 * 60);

    control_until(
        runtime,
        RuntimeCommand::ConfigureCoordinator { bootstrap },
        deadline,
    )
    .await
    .context("Coordinator initialization failed")?;
    control_until(runtime, broker.online(&HashMap::new()), deadline)
        .await
        .context("Coordinator initialization failed")
}

/// How long the coordinator gives one metadata update. A worker's registration makes two.
pub const CONTROL_LIMIT: Duration = Duration::from_secs(15);

pub async fn control(runtime: &Runtime, command: RuntimeCommand) -> Result<()> {
    control_until(runtime, command, Instant::now() + CONTROL_LIMIT)
        .await
        .context("Coordinator metadata update failed")
}

async fn control_until(
    runtime: &Runtime,
    command: RuntimeCommand,
    deadline: Instant,
) -> Result<()> {
    let mut call = timeout_at(deadline, runtime.request(command))
        .await
        .context("Coordinator control admission timed out")??;
    let result = timeout_at(deadline, async {
        loop {
            match call
                .events
                .recv()
                .await
                .context("Coordinator control request closed")?
            {
                RuntimeEventKind::Done => return Ok(()),
                RuntimeEventKind::Failure { message, .. } => anyhow::bail!(message),
                RuntimeEventKind::HostCall { .. } => {
                    anyhow::bail!("Coordinator metadata unexpectedly requested a host effect")
                }
                _ => {}
            }
        }
    })
    .await
    .context("Coordinator control request timed out");
    runtime.detach(call.request_id).await;
    result?
}

fn not_started() -> HostResult {
    HostResult::Failed {
        delivery: Some(HostDelivery::NotStarted),
        message: "The owning node was unavailable before accepting this effect; no command was started or replayed and no fallback host was used.".into(),
    }
}

fn unavailable() -> HostResult {
    HostResult::Failed { delivery: Some(HostDelivery::OutcomeUncertain), message: "The owning node disconnected or its reply was lost; no fallback host was used and the effect was not replayed.".into() }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod tests {
    mod coding;
    mod delivery;
    mod source_cancellation;
    use crate::{
        TEST_HANG_LIMIT,
        broker::Broker,
        models::ModelSelection,
        protocol::{
            AgentNode, HostCommand, HostResult, ImageMediaType, ImageRead, RuntimeCommand,
            RuntimeEventKind, WorkerLaunch,
        },
        runtime::{FrameReader, OwnerClaim, Runtime},
        service::write_frame,
    };
    use std::{fs, os::unix::fs::PermissionsExt, sync::Arc, time::Duration};
    use tokio::{
        io::{BufReader, DuplexStream, ReadHalf, WriteHalf},
        task::JoinHandle,
        time::timeout,
    };
    use uuid::Uuid;

    fn broker_without_a_dreams_policy(state: &std::path::Path) -> anyhow::Result<Broker> {
        Broker::new(
            None,
            state,
            crate::rex::RexClient::for_process(None).unwrap(),
        )
    }

    #[tokio::test]
    async fn a_broker_without_a_dreams_policy_creates_no_dreams_folder() {
        let directory = tempfile::tempdir().unwrap();
        let broker = broker_without_a_dreams_policy(directory.path()).unwrap();
        assert!(!broker.dreams_available());
        assert!(!directory.path().join("dreams").exists());
    }

    #[tokio::test]
    async fn a_broker_without_a_dreams_policy_starts_with_a_file_where_the_dreams_folder_should_be()
    {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("dreams"), "").unwrap();
        let broker = broker_without_a_dreams_policy(directory.path()).unwrap();
        assert!(!broker.dreams_available());
    }

    #[tokio::test]
    async fn a_broker_without_a_dreams_policy_starts_with_a_read_only_dreams_folder() {
        let directory = tempfile::tempdir().unwrap();
        let dreams = directory.path().join("dreams");
        fs::create_dir(&dreams).unwrap();
        fs::set_permissions(&dreams, fs::Permissions::from_mode(0o500)).unwrap();
        let broker = broker_without_a_dreams_policy(directory.path());
        fs::set_permissions(&dreams, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!broker.unwrap().dreams_available());
        assert!(!dreams.join("runs").exists());
    }

    #[tokio::test]
    async fn a_broker_without_a_dreams_policy_starts_with_a_stored_run_that_a_list_refuses() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let sample = crate::dreams::ops::test_support::write_sample_proposal(
            &directory.path().join("repo"),
            &state,
            "unreadable-run",
            "# Before\n",
            "# After\n",
        );
        let review = state
            .join("dreams/runs")
            .join(sample.run.as_str())
            .join("review/review.json");
        let sealed = fs::read_to_string(&review).unwrap();
        fs::write(&review, sealed.replace("req-1", "req-2")).unwrap();
        assert!(
            crate::dreams::DreamsStore::open(&state)
                .unwrap()
                .list()
                .is_err()
        );
        let broker = broker_without_a_dreams_policy(&state).unwrap();
        assert!(broker.dreams_available());
    }

    #[tokio::test]
    async fn usage_stays_on_the_coordinator_and_rejects_an_unverified_account() {
        let directory = tempfile::tempdir().unwrap();
        let broker = Broker::new(
            None,
            directory.path(),
            crate::rex::RexClient::for_process(None).unwrap(),
        )
        .unwrap();
        let direct = broker
            .execute(HostCommand::ReadUsage {
                expected_email: String::new(),
            })
            .await;
        assert!(matches!(
            direct,
            HostResult::Usage {
                usage: crate::usage::UsageAvailability::Unavailable {
                    reason: crate::usage::UsageUnavailable::IdentityUnavailable,
                }
            }
        ));
        let remote = broker
            .execute(HostCommand::OnNode {
                host_id: "11111111-1111-4111-8111-111111111111".into(),
                command: Box::new(HostCommand::ReadUsage {
                    expected_email: "reader@example.invalid".into(),
                }),
            })
            .await;
        assert!(
            matches!(remote, HostResult::Failed { .. }),
            "A client must not substitute another host's account for the coordinator"
        );
    }

    const FIXTURE: &str = r#"
      import {createInterface} from 'node:readline';
      const emit=(id,event)=>process.stdout.write(JSON.stringify({version:1,id,event})+'\n');
      createInterface({input:process.stdin}).on('line',line=>{
        const {id,command}=JSON.parse(line);
        if(command.type==='register_node') emit(id,{type:'node_registered',host_id:command.node.host_id});
        else emit(id,{type:'configured'});
        emit(id,{type:'done'});
      });
    "#;
    struct Worker {
        reader: FrameReader<BufReader<ReadHalf<DuplexStream>>>,
        writer: WriteHalf<DuplexStream>,
        task: JoinHandle<anyhow::Result<()>>,
    }
    impl Worker {
        async fn connect(broker: Arc<Broker>, runtime: Arc<Runtime>, id: &str) -> Self {
            Self::connect_with_capabilities(broker, runtime, id, None).await
        }
        async fn connect_with_capabilities(
            broker: Arc<Broker>,
            runtime: Arc<Runtime>,
            id: &str,
            capabilities: Option<crate::protocol::WorkerCapabilities>,
        ) -> Self {
            let node = AgentNode {
                host_id: id.into(),
                name: format!("node-{id}"),
                rex_server: Some("https://native.example.ts.net".into()),
                agent_program: "/example/agent".into(),
                home_directory: "/example".into(),
                coordinator: Some("tailscale://100.64.0.10".into()),
                launch: WorkerLaunch {
                    state_dir: None,
                    runtime: None,
                    config: None,
                    instructions: None,
                    model: Some(ModelSelection::default()),
                },
                machine: None,
                capabilities,
            };
            Self::register(broker, runtime, node, None).await.0
        }
        async fn register(
            broker: Arc<Broker>,
            runtime: Arc<Runtime>,
            node: AgentNode,
            peer: Option<&'static str>,
        ) -> (Self, RuntimeEventKind) {
            let (client, server) = tokio::io::duplex(65536);
            let (read, write) = tokio::io::split(server);
            let task = tokio::spawn(async move {
                broker
                    .worker(
                        FrameReader::new(BufReader::new(read)),
                        write,
                        &runtime,
                        node,
                        peer,
                    )
                    .await
            });
            let (read, writer) = tokio::io::split(client);
            let mut reader = FrameReader::new(BufReader::new(read));
            let ready = event(&mut reader).await;
            assert!(matches!(ready, RuntimeEventKind::WorkerReady { .. }));
            (
                Self {
                    reader,
                    writer,
                    task,
                },
                ready,
            )
        }
        async fn close(self) {
            drop((self.reader, self.writer));
            let _ = timeout(TEST_HANG_LIMIT, self.task).await.unwrap().unwrap();
        }
    }
    async fn event(
        reader: &mut FrameReader<BufReader<ReadHalf<DuplexStream>>>,
    ) -> RuntimeEventKind {
        let frame = timeout(TEST_HANG_LIMIT, reader.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_slice(&frame).unwrap()
    }
    async fn runtime() -> (tempfile::TempDir, Arc<Runtime>) {
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("fixture.mjs");
        fs::write(&script, FIXTURE).unwrap();
        let runtime = Runtime::start(
            &script,
            OwnerClaim::acquire(directory.path(), &script, None).unwrap(),
        )
        .unwrap();
        (directory, Arc::new(runtime))
    }
    fn effect(id: &str, command: HostCommand) -> HostCommand {
        HostCommand::OnNode {
            host_id: id.into(),
            command: Box::new(command),
        }
    }
    async fn close(runtime: Arc<Runtime>) {
        Arc::try_unwrap(runtime)
            .ok()
            .unwrap()
            .close()
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn legacy_worker_rejects_child_resume_before_forwarding_and_still_handles_parent_resume()
    {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "11111111-1111-4111-8111-111111111111";
        let mut worker = Worker::connect(broker.clone(), runtime.clone(), id).await;
        let session_id = uuid::Uuid::new_v4();
        let browser = broker
            .execute(HostCommand::Browser {
                host_id: id.into(),
                request: crate::browser::BrowserRequest {
                    owner_id: uuid::Uuid::new_v4().to_string(),
                    session_id,
                    operation_id: "browser-open".into(),
                    action: crate::browser::BrowserAction::Open {
                        url: "https://example.com/".into(),
                    },
                    profile: None,
                },
            })
            .await;
        assert!(
            matches!(browser, HostResult::Browser { response: crate::browser::BrowserResponse::Failed { session_id: actual, .. } } if actual == session_id)
        );
        let host = crate::protocol::WorkerHost {
            host_id: Some(id.into()),
            name: "legacy".into(),
            rex_server: None,
            coordinator: None,
            cwd: "/example".into(),
            agent_program: "/example/agent".into(),
            launch: None,
        };
        let binding = crate::protocol::WorkerRef {
            host_id: id.into(),
            session_id: "session:22222222-2222-4222-8222-222222222222".into(),
            window_id: "window:33333333-3333-4333-8333-333333333333".into(),
            block_id: "block:44444444-4444-4444-8444-444444444444".into(),
            rex_instance_id: None,
        };
        let task_id = crate::protocol::TaskId::new();
        let child = broker
            .execute(HostCommand::ResumeAgentWorker {
                host: host.clone(),
                binding: binding.clone(),
                task_id: task_id.clone(),
                agent_id: "child".into(),
                allocation_id: "child-allocation".into(),
            })
            .await;
        assert!(
            matches!(child,HostResult::Failed { message, .. } if message.contains("Update agent"))
        );
        assert!(
            timeout(Duration::from_millis(25), worker.reader.next_frame())
                .await
                .is_err(),
            "An unsupported command must never enter the legacy worker's effect stream"
        );
        let operation = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker
                    .execute(HostCommand::ResumeWorker {
                        host,
                        binding,
                        task_id,
                        allocation_id: "parent-allocation".into(),
                    })
                    .await
            })
        };
        let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
        else {
            panic!("Expected the unchanged parent command")
        };
        assert!(matches!(*command, HostCommand::ResumeWorker { .. }));
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
        assert!(matches!(operation.await.unwrap(), HostResult::Written));
        worker.close().await;
        drop(broker);
        close(runtime).await;
    }

    #[tokio::test]
    async fn browser_capable_legacy_worker_rejects_new_tab_actions_and_keeps_ordinary_calls() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "11111111-1111-4111-8111-111111111111";
        let capabilities: crate::protocol::WorkerCapabilities =
            serde_json::from_str(r#"{"resume_agent":true,"browser":true}"#).unwrap();
        assert!(
            !capabilities.browser_user_tabs,
            "Missing legacy fields must default to unsupported"
        );
        let mut worker = Worker::connect_with_capabilities(
            broker.clone(),
            runtime.clone(),
            id,
            Some(capabilities),
        )
        .await;
        let session_id = Uuid::new_v4();
        let browser = |action| HostCommand::Browser {
            host_id: id.into(),
            request: crate::browser::BrowserRequest {
                owner_id: "fixture-owner".into(),
                session_id,
                operation_id: Uuid::new_v4().to_string(),
                action,
                profile: None,
            },
        };
        for action in [
            crate::browser::BrowserAction::ListUserTabs,
            crate::browser::BrowserAction::ClaimUserTab {
                tab: crate::browser::BrowserUserTab {
                    target_id: "fixture-target".into(),
                    url: "https://example.com/account".into(),
                    title: "Fixture account".into(),
                },
            },
        ] {
            let result = match timeout(TEST_HANG_LIMIT, broker.execute(browser(action))).await {
                Ok(result) => result,
                Err(_) => {
                    worker.close().await;
                    drop(broker);
                    close(runtime).await;
                    panic!(
                        "An unsupported action must fail before entering the old worker's effect stream"
                    );
                }
            };
            assert!(
                matches!(result, HostResult::Browser { response: crate::browser::BrowserResponse::Failed { session_id: actual, message } }
                if actual == session_id && message.contains("Update"))
            );
        }
        let mut named = browser(crate::browser::BrowserAction::Open {
            url: "https://example.com/".into(),
        });
        if let HostCommand::Browser { request, .. } = &mut named {
            request.profile = Some("personal".into());
        }
        let refused = timeout(TEST_HANG_LIMIT, broker.execute(named))
            .await
            .expect("A named profile must fail before an old worker opens its default profile");
        assert!(
            matches!(&refused, HostResult::Browser { response: crate::browser::BrowserResponse::Failed { session_id: actual, message } }
                if *actual == session_id && message.contains("named Chrome profile")),
            "{refused:?}"
        );
        for command in [
            browser(crate::browser::BrowserAction::Open {
                url: "https://example.com/".into(),
            }),
            effect(
                id,
                HostCommand::ReadFile {
                    path: "/example/item".into(),
                    offset: 0,
                    limit: 10,
                    image: None,
                },
            ),
        ] {
            let operation = {
                let broker = broker.clone();
                tokio::spawn(async move { broker.execute(command).await })
            };
            let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
            else {
                panic!("Expected an ordinary worker call");
            };
            let result = match *command {
                HostCommand::Browser { request, .. } => {
                    assert!(matches!(
                        request.action,
                        crate::browser::BrowserAction::Open { .. }
                    ));
                    HostResult::Browser {
                        response: crate::browser::BrowserResponse::Ready {
                            session_id,
                            tabs: Vec::new(),
                            output: "Legacy browser ready".into(),
                            is_error: false,
                        },
                    }
                }
                HostCommand::ReadFile { .. } => HostResult::File {
                    content: "Ordinary worker still connected".into(),
                    truncated: false,
                },
                _ => panic!("An unsupported action reached the legacy worker"),
            };
            write_frame(
                &mut worker.writer,
                &RuntimeCommand::HostReply { call_id, result },
            )
            .await
            .unwrap();
            assert!(!matches!(
                operation.await.unwrap(),
                HostResult::Failed { .. }
            ));
        }
        worker.close().await;
        drop(broker);
        close(runtime).await;
    }

    #[tokio::test]
    async fn negotiated_user_tab_support_forwards_both_actions_to_the_same_worker() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "11111111-1111-4111-8111-111111111111";
        let mut worker = Worker::connect_with_capabilities(
            broker.clone(),
            runtime.clone(),
            id,
            Some(crate::protocol::WorkerCapabilities {
                resume_agent: true,
                browser: true,
                browser_user_tabs: true,
                browser_screenshots: false,
                browser_profiles: false,
                ..Default::default()
            }),
        )
        .await;
        for action in [
            crate::browser::BrowserAction::ListUserTabs,
            crate::browser::BrowserAction::ClaimUserTab {
                tab: crate::browser::BrowserUserTab {
                    target_id: "fixture-target".into(),
                    url: "https://example.com/account".into(),
                    title: "Fixture account".into(),
                },
            },
        ] {
            let lists = matches!(action, crate::browser::BrowserAction::ListUserTabs);
            let session_id = Uuid::new_v4();
            let operation = {
                let broker = broker.clone();
                tokio::spawn(async move {
                    broker
                        .execute(HostCommand::Browser {
                            host_id: id.into(),
                            request: crate::browser::BrowserRequest {
                                owner_id: "fixture-owner".into(),
                                session_id,
                                operation_id: Uuid::new_v4().to_string(),
                                action,
                                profile: None,
                            },
                        })
                        .await
                })
            };
            let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
            else {
                panic!("Expected negotiated browser call");
            };
            let HostCommand::Browser { request, .. } = *command else {
                panic!("Expected browser operation");
            };
            assert_eq!(
                matches!(request.action, crate::browser::BrowserAction::ListUserTabs),
                lists
            );
            let response = if lists {
                crate::browser::BrowserResponse::UserTabs {
                    session_id,
                    tabs: Vec::new(),
                }
            } else {
                crate::browser::BrowserResponse::Ready {
                    session_id,
                    tabs: Vec::new(),
                    output: "Fixture tab selected".into(),
                    is_error: false,
                }
            };
            write_frame(
                &mut worker.writer,
                &RuntimeCommand::HostReply {
                    call_id,
                    result: HostResult::Browser { response },
                },
            )
            .await
            .unwrap();
            assert!(matches!(
                operation.await.unwrap(),
                HostResult::Browser { .. }
            ));
        }
        worker.close().await;
        drop(broker);
        close(runtime).await;
    }

    #[tokio::test]
    async fn a_screenshot_reaches_only_a_worker_that_negotiated_it() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let legacy = "11111111-1111-4111-8111-111111111111";
        let current = "22222222-2222-4222-8222-222222222222";
        let capabilities: crate::protocol::WorkerCapabilities = serde_json::from_str(
            r#"{"resume_agent":true,"browser":true,"browser_user_tabs":true}"#,
        )
        .unwrap();
        assert!(!capabilities.browser_screenshots);
        let old = Worker::connect_with_capabilities(
            broker.clone(),
            runtime.clone(),
            legacy,
            Some(capabilities),
        )
        .await;
        let mut new = Worker::connect_with_capabilities(
            broker.clone(),
            runtime.clone(),
            current,
            Some(crate::protocol::WorkerCapabilities {
                resume_agent: true,
                browser: true,
                browser_user_tabs: true,
                browser_screenshots: true,
                browser_profiles: true,
                ..Default::default()
            }),
        )
        .await;
        let session_id = Uuid::new_v4();
        let screenshot = move |host: &str| HostCommand::Browser {
            host_id: host.into(),
            request: crate::browser::BrowserRequest {
                owner_id: "fixture-owner".into(),
                session_id,
                operation_id: Uuid::new_v4().to_string(),
                action: crate::browser::BrowserAction::Screenshot {
                    tab_id: 1,
                    full_page: false,
                },
                profile: None,
            },
        };
        let refused = timeout(TEST_HANG_LIMIT, broker.execute(screenshot(legacy)))
            .await
            .expect("An old worker's screenshot must fail before reaching its effect stream");
        assert!(
            matches!(&refused, HostResult::Browser { response: crate::browser::BrowserResponse::Failed { session_id: actual, message } }
                if *actual == session_id && message.contains("Update Beep Boop on this host before taking browser screenshots")),
            "{refused:?}"
        );
        let capture = crate::browser::BrowserCapture {
            data_base64: "iVBORw0KGgo=".into(),
            sha256: "4c4b6a3be1314ab86138bef4314dde022e600960d8689a2c8f8631802d20dab6".into(),
        };
        let operation = {
            let broker = broker.clone();
            tokio::spawn(async move { broker.execute(screenshot(current)).await })
        };
        let RuntimeEventKind::HostCall { call_id, command } = event(&mut new.reader).await else {
            panic!("Expected the negotiated screenshot call");
        };
        assert!(matches!(
            *command,
            HostCommand::Browser {
                request: crate::browser::BrowserRequest {
                    action: crate::browser::BrowserAction::Screenshot {
                        tab_id: 1,
                        full_page: false
                    },
                    ..
                },
                ..
            }
        ));
        write_frame(
            &mut new.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Browser {
                    response: crate::browser::BrowserResponse::Screenshot {
                        session_id,
                        tabs: Vec::new(),
                        capture: capture.clone(),
                    },
                },
            },
        )
        .await
        .unwrap();
        assert!(matches!(
            operation.await.unwrap(),
            HostResult::Browser { response: crate::browser::BrowserResponse::Screenshot { capture: received, .. } } if received == capture
        ));
        old.close().await;
        new.close().await;
        drop(broker);
        close(runtime).await;
    }

    #[tokio::test]
    async fn a_peer_answers_an_image_read_with_a_chunk_and_keeps_its_connection() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "11111111-1111-4111-8111-111111111111";
        let mut worker = Worker::connect(broker.clone(), runtime.clone(), id).await;
        let chunk = HostResult::ImageChunk {
            media_type: ImageMediaType::Png,
            size_bytes: 3,
            stamp: "fixture-stamp".into(),
            at: 0,
            data_base64: "iVBO".into(),
        };
        let text = HostResult::File {
            content: "after the image".into(),
            truncated: false,
        };
        for (image, reply) in [(Some(ImageRead::Start), chunk), (None, text)] {
            let operation = {
                let (broker, image) = (broker.clone(), image.clone());
                tokio::spawn(async move {
                    broker
                        .execute(effect(
                            id,
                            HostCommand::ReadFile {
                                path: "/example/shot.png".into(),
                                offset: 0,
                                limit: 10,
                                image,
                            },
                        ))
                        .await
                })
            };
            let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
            else {
                panic!("Expected the forwarded read");
            };
            assert!(
                matches!(*command, HostCommand::ReadFile { image: ref forwarded, .. } if *forwarded == image)
            );
            write_frame(
                &mut worker.writer,
                &RuntimeCommand::HostReply {
                    call_id,
                    result: reply.clone(),
                },
            )
            .await
            .unwrap();
            assert_eq!(
                serde_json::to_value(operation.await.unwrap()).unwrap(),
                serde_json::to_value(reply).unwrap()
            );
        }
        worker.close().await;
        drop(broker);
        close(runtime).await;
    }

    #[tokio::test]
    async fn replacement_connections_own_new_effects_and_old_cleanup_cannot_remove_them() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "11111111-1111-4111-8111-111111111111";
        let mut old = Worker::connect(broker.clone(), runtime.clone(), id).await;
        let first = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker
                    .execute(effect(
                        id,
                        HostCommand::ReadFile {
                            path: "/example/item".into(),
                            offset: 0,
                            limit: 10,
                            image: None,
                        },
                    ))
                    .await
            })
        };
        assert!(matches!(
            event(&mut old.reader).await,
            RuntimeEventKind::HostCall { .. }
        ));
        let mut new = Worker::connect(broker.clone(), runtime.clone(), id).await;
        assert!(
            matches!(timeout(TEST_HANG_LIMIT,first).await.unwrap().unwrap(),HostResult::Failed { message, .. } if message.contains("not replayed"))
        );
        old.close().await;
        let next = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker
                    .execute(effect(
                        id,
                        HostCommand::ReadFile {
                            path: "/example/item".into(),
                            offset: 0,
                            limit: 10,
                            image: None,
                        },
                    ))
                    .await
            })
        };
        let RuntimeEventKind::HostCall { call_id, .. } = event(&mut new.reader).await else {
            panic!("Expected new connection effect")
        };
        write_frame(
            &mut new.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::File {
                    content: "from new".into(),
                    truncated: false,
                },
            },
        )
        .await
        .unwrap();
        assert!(matches!(next.await.unwrap(),HostResult::File{content,..} if content=="from new"));
        new.close().await;
        close(runtime).await;
    }

    #[tokio::test]
    async fn lost_effect_reply_is_uncertain_without_fallback_or_automatic_replay() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "22222222-2222-4222-8222-222222222222";
        let mut worker = Worker::connect(broker.clone(), runtime.clone(), id).await;
        let marker = directory.path().join("side-effect");
        let command = HostCommand::Exec {
            sender_conversation_id: None,
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf x >> \"$1\"".into(),
                "fixture".into(),
                marker.to_str().unwrap().into(),
            ],
            cwd: "/".into(),
            timeout_seconds: 2,
        };
        let pending = {
            let broker = broker.clone();
            let command = command.clone();
            tokio::spawn(async move { broker.execute(effect(id, command)).await })
        };
        let RuntimeEventKind::HostCall {
            command: remote_command,
            ..
        } = event(&mut worker.reader).await
        else {
            panic!("Expected effect")
        };
        assert!(matches!(
            crate::host::Executor::new(
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap()
            )
            .execute(*remote_command)
            .await,
            HostResult::Process { exit_code: 0, .. }
        ));
        worker.close().await;
        assert!(
            matches!(pending.await.unwrap(),HostResult::Failed { message, .. } if message.contains("reply was lost"))
        );
        assert!(matches!(
            broker.execute(effect(id, command)).await,
            HostResult::Failed { .. }
        ));
        assert_eq!(fs::read_to_string(marker).unwrap(), "x");
        close(runtime).await;
    }

    #[tokio::test]
    async fn remote_exec_reply_wait_follows_its_requested_deadline_and_never_replays() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let id = "44444444-4444-4444-8444-444444444444";
        let mut worker = Worker::connect(broker.clone(), runtime.clone(), id).await;
        let marker = directory.path().join("must-not-run-on-coordinator");
        let pending = {
            let broker = broker.clone();
            let marker = marker.clone();
            tokio::spawn(async move {
                broker
                    .execute(effect(
                        id,
                        HostCommand::WriteFile {
                            path: marker.to_str().unwrap().into(),
                            content: "fallback".into(),
                        },
                    ))
                    .await
            })
        };
        // This first request is answered immediately, exercising the actual
        // connected worker before withholding an Exec reply.
        let RuntimeEventKind::HostCall { call_id, .. } = event(&mut worker.reader).await else {
            panic!("Expected file effect")
        };
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
        assert!(matches!(pending.await.unwrap(), HostResult::Written));
        let pending = {
            let broker = broker.clone();
            let marker = marker.clone();
            tokio::spawn(async move {
                broker
                    .execute(effect(
                        id,
                        HostCommand::Exec {
                            sender_conversation_id: None,
                            program: "/bin/sh".into(),
                            args: vec![
                                "-c".into(),
                                "printf fallback > \"$1\"".into(),
                                "fixture".into(),
                                marker.to_str().unwrap().into(),
                            ],
                            cwd: "/".into(),
                            timeout_seconds: 1,
                        },
                    ))
                    .await
            })
        };
        let RuntimeEventKind::HostCall { call_id, .. } = event(&mut worker.reader).await else {
            panic!("Expected Exec effect")
        };
        let result=timeout(Duration::from_secs(13),pending).await.expect("The requested one-second deadline plus transport grace must replace the old fixed305-second wait").unwrap();
        assert!(
            matches!(result,HostResult::Failed { message, .. } if message.contains("not replayed"))
        );
        assert!(
            !marker.exists(),
            "The coordinator must not run the timed-out effect"
        );
        assert!(
            timeout(Duration::from_millis(20), worker.reader.next_frame())
                .await
                .is_err(),
            "An unanswered effect must never be replayed"
        );
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
        worker.close().await;
        close(runtime).await;
    }

    #[tokio::test]
    async fn unknown_worker_replies_cannot_complete_another_connections_effects() {
        let (directory, runtime) = runtime().await;
        let broker = Arc::new(
            Broker::new(
                None,
                directory.path(),
                crate::rex::RexClient::for_process(None).unwrap(),
            )
            .unwrap(),
        );
        let worker = Worker::connect(
            broker.clone(),
            runtime.clone(),
            "33333333-3333-4333-8333-333333333333",
        )
        .await;
        let Worker {
            reader,
            mut writer,
            task,
        } = worker;
        write_frame(
            &mut writer,
            &RuntimeCommand::HostReply {
                call_id: "unowned".into(),
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
        assert!(
            timeout(TEST_HANG_LIMIT, task)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        drop((reader, writer));
        assert!(broker.peers.lock().await.is_empty());
        close(runtime).await;
    }
}
