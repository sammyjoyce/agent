//! Effects run on the attached CLI's machine, never an implicit fallback host.
use crate::serialized_spawn::SerializedTokioSpawn;
use std::{
    future::Future,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::{sleep, timeout},
};

use crate::{
    embeddings::{EmbeddingProvider, llama::LlamaProvider},
    history::{HistorySource, codex::CodexHistory},
    protocol::{HostCommand, HostDelivery, HostResult, TaskId, WorkerHost, WorkerRef},
    resources::{ResourceBackend, git::GitBackend},
    rex::{
        BlockId, HostId, RexClient, RexError, RexIdentity, SessionId, WindowId, WorkerBinding,
        WorkerResume,
    },
    runtime::effects::EffectGroup,
};
use uuid::Uuid;

pub const DEFAULT_TIMEOUT_SECONDS: u16 = 15 * 60;
pub const ACTOR_CONVERSATION_ENV: &str = "BEEP_BOOP_ACTOR_CONVERSATION";

pub mod effects;
mod file_read;

/// Local process execution has one result shape; the wire enum is constructed
/// only when serving a host request or returning a capture to another process.
#[derive(Debug)]
pub(crate) struct ProcessOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProcessEnding {
    Exited,
    TimedOut,
    Cancelled,
}

pub(crate) async fn until_cancelled(mut cancelled: tokio::sync::watch::Receiver<bool>) {
    loop {
        if *cancelled.borrow_and_update() {
            return;
        }
        if cancelled.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl From<ProcessOutput> for HostResult {
    fn from(output: ProcessOutput) -> Self {
        Self::Process {
            exit_code: output.exit_code,
            stdout: output.stdout,
            stderr: output.stderr,
            truncated: output.truncated,
        }
    }
}

pub(crate) struct ProcessRequest<'a> {
    program: &'a str,
    args: &'a [String],
    cwd: &'a Path,
    deadline: Duration,
    output_limit: usize,
    sender_conversation_id: Option<&'a str>,
    environment: Option<&'a [(String, String)]>,
    stdin: Option<&'a [u8]>,
}

impl<'a> ProcessRequest<'a> {
    pub fn new(
        program: &'a str,
        args: &'a [String],
        cwd: &'a Path,
        deadline: Duration,
        output_limit: usize,
    ) -> std::result::Result<Self, ProcessFailure> {
        if program.is_empty() || !cwd.is_absolute() || deadline.is_zero() || output_limit == 0 {
            return Err(ProcessFailure::NotStarted(anyhow::anyhow!(
                "Command needs a program, absolute directory, positive timeout and output limit"
            )));
        }
        Ok(Self {
            program,
            args,
            cwd,
            deadline,
            output_limit,
            sender_conversation_id: None,
            environment: None,
            stdin: None,
        })
    }

    /// The child reads exactly these bytes and then end of input.
    pub fn with_stdin(mut self, bytes: &'a [u8]) -> Self {
        self.stdin = Some(bytes);
        self
    }

    pub fn with_only_environment(mut self, environment: &'a [(String, String)]) -> Self {
        self.environment = Some(environment);
        self
    }

    pub fn with_sender_conversation(mut self, sender_conversation_id: Option<&'a str>) -> Self {
        self.sender_conversation_id = sender_conversation_id;
        self
    }
}

#[derive(Debug)]
pub(crate) enum ProcessFailure {
    NotStarted(anyhow::Error),
    OutcomeUncertain(anyhow::Error),
}

impl ProcessFailure {
    fn delivery(&self) -> HostDelivery {
        match self {
            Self::NotStarted(_) => HostDelivery::NotStarted,
            Self::OutcomeUncertain(_) => HostDelivery::OutcomeUncertain,
        }
    }
    fn cause(&self) -> &anyhow::Error {
        match self {
            Self::NotStarted(error) | Self::OutcomeUncertain(error) => error,
        }
    }
}

impl std::fmt::Display for ProcessFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:#}", self.cause())
    }
}

impl std::error::Error for ProcessFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.cause().as_ref())
    }
}

fn failure(error: anyhow::Error) -> HostResult {
    let delivery = error
        .downcast_ref::<ProcessFailure>()
        .map(ProcessFailure::delivery)
        .or_else(|| {
            matches!(error.downcast_ref::<RexError>(), Some(RexError::InvalidId))
                .then_some(HostDelivery::NotStarted)
        });
    HostResult::Failed {
        message: error.to_string(),
        delivery,
    }
}

/// One service owns its history connection and warm embedding child.
pub struct Executor {
    rex: RexClient,
    history: CodexHistory,
    embeddings: tokio::sync::Mutex<Option<Arc<LlamaProvider>>>,
    state: PathBuf,
    daemon: crate::tailnet::Daemon,
    browser: crate::browser::BrowserHost,
}

impl Executor {
    pub fn new(state: &Path, rex: RexClient) -> Self {
        Self::with_tailscale(state, crate::tailnet::Daemon::default(), rex)
    }

    pub fn with_tailscale(state: &Path, daemon: crate::tailnet::Daemon, rex: RexClient) -> Self {
        Self {
            rex,
            history: CodexHistory::new(),
            embeddings: tokio::sync::Mutex::new(None),
            state: state.to_owned(),
            daemon,
            browser: crate::browser::BrowserHost::default(),
        }
    }

    pub fn with_browser(
        mut self,
        runtime: &Path,
        config: Option<crate::browser::BrowserConfig>,
    ) -> Self {
        self.browser = crate::browser::BrowserHost::new(runtime, config);
        self
    }

    pub async fn execute(&self, command: HostCommand) -> HostResult {
        let result = match command {
            HostCommand::AttachmentWrite {
                attachment,
                offset,
                data_base64,
                complete,
            } => {
                crate::attachments::write_on_host(
                    &self.state,
                    attachment,
                    offset,
                    data_base64,
                    complete,
                )
                .await
            }
            HostCommand::Browser { host_id, request } => {
                async {
                    require_local_host(&self.rex, &host_id).await?;
                    let (_owner, cancelled) = tokio::sync::watch::channel(false);
                    Ok(HostResult::Browser {
                        response: self.browser.execute(request, cancelled).await,
                    })
                }
                .await
            }
            HostCommand::MachineSnapshot => crate::machines::observe(&self.daemon)
                .await
                .map(|snapshot| HostResult::MachineSnapshot { snapshot }),
            HostCommand::History { request } => self
                .history
                .request(request)
                .await
                .map(|response| HostResult::History { response }),
            HostCommand::Embed { texts, purpose } => {
                async {
                    let provider = {
                        let mut saved = self.embeddings.lock().await;
                        if saved.is_none() {
                            *saved = Some(Arc::new(LlamaProvider::from_environment(&self.state)?));
                        }
                        saved
                            .as_ref()
                            .cloned()
                            .context("Embedding provider did not initialize")?
                    };
                    Ok(HostResult::Embeddings {
                        batch: provider.embed(&texts, purpose).await?,
                    })
                }
                .await
            }
            command => execute_inner(&self.rex, command).await,
        };
        result.unwrap_or_else(failure)
    }

    pub async fn execute_cancelled(
        &self,
        command: HostCommand,
        mut cancelled: tokio::sync::watch::Receiver<bool>,
    ) -> HostResult {
        if let HostCommand::Browser { host_id, request } = &command {
            return match require_local_host(&self.rex, host_id).await {
                Ok(()) => HostResult::Browser {
                    response: self.browser.execute(request.clone(), cancelled).await,
                },
                Err(error) => HostResult::Failed {
                    delivery: Some(HostDelivery::NotStarted),
                    message: error.to_string(),
                },
            };
        }
        if matches!(&command, HostCommand::Embed { .. }) {
            // Embeddings have no external write to reconcile. Dropping this
            // future releases its place behind background corpus work.
            return tokio::select! {
                biased;
                () = async {
                    loop {
                        if *cancelled.borrow_and_update() { return; }
                        if cancelled.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => HostResult::Failed { delivery: None, message: "History embedding was interrupted".into() },
                result = self.execute(command) => result,
            };
        }
        if let HostCommand::Exec {
            program,
            args,
            cwd,
            timeout_seconds,
            sender_conversation_id,
        } = &command
            && !crate::sources::messages_read::is_read(program, args)
        {
            if *cancelled.borrow() {
                return HostResult::Process {
                    exit_code: 143,
                    stdout: String::new(),
                    stderr: "Command cancelled before starting.".into(),
                    truncated: false,
                };
            }
            let result = async {
                let request = ProcessRequest::new(
                    program,
                    args,
                    Path::new(cwd),
                    Duration::from_secs(u64::from(*timeout_seconds)),
                    256 * 1024,
                )?
                .with_sender_conversation(sender_conversation_id.as_deref());
                Ok::<_, anyhow::Error>(
                    run_process_until(request, until_cancelled(cancelled))
                        .await?
                        .into(),
                )
            }
            .await;
            return result.unwrap_or_else(failure);
        }
        // Non-process effects may have already committed an external write.
        // Keep ownership until their real result arrives instead of guessing.
        self.execute(command).await
    }
}

async fn execute_inner(rex: &RexClient, command: HostCommand) -> Result<HostResult> {
    match command {
        HostCommand::AttachmentWrite { .. } => {
            anyhow::bail!("Attachment transfer needs its owning host executor")
        }
        HostCommand::History { .. }
        | HostCommand::Browser { .. }
        | HostCommand::Embed { .. }
        | HostCommand::ReadUsage { .. }
        | HostCommand::MachineSnapshot => {
            anyhow::bail!("This operation requires a service-owned host executor")
        }
        HostCommand::ReloadGuidance => anyhow::bail!("Shared guidance belongs to the coordinator"),
        HostCommand::ProjectGuidance { cwd } => {
            ensure!(
                Path::new(&cwd).is_absolute(),
                "Project guidance requires an absolute directory"
            );
            Ok(HostResult::ProjectGuidance {
                snapshot: crate::instructions::project_snapshot(Path::new(&cwd))?,
            })
        }
        HostCommand::InspectWorker { binding } => {
            let binding = ExecutionBinding::try_from(&binding)?;
            let identity = rex.whoami().await?;
            ensure!(
                identity.host_id == binding.host_id,
                "Worker belongs to another host"
            );
            Ok(HostResult::WorkerPresence {
                presence: rex
                    .worker_presence(&binding.native, binding.rex_instance_id, &identity.host_id)
                    .await?,
            })
        }
        HostCommand::Prepare { .. }
        | HostCommand::Apply { .. }
        | HostCommand::InspectEffect { .. } => Ok(HostResult::Failed {
            message: "Counter effects require a negotiated registered node".into(),
            delivery: Some(HostDelivery::NotStarted),
        }),
        HostCommand::Describe { .. }
        | HostCommand::Observe { .. }
        | HostCommand::ReadAnomaly { .. } => Ok(HostResult::Failed {
            message: "Coding observations require a registered node route".into(),
            delivery: Some(HostDelivery::NotStarted),
        }),
        HostCommand::OnNode { .. }
        | HostCommand::Background { .. }
        | HostCommand::Dreams { .. }
        | HostCommand::ReadContext { .. }
        | HostCommand::SearchContext { .. } => {
            anyhow::bail!("This operation requires the coordinator's registered host broker")
        }
        HostCommand::ResourceAllocate { request } => {
            require_local_host(rex, &request.host_id).await?;
            Ok(HostResult::Resource {
                report: GitBackend::default().allocate(request).await,
            })
        }
        HostCommand::ResourceInspect { record } => {
            require_local_host(rex, &record.host_id).await?;
            Ok(HostResult::Resource {
                report: GitBackend::default().inspect(*record).await,
            })
        }
        HostCommand::ResourcePlanCleanup { record } => {
            require_local_host(rex, &record.host_id).await?;
            let directory = dirs::data_local_dir()
                .context("No local application data directory")?
                .join("agent/cleanup");
            let directory = directory
                .to_str()
                .context("Cleanup directory must be UTF-8")?;
            Ok(HostResult::Resource {
                report: GitBackend::default().plan_cleanup(*record, directory).await,
            })
        }
        HostCommand::ResourceCollect { record, plan } => {
            require_local_host(rex, &record.host_id).await?;
            Ok(HostResult::Resource {
                report: GitBackend::default().collect(*record, plan).await,
            })
        }
        HostCommand::Exec {
            program,
            args,
            cwd,
            timeout_seconds,
            sender_conversation_id,
        } => {
            let request = ProcessRequest::new(
                &program,
                &args,
                Path::new(&cwd),
                Duration::from_secs(timeout_seconds.into()),
                256 * 1024,
            )?
            .with_sender_conversation(sender_conversation_id.as_deref());
            if crate::sources::messages_read::is_read(&program, &args) {
                return crate::rex::source::execute(program, args, cwd, timeout_seconds).await;
            }
            Ok(run_process(request).await?.into())
        }
        HostCommand::ReadFile {
            path,
            offset,
            limit,
            image,
        } => file_read::read_file(&path, offset, limit, image).await,
        HostCommand::WriteFile { path, content } => {
            fs::write(path, content)
                .await
                .context("Could not write the requested file")?;
            Ok(HostResult::Written)
        }
        HostCommand::EditFile { path, old, new } => {
            ensure!(!old.is_empty(), "Edit needs nonempty original text");
            let contents = fs::read_to_string(&path)
                .await
                .context("Could not read the file to edit")?;
            ensure!(
                contents.match_indices(&old).count() == 1,
                "Edit must match exactly one occurrence; read the file again"
            );
            fs::write(path, contents.replacen(&old, &new, 1))
                .await
                .context("Could not save the edit")?;
            Ok(HostResult::Written)
        }
        HostCommand::SpawnWorker {
            host,
            task_id,
            allocation_id,
            title,
            parent,
        } => {
            let parent = match parent.as_ref().map(ExecutionBinding::try_from).transpose() {
                Ok(parent) => parent,
                Err(error) => return Ok(not_started(error.into())),
            };
            spawn_worker(
                rex,
                &host,
                &task_id,
                &allocation_id,
                &title,
                parent.as_ref(),
                None,
            )
            .await
        }
        HostCommand::SpawnWorkspaceWorker {
            host,
            workspace,
            task_id,
            allocation_id,
            title,
        } => {
            spawn_worker(
                rex,
                &host,
                &task_id,
                &allocation_id,
                &title,
                None,
                Some(workspace.as_ref()),
            )
            .await
        }
        HostCommand::SpawnSubagent {
            host,
            parent,
            task_id,
            agent_id,
            allocation_id,
            title,
        } => {
            let checked = async {
                let parent = ExecutionBinding::try_from(&parent)?;
                let identity = rex.whoami().await?;
                ensure!(
                    identity.host_id == parent.host_id,
                    "Subagent must use its task's host"
                );
                let native = parent.native;
                rex.verify_recorded_pane(&native, &identity.host_id).await?;
                Ok((identity, native))
            }
            .await;
            let (identity, native) = match checked {
                Ok(checked) => checked,
                Err(error) => return Ok(not_started(error)),
            };
            let args = worker_args(rex, &host, &task_id, &allocation_id, Some(&agent_id));
            let created = rex
                .create_worker_window(
                    &native.session_id,
                    &title,
                    &host.agent_program,
                    &args,
                    Path::new(&host.cwd),
                )
                .await;
            created_worker(rex, created, &identity).await
        }
        HostCommand::ResumeWorker {
            host,
            binding,
            task_id,
            allocation_id,
        } => {
            resume_bound_worker(
                rex,
                host,
                ExecutionBinding::try_from(&binding)?,
                task_id,
                allocation_id,
                None,
            )
            .await
        }
        HostCommand::ResumeAgentWorker {
            host,
            binding,
            task_id,
            agent_id,
            allocation_id,
        } => {
            resume_bound_worker(
                rex,
                host,
                ExecutionBinding::try_from(&binding)?,
                task_id,
                allocation_id,
                Some(agent_id),
            )
            .await
        }
    }
}

// Child identity is a distinct wire command: older nodes must reject it before
// effects instead of silently starting a parent with a child's allocation.
async fn resume_bound_worker(
    client: &RexClient,
    host: WorkerHost,
    binding: ExecutionBinding,
    task_id: TaskId,
    allocation_id: String,
    agent_id: Option<String>,
) -> Result<HostResult> {
    let native = &binding.native;
    let checked = async {
        let identity = client.whoami().await?;
        ensure!(
            identity.host_id == binding.host_id,
            "Worker host identity changed"
        );
        let presence = client
            .worker_presence(native, binding.rex_instance_id, &identity.host_id)
            .await?;
        ensure!(
            !matches!(presence, crate::protocol::WorkerPresence::MissingSession),
            "The task session was closed; reconcile its allocation before reopening"
        );
        Ok((identity, presence))
    }
    .await;
    let (identity, presence) = match checked {
        Ok(checked) => checked,
        Err(error) => return Ok(resume_created_nothing(error)),
    };
    if matches!(presence, crate::protocol::WorkerPresence::MissingTerminal) {
        return match client
            .create_worker_window(
                &native.session_id,
                "Chat",
                &host.agent_program,
                &worker_args(client, &host, &task_id, &allocation_id, agent_id.as_deref()),
                Path::new(&host.cwd),
            )
            .await
        {
            Ok(restored) if client.confirm_creation(&restored, &identity).await => {
                promote(client, &restored.session_id).await;
                Ok(HostResult::Spawned {
                    binding: ExecutionBinding {
                        host_id: binding.host_id,
                        native: restored,
                        rex_instance_id: Some(identity.instance_id),
                    }
                    .worker_ref(),
                })
            }
            Ok(_) => Ok(HostResult::CreationUncertain {
                session_id: Some(binding.native.session_id.to_string()),
            }),
            Err(RexError::CreationUncertain { session_id }) => Ok(HostResult::CreationUncertain {
                session_id: session_id.map(|id| id.to_string()),
            }),
            Err(error) => Ok(resume_created_nothing(error.into())),
        };
    }
    // A running client drains new pending inputs itself. An exited pane
    // needs a new execution in this same session, handled by Rex below.
    resume_worker(
        client,
        &host,
        &task_id,
        &allocation_id,
        &binding,
        &identity,
        agent_id.as_deref(),
    )
    .await
}

fn resume_created_nothing(error: anyhow::Error) -> HostResult {
    HostResult::Failed {
        message: error.to_string(),
        delivery: Some(HostDelivery::NotStarted),
    }
}

async fn require_local_host(rex: &RexClient, expected: &str) -> Result<()> {
    let expected = HostId::parse(expected)?;
    let identity = rex.whoami().await?;
    ensure!(
        identity.host_id == expected,
        "Resource belongs to another host"
    );
    Ok(())
}

struct ExecutionBinding {
    host_id: HostId,
    native: WorkerBinding,
    rex_instance_id: Option<Uuid>,
}

impl TryFrom<&WorkerRef> for ExecutionBinding {
    type Error = RexError;
    fn try_from(binding: &WorkerRef) -> std::result::Result<Self, Self::Error> {
        Ok(Self {
            host_id: HostId::parse(&binding.host_id)?,
            native: WorkerBinding {
                session_id: SessionId::parse(&binding.session_id)?,
                window_id: WindowId::parse(&binding.window_id)?,
                block_id: BlockId::parse(&binding.block_id)?,
                // The protocol records identity, not a live Rex revision.
                revision: 0,
            },
            rex_instance_id: binding
                .rex_instance_id
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .map_err(|_| RexError::InvalidId)?,
        })
    }
}

impl ExecutionBinding {
    /// The protocol's record of this binding. The protocol type stays plain
    /// data; only the host knows how its validated form maps onto it.
    fn worker_ref(self) -> WorkerRef {
        WorkerRef {
            host_id: self.host_id.to_string(),
            session_id: self.native.session_id.to_string(),
            window_id: self.native.window_id.to_string(),
            block_id: self.native.block_id.to_string(),
            rex_instance_id: self.rex_instance_id.map(|id| id.to_string()),
        }
    }
}

fn worker_args(
    rex: &RexClient,
    host: &WorkerHost,
    task_id: &TaskId,
    allocation_id: &str,
    agent_id: Option<&str>,
) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(launch) = &host.launch {
        for (flag, value) in [
            ("--state-dir", &launch.state_dir),
            ("--runtime", &launch.runtime),
            ("--config", &launch.config),
            ("--instructions", &launch.instructions),
        ] {
            if let Some(value) = value {
                args.extend([flag.into(), value.clone()]);
            }
        }
    }
    if let Some(coordinator) = &host.coordinator {
        args.extend(["--coordinator".into(), coordinator.clone()]);
    }
    args.extend(rex.rex_server_args());
    args.extend([
        "run-task".into(),
        task_id.to_string(),
        "--allocation-id".into(),
        allocation_id.into(),
    ]);
    if let Some(agent_id) = agent_id {
        args.extend(["--agent-id".into(), agent_id.into()]);
    }
    if let Some(model) = host
        .launch
        .as_ref()
        .and_then(|launch| launch.model.as_ref())
    {
        args.extend(model.cli_args());
    }
    args
}

async fn spawn_worker(
    client: &RexClient,
    host: &WorkerHost,
    task_id: &TaskId,
    allocation_id: &str,
    title: &str,
    parent: Option<&ExecutionBinding>,
    workspace: Option<Option<&crate::protocol::WorkerRef>>,
) -> Result<HostResult> {
    let checked = async {
        let expected = host.host_id.as_deref().map(HostId::parse).transpose()?;
        let identity = client.whoami().await?;
        ensure!(
            expected.is_none_or(|id| id == identity.host_id),
            "Worker host differs from this node's native Rex identity"
        );
        let origin = if let Some(Some(workspace)) = workspace {
            let owned = ExecutionBinding::try_from(workspace)?;
            ensure!(owned.host_id == identity.host_id, "Workspace host changed");
            if owned.rex_instance_id == Some(identity.instance_id) {
                client.inspect_session(&owned.native.session_id).await?;
            } else {
                client
                    .verify_recorded_pane(&owned.native, &identity.host_id)
                    .await?;
            }
            Some(owned.native.session_id)
        } else {
            match parent {
                Some(parent) => {
                    ensure!(
                        identity.host_id == parent.host_id,
                        "The feedback terminal must use its originating host"
                    );
                    // The origin pane is on the personal Rex, which a private client cannot reach.
                    if client.is_private() {
                        None
                    } else {
                        let native = &parent.native;
                        client
                            .inspect_session(&native.session_id)
                            .await?
                            .verify_binding(native, &identity.host_id)?;
                        Some(native.session_id.clone())
                    }
                }
                None => None,
            }
        };
        Ok((identity, origin))
    }
    .await;
    let (identity, origin) = match checked {
        Ok(checked) => checked,
        Err(error) => return Ok(not_started(error)),
    };
    let args = worker_args(client, host, task_id, allocation_id, None);
    let created = match &origin {
        Some(session) => {
            client
                .create_worker_window(
                    session,
                    title,
                    &host.agent_program,
                    &args,
                    Path::new(&host.cwd),
                )
                .await
        }
        None if workspace.is_some() => {
            client
                .create_workspace_session(title, &host.agent_program, &args, Path::new(&host.cwd))
                .await
        }
        None => {
            client
                .create_session(title, &host.agent_program, &args, Path::new(&host.cwd))
                .await
        }
    };
    created_worker(client, created, &identity).await
}

fn not_started(error: anyhow::Error) -> HostResult {
    HostResult::NotStarted {
        message: error.to_string(),
    }
}

async fn created_worker(
    client: &RexClient,
    created: Result<WorkerBinding, RexError>,
    identity: &RexIdentity,
) -> Result<HostResult> {
    match created {
        Ok(binding) => {
            if !client.confirm_creation(&binding, identity).await {
                return Ok(HostResult::CreationUncertain {
                    session_id: Some(binding.session_id.to_string()),
                });
            }
            promote(client, &binding.session_id).await;
            Ok(HostResult::Spawned {
                binding: ExecutionBinding {
                    host_id: identity.host_id.clone(),
                    native: binding,
                    rex_instance_id: Some(identity.instance_id),
                }
                .worker_ref(),
            })
        }
        Err(RexError::CreationUncertain { session_id }) => Ok(HostResult::CreationUncertain {
            session_id: session_id.map(|id| id.to_string()),
        }),
        Err(error @ RexError::ServerDown { .. }) => Ok(not_started(error.into())),
        Err(error) => Err(error.into()),
    }
}

async fn promote(client: &RexClient, session: &SessionId) {
    if client.promote_session(session).await.is_err() {
        eprintln!("Rex could not update session order; worker is retained.");
    }
}

async fn resume_worker(
    client: &RexClient,
    host: &WorkerHost,
    task_id: &TaskId,
    allocation_id: &str,
    binding: &ExecutionBinding,
    identity: &RexIdentity,
    agent_id: Option<&str>,
) -> Result<HostResult> {
    promote(client, &binding.native.session_id).await;
    match client
        .resume_worker(
            &binding.native,
            binding.rex_instance_id,
            identity,
            &host.agent_program,
            &worker_args(client, host, task_id, allocation_id, agent_id),
            Path::new(&host.cwd),
        )
        .await
    {
        Ok(WorkerResume::Running) => Ok(HostResult::Written),
        Ok(WorkerResume::Pending) => Ok(HostResult::WorkerPresence {
            presence: crate::protocol::WorkerPresence::Pending,
        }),
        Ok(WorkerResume::Started(replacement)) => Ok(HostResult::Spawned {
            binding: ExecutionBinding {
                host_id: binding.host_id.clone(),
                native: replacement,
                rex_instance_id: Some(identity.instance_id),
            }
            .worker_ref(),
        }),
        Err(RexError::CreationUncertain { session_id }) => Ok(HostResult::CreationUncertain {
            session_id: session_id.map(|id| id.to_string()),
        }),
        Err(error) => Ok(resume_created_nothing(error.into())),
    }
}

struct ProcessGroup(libc::pid_t);
impl ProcessGroup {
    fn terminate(&mut self) {
        if self.0 != 0 {
            // The child remains unreaped until after its process group is
            // terminated, so this group ID cannot identify an unrelated job.
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
            self.0 = 0;
        }
    }
}
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.terminate();
    }
}

async fn captured(mut reader: impl AsyncRead + Unpin, maximum: usize) -> Result<(Vec<u8>, bool)> {
    let mut result = Vec::new();
    let mut buffer = [0_u8; 8192];
    let mut truncated = false;
    loop {
        let length = reader.read(&mut buffer).await?;
        if length == 0 {
            return Ok((result, truncated));
        }
        let retained = length.min(maximum.saturating_sub(result.len()));
        result.extend_from_slice(&buffer[..retained]);
        truncated |= retained != length;
    }
}

async fn exited_unreaped(pid: libc::pid_t) -> Result<()> {
    loop {
        let exited = {
            // WNOWAIT observes exit without releasing the PID/group name.
            // Keep platform siginfo (which is not Send) out of the future.
            let mut information: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid.try_into()?,
                    &mut information,
                    libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
                )
            };
            if result == -1 {
                return Err(std::io::Error::last_os_error().into());
            }
            information.si_signo != 0
        };
        if exited {
            return Ok(());
        }
        sleep(Duration::from_millis(10)).await;
    }
}

pub(crate) async fn run_process(
    request: ProcessRequest<'_>,
) -> std::result::Result<ProcessOutput, ProcessFailure> {
    run_process_until(request, std::future::pending()).await
}

/// Cancellation retains the same group ownership, reaping and pipe draining as
/// timeout. Dropping the future also kills the group through its owned guard.
pub(crate) async fn run_process_until(
    request: ProcessRequest<'_>,
    cancelled: impl Future<Output = ()>,
) -> std::result::Result<ProcessOutput, ProcessFailure> {
    run_process_ending(request, cancelled)
        .await
        .map(|(output, _)| output)
}

pub(crate) async fn run_process_ending(
    request: ProcessRequest<'_>,
    cancelled: impl Future<Output = ()>,
) -> std::result::Result<(ProcessOutput, ProcessEnding), ProcessFailure> {
    let ProcessRequest {
        program,
        args,
        cwd,
        deadline,
        output_limit,
        sender_conversation_id,
        environment,
        stdin,
    } = request;
    let mut command = Command::new(program);
    if let Some(environment) = environment {
        command.env_clear().envs(environment.iter().cloned());
    }
    // Never pass a terminal's OSC 7577 Program Resume secret to hosted tools or
    // child commands, even when an explicit environment map was supplied.
    command.env_remove(crate::serialized_spawn::PROGRAM_RESUME_TOKEN_ENV);
    // Actor identity belongs to this effect, never to the long-lived host's
    // inherited environment or an earlier task.
    if let Some(sender) = sender_conversation_id {
        command.env(ACTOR_CONVERSATION_ENV, sender);
    } else {
        command.env_remove(ACTOR_CONVERSATION_ENV);
    }
    let mut child = command
        .args(args)
        .current_dir(cwd)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn_serialized()
        .map_err(|error| {
            ProcessFailure::NotStarted(
                anyhow::Error::new(error)
                    .context(format!("Could not start command {program:?} in {cwd:?}")),
            )
        })?;
    let _recorded = EffectGroup::led_by(child.id());
    let result = async {
        let mut group = ProcessGroup(
            child
                .id()
                .context("Command has no process identity")?
                .try_into()?,
        );
        let stdout = child
            .stdout
            .take()
            .context("Command output pipe is unavailable")?;
        let stderr = child
            .stderr
            .take()
            .context("Command error pipe is unavailable")?;
        let mut output = tokio::spawn(captured(stdout, output_limit));
        let mut errors = tokio::spawn(captured(stderr, output_limit));
        if let Some(input) = stdin {
            let mut pipe = child
                .stdin
                .take()
                .context("Command input pipe is unavailable")?;
            let input = input.to_vec();
            // Written beside the output readers, so a child that prints before
            // it reads cannot stall. Dropping the pipe ends its input.
            tokio::spawn(async move {
                let _ = pipe.write_all(&input).await;
            });
        }
        let finished = tokio::select! {
            result = timeout(deadline, exited_unreaped(group.0)) => Some(result),
            _ = cancelled => None,
        };
        group.terminate();
        let status = timeout(Duration::from_secs(3), child.wait())
            .await
            .context("Command exit could not be confirmed")??;
        let capture = timeout(Duration::from_secs(3), async {
            Ok::<_, anyhow::Error>(((&mut output).await??, (&mut errors).await??))
        })
        .await;
        let ((stdout, out_cut), (stderr, err_cut)) = match capture {
            Ok(result) => result?,
            Err(_) => {
                output.abort();
                errors.abort();
                anyhow::bail!("Command output did not close after exit");
            }
        };
        let mut stderr = String::from_utf8_lossy(&stderr).into_owned();
        let (exit_code, ending) = match finished {
            Some(Ok(result)) => {
                result?;
                (status.code().unwrap_or(128), ProcessEnding::Exited)
            }
            Some(Err(_)) => {
                stderr.push_str("\nCommand timed out and its process group was stopped.");
                (124, ProcessEnding::TimedOut)
            }
            None => {
                stderr.push_str("\nCommand cancelled and its process group was stopped.");
                (143, ProcessEnding::Cancelled)
            }
        };
        Ok((
            ProcessOutput {
                exit_code,
                stdout: String::from_utf8_lossy(&stdout).into_owned(),
                stderr,
                truncated: out_cut || err_cut,
            },
            ending,
        ))
    }
    .await;
    result.map_err(ProcessFailure::OutcomeUncertain)
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod tests {
    use std::time::Duration;

    use serde::Deserialize;
    use tokio::{net::TcpStream, sync::oneshot, time::timeout};

    use crate::{
        TEST_HANG_LIMIT,
        host::{Executor, ProcessOutput, ProcessRequest, run_process, run_process_until},
        protocol::{HostCommand, HostDelivery, HostResult, WorkerPresence, WorkerRef, WorkerState},
        rex::{RexClient, fake_rex},
    };

    const FIXTURE_INSTANCE: &str = "66666666-6666-4666-8666-666666666666";
    const RESTARTED_INSTANCE: &str = "88888888-8888-4888-8888-888888888888";
    const CREATED_BLOCK: &str = "block:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const ADDED_BLOCK: &str = "block:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    fn stamped(binding: WorkerRef, stamp: Option<&str>) -> WorkerRef {
        WorkerRef {
            rex_instance_id: stamp.map(str::to_owned),
            ..binding
        }
    }

    #[test]
    fn a_worker_binding_without_a_rex_instance_still_parses_and_a_stamp_round_trips() {
        let unstamped = serde_json::json!({
            "state": "bound",
            "allocation_id": "allocation-root",
            "host": serde_json::to_value(fixture_host()).unwrap(),
            "binding": serde_json::to_value(fixture_origin()).unwrap(),
        });
        assert!(unstamped["binding"].get("rex_instance_id").is_none());
        let record: WorkerState = serde_json::from_value(unstamped.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(&record).unwrap(),
            unstamped,
            "An unstamped record is the frame it was before stamps"
        );
        let mut stamped_record = unstamped;
        stamped_record["binding"]["rex_instance_id"] = FIXTURE_INSTANCE.into();
        let record: WorkerState = serde_json::from_value(stamped_record.clone()).unwrap();
        assert_eq!(serde_json::to_value(&record).unwrap(), stamped_record);
    }

    #[tokio::test]
    async fn a_pane_process_is_the_worker_only_under_the_rex_instance_that_started_it() {
        const TEST: &str =
            "host::tests::a_pane_process_is_the_worker_only_under_the_rex_instance_that_started_it";
        let Some(case) = fake_rex::case() else {
            let running = ("AGENT_TEST_FAKE_REX_RUNNING", fake_rex::ORIGIN_BLOCK);
            for (case, envs) in [
                ("restored", &[running][..]),
                ("unstamped", &[running][..]),
                ("live", &[running][..]),
                ("exited", &[][..]),
            ] {
                fake_rex::run(TEST, case, envs);
            }
            return;
        };
        let stamp = match case.as_str() {
            "restored" => Some(RESTARTED_INSTANCE),
            "unstamped" => None,
            _ => Some(FIXTURE_INSTANCE),
        };
        let binding = stamped(fixture_origin(), stamp);
        let directory = tempfile::tempdir().unwrap();
        let executor = personal_executor(directory.path());
        let presence = executor
            .execute(HostCommand::InspectWorker {
                binding: binding.clone(),
            })
            .await;
        let resumed = executor
            .execute(HostCommand::ResumeWorker {
                host: fixture_host(),
                binding,
                task_id: fixture_task(),
                allocation_id: "allocation-root".into(),
            })
            .await;
        let methods = fake_rex::methods();
        let count = |method: &str| methods.iter().filter(|called| *called == method).count();
        let live = case == "live";
        assert!(
            matches!(presence, HostResult::WorkerPresence { presence: WorkerPresence::Present { running } } if running == live),
            "{presence:?}"
        );
        if live {
            assert!(matches!(resumed, HostResult::Written), "{resumed:?}");
            assert_eq!(count("session.new_window"), 0);
        } else {
            let HostResult::Spawned { binding } = resumed else {
                panic!("Expected a replacement pane, got {resumed:?}");
            };
            assert_eq!(
                (binding.session_id.as_str(), binding.block_id.as_str()),
                (fake_rex::ORIGIN_SESSION, ADDED_BLOCK)
            );
            assert_eq!(binding.rex_instance_id.as_deref(), Some(FIXTURE_INSTANCE));
            assert_eq!(count("session.new_window"), 1);
        }
        assert_eq!(
            count("block.close"),
            usize::from(case == "exited"),
            "Only a pane Rex reports exited is closed"
        );
        if case == "exited" {
            let at = |method: &str| methods.iter().position(|called| called == method);
            assert!(
                matches!((at("session.detach_block"), at("block.close")), (Some(detach), Some(close)) if detach < close),
                "The exited pane leaves view before it is closed: {methods:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_restart_while_the_old_pane_is_out_of_view_puts_it_back_for_the_user() {
        const TEST: &str =
            "host::tests::a_restart_while_the_old_pane_is_out_of_view_puts_it_back_for_the_user";
        if fake_rex::case().is_none() {
            fake_rex::run(
                TEST,
                "restart-after-detach",
                &[("AGENT_TEST_FAKE_REX_RESTART_AFTER", "session.detach_block")],
            );
            return;
        }
        let resumed = execute(HostCommand::ResumeWorker {
            host: fixture_host(),
            binding: stamped(fixture_origin(), Some(FIXTURE_INSTANCE)),
            task_id: fixture_task(),
            allocation_id: "allocation-root".into(),
        })
        .await;
        assert!(
            matches!(&resumed, HostResult::Spawned { binding } if binding.block_id == ADDED_BLOCK),
            "{resumed:?}"
        );
        let calls = fake_rex::calls();
        let payloads = |method: &str| -> Vec<serde_json::Value> {
            calls
                .iter()
                .filter(|call| call.method() == method)
                .map(fake_rex::Call::payload)
                .collect()
        };
        let windows = payloads("session.new_window");
        let [_, placeholder] = windows.as_slice() else {
            panic!("Expected a replacement and then a placeholder window: {windows:?}");
        };
        assert_eq!(
            placeholder["window_label"], "Chat",
            "The pane goes back in a window named as it was"
        );
        let block = &placeholder["layout"]["block"];
        assert_eq!(block["label"], "beep-boop:placeholder");
        assert_eq!(block["options"]["command"][0], "sleep");
        assert_eq!(block["options"]["login"], false);
        assert_eq!(
            block["options"]["exit"],
            serde_json::json!({ "on_completion": true, "quick_exit_threshold_ms": 0 }),
            "The placeholder closes itself when its sleep ends"
        );
        assert_eq!(
            payloads("session.move_block"),
            [serde_json::json!({
                "session_id": fake_rex::ORIGIN_SESSION,
                "block_id": fake_rex::ORIGIN_BLOCK,
                "anchor_block_id": fake_rex::PLACEHOLDER_BLOCK,
            })],
            "The restored shell goes back beside the placeholder"
        );
        assert_eq!(
            payloads("block.close"),
            Vec::<serde_json::Value>::new(),
            "Nothing is closed, because after a restart a close could reach a shell in view"
        );
    }

    #[tokio::test]
    async fn every_worker_pane_asks_rex_to_close_it_when_its_program_exits() {
        const TEST: &str =
            "host::tests::every_worker_pane_asks_rex_to_close_it_when_its_program_exits";
        if fake_rex::case().is_none() {
            fake_rex::run(TEST, "every-create-path", &[]);
            return;
        }
        let workspace = |workspace| HostCommand::SpawnWorkspaceWorker {
            host: fixture_host(),
            workspace,
            task_id: fixture_task(),
            allocation_id: "allocation-root".into(),
            title: "Synthetic task".into(),
        };
        let resume = |binding| HostCommand::ResumeWorker {
            host: fixture_host(),
            binding,
            task_id: fixture_task(),
            allocation_id: "allocation-root".into(),
        };
        let mut missing = fixture_origin();
        missing.block_id = "block:ffffffff-ffff-4fff-8fff-ffffffffffff".into();
        let started = stamped(fixture_origin(), Some(FIXTURE_INSTANCE));
        let directory = tempfile::tempdir().unwrap();
        let executor = personal_executor(directory.path());
        for command in [
            spawn_root(None),
            spawn_root(Some(fixture_origin())),
            workspace(None),
            workspace(Some(started.clone())),
            spawn_child(fixture_origin()),
            resume(missing),
            resume(started),
        ] {
            let result = executor.execute(command).await;
            assert!(matches!(result, HostResult::Spawned { .. }), "{result:?}");
        }
        let policies: Vec<_> = fake_rex::calls()
            .iter()
            .filter_map(|call| match call.method() {
                "session.create" => Some(call.payload()["initial_windows"][0]["layout"].clone()),
                "session.new_window" => Some(call.payload()["layout"].clone()),
                _ => None,
            })
            .map(|layout| layout["block"]["options"]["exit"].clone())
            .collect();
        assert_eq!(
            policies,
            vec![serde_json::json!({ "on_completion": true, "quick_exit_threshold_ms": 0 }); 7],
            "Root, origin window, workspace session, workspace window, subagent, missing pane and resumed pane"
        );
    }

    #[tokio::test]
    async fn a_pane_that_closed_with_its_program_still_places_its_session() {
        const TEST: &str =
            "host::tests::a_pane_that_closed_with_its_program_still_places_its_session";
        let Some(case) = fake_rex::case() else {
            for (case, gone) in [
                ("root", CREATED_BLOCK),
                ("subagent", fake_rex::ORIGIN_BLOCK),
                ("workspace-after-restart", fake_rex::ORIGIN_BLOCK),
                ("detached-parent", ""),
            ] {
                fake_rex::run(TEST, case, &[("AGENT_TEST_FAKE_REX_GONE", gone)]);
            }
            return;
        };
        let command = match case.as_str() {
            "root" => spawn_root(None),
            "workspace-after-restart" => HostCommand::SpawnWorkspaceWorker {
                host: fixture_host(),
                workspace: Some(stamped(fixture_origin(), Some(RESTARTED_INSTANCE))),
                task_id: fixture_task(),
                allocation_id: "allocation-root".into(),
                title: "Synthetic task".into(),
            },
            _ => spawn_child(fixture_origin()),
        };
        if case == "detached-parent" {
            let root = std::env::var_os("AGENT_TEST_FAKE_REX").unwrap();
            std::fs::write(std::path::Path::new(&root).join("detached"), "").unwrap();
        }
        let directory = tempfile::tempdir().unwrap();
        let executor = personal_executor(directory.path());
        let result = executor.execute(command).await;
        if case == "detached-parent" {
            assert!(
                matches!(result, HostResult::NotStarted { .. }),
                "A pane Rex still has, out of view, proves nothing: {result:?}"
            );
            return;
        }
        let HostResult::Spawned { binding } = result else {
            panic!("{case}: expected a confirmed pane, got {result:?}");
        };
        if case != "root" {
            assert_eq!(
                (binding.session_id.as_str(), binding.block_id.as_str()),
                (fake_rex::ORIGIN_SESSION, ADDED_BLOCK),
                "{case}: the new pane opens in the session of the pane that closed"
            );
            return;
        }
        assert_eq!(
            (binding.session_id.as_str(), binding.block_id.as_str()),
            (fake_rex::CREATED_SESSION, CREATED_BLOCK),
            "A worker that exited before its create was confirmed still binds its task"
        );
        let presence = executor
            .execute(HostCommand::InspectWorker {
                binding: binding.clone(),
            })
            .await;
        assert!(
            matches!(
                presence,
                HostResult::WorkerPresence {
                    presence: WorkerPresence::MissingTerminal
                }
            ),
            "{presence:?}"
        );
        let resumed = executor
            .execute(HostCommand::ResumeWorker {
                host: fixture_host(),
                binding,
                task_id: fixture_task(),
                allocation_id: "allocation-root".into(),
            })
            .await;
        assert!(
            matches!(&resumed, HostResult::Spawned { binding } if binding.session_id == fake_rex::CREATED_SESSION && binding.block_id == ADDED_BLOCK),
            "The next presentation opens a new pane in the same session: {resumed:?}"
        );
    }

    #[tokio::test]
    async fn a_feedback_origin_rex_does_not_show_opens_no_window() {
        const TEST: &str = "host::tests::a_feedback_origin_rex_does_not_show_opens_no_window";
        let Some(case) = fake_rex::case() else {
            for (case, gone) in [("closed", fake_rex::ORIGIN_BLOCK), ("unknown", "")] {
                fake_rex::run(TEST, case, &[("AGENT_TEST_FAKE_REX_GONE", gone)]);
            }
            return;
        };
        let mut origin = fixture_origin();
        if case == "unknown" {
            origin.block_id = "block:ffffffff-ffff-4fff-8fff-ffffffffffff".into();
        }
        let result = execute(spawn_root(Some(origin))).await;
        assert!(
            matches!(result, HostResult::NotStarted { .. }),
            "{case}: {result:?}"
        );
        let methods = fake_rex::methods();
        assert!(
            !methods
                .iter()
                .any(|method| method == "session.create" || method == "session.new_window"),
            "{case}: {methods:?}"
        );
    }

    #[tokio::test]
    async fn a_restart_after_the_process_read_never_proves_the_worker() {
        const TEST: &str = "host::tests::a_restart_after_the_process_read_never_proves_the_worker";
        if fake_rex::case().is_none() {
            fake_rex::run(
                TEST,
                "restart-after-process-read",
                &[
                    ("AGENT_TEST_FAKE_REX_RUNNING", fake_rex::ORIGIN_BLOCK),
                    (
                        "AGENT_TEST_FAKE_REX_RESTART_AFTER",
                        "com.superlogical.terminal.process",
                    ),
                ],
            );
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let presence = personal_executor(directory.path())
            .execute(HostCommand::InspectWorker {
                binding: stamped(fixture_origin(), Some(FIXTURE_INSTANCE)),
            })
            .await;
        assert!(
            matches!(
                presence,
                HostResult::WorkerPresence {
                    presence: WorkerPresence::Present { running: false }
                }
            ),
            "The shell Rex restored after the first whoami is not the worker: {presence:?}"
        );
    }

    #[tokio::test]
    async fn a_resume_that_fails_before_its_create_keeps_the_binding_as_not_started() {
        const TEST: &str =
            "host::tests::a_resume_that_fails_before_its_create_keeps_the_binding_as_not_started";
        let Some(case) = fake_rex::case() else {
            for (case, envs) in [
                ("down", &[("AGENT_TEST_FAKE_REX_DOWN_AT", "whoami")][..]),
                (
                    "missing-session",
                    &[("AGENT_TEST_FAKE_REX_MISSING", fake_rex::ORIGIN_SESSION)][..],
                ),
                (
                    "unreadable-pane",
                    &[(
                        "AGENT_TEST_FAKE_REX_FAIL_AT",
                        "com.superlogical.terminal.process",
                    )][..],
                ),
                ("foreign-host", &[][..]),
            ] {
                fake_rex::run(TEST, case, envs);
            }
            return;
        };
        let mut binding = fixture_origin();
        if case == "foreign-host" {
            binding.host_id = "55555555-5555-4555-8555-555555555555".into();
        }
        let directory = tempfile::tempdir().unwrap();
        let result = personal_executor(directory.path())
            .execute(HostCommand::ResumeWorker {
                host: fixture_host(),
                binding,
                task_id: fixture_task(),
                allocation_id: "allocation-root".into(),
            })
            .await;
        assert!(
            matches!(
                &result,
                HostResult::Failed {
                    delivery: Some(HostDelivery::NotStarted),
                    ..
                }
            ),
            "{result:?}"
        );
        assert!(
            !fake_rex::methods()
                .iter()
                .any(|method| method == "session.new_window"),
            "A failed resume must not create a pane"
        );
    }

    #[tokio::test]
    async fn every_created_pane_carries_the_rex_instance_read_before_its_create() {
        const TEST: &str =
            "host::tests::every_created_pane_carries_the_rex_instance_read_before_its_create";
        let Some(path) = fake_rex::case() else {
            for path in CREATE_PATHS {
                fake_rex::run(TEST, path, &[]);
            }
            return;
        };
        let result = execute(create_command(&path)).await;
        let (session, block) = if path == "root" {
            (fake_rex::CREATED_SESSION, CREATED_BLOCK)
        } else {
            (fake_rex::ORIGIN_SESSION, ADDED_BLOCK)
        };
        let HostResult::Spawned { binding } = result else {
            panic!("Expected a confirmed pane, got {result:?}");
        };
        assert_eq!(
            (binding.session_id.as_str(), binding.block_id.as_str()),
            (session, block)
        );
        assert_eq!(binding.rex_instance_id.as_deref(), Some(FIXTURE_INSTANCE));
    }

    /// Every way the host creates a worker's pane. The last two are a resume's replacement.
    const CREATE_PATHS: [&str; 5] = [
        "root",
        "origin-window",
        "subagent",
        "missing-terminal",
        "exited-pane",
    ];

    fn create_command(path: &str) -> HostCommand {
        let resume = |binding| HostCommand::ResumeWorker {
            host: fixture_host(),
            binding,
            task_id: fixture_task(),
            allocation_id: "allocation-root".into(),
        };
        match path {
            "root" => spawn_root(None),
            "origin-window" => spawn_root(Some(fixture_origin())),
            "subagent" => spawn_child(fixture_origin()),
            "missing-terminal" => {
                let mut missing = fixture_origin();
                missing.block_id = "block:ffffffff-ffff-4fff-8fff-ffffffffffff".into();
                resume(missing)
            }
            _ => resume(fixture_origin()),
        }
    }

    #[tokio::test]
    async fn a_rex_restart_around_a_create_leaves_its_creation_uncertain() {
        const TEST: &str =
            "host::tests::a_rex_restart_around_a_create_leaves_its_creation_uncertain";
        let Some(case) = fake_rex::case() else {
            for path in CREATE_PATHS {
                let create = if path == "root" {
                    "session.create"
                } else {
                    "session.new_window"
                };
                for (moment, method) in [("before", "whoami"), ("after", create)] {
                    fake_rex::run(
                        TEST,
                        &format!("{path}-{moment}"),
                        &[("AGENT_TEST_FAKE_REX_RESTART_AFTER", method)],
                    );
                }
            }
            return;
        };
        let (path, _) = case.rsplit_once('-').unwrap();
        let (session, create) = if path == "root" {
            (fake_rex::CREATED_SESSION, "session.create")
        } else {
            (fake_rex::ORIGIN_SESSION, "session.new_window")
        };
        let result = execute(create_command(path)).await;
        assert!(
            matches!(&result, HostResult::CreationUncertain { session_id: Some(id) } if id == session),
            "{case}: the worker reads its own Rex instance, so a receipt must not name another: {result:?}"
        );
        let methods = fake_rex::methods();
        assert_eq!(
            methods.iter().filter(|method| *method == create).count(),
            1,
            "{case}: {methods:?}"
        );
        assert!(
            !methods.iter().any(|method| method == "block.close"),
            "{case}: a pane that Rex restarted around may hold a restored shell: {methods:?}"
        );
    }

    #[test]
    fn execution_bindings_validate_each_native_identity_once_before_execution() {
        use crate::{host::ExecutionBinding, protocol::WorkerRef};
        let valid = WorkerRef {
            host_id: "11111111-1111-4111-8111-111111111111".into(),
            session_id: "session:22222222-2222-4222-8222-222222222222".into(),
            window_id: "window:33333333-3333-4333-8333-333333333333".into(),
            block_id: "block:44444444-4444-4444-8444-444444444444".into(),
            rex_instance_id: None,
        };
        let binding = ExecutionBinding::try_from(&valid).unwrap();
        assert_eq!(binding.host_id.as_str(), valid.host_id);
        assert_eq!(binding.native.session_id.as_str(), valid.session_id);
        assert_eq!(binding.native.window_id.as_str(), valid.window_id);
        assert_eq!(binding.native.block_id.as_str(), valid.block_id);
        let mut wrong_kind = valid.clone();
        wrong_kind.session_id = valid.block_id.clone();
        assert!(matches!(
            ExecutionBinding::try_from(&wrong_kind),
            Err(crate::rex::RexError::InvalidId)
        ));
        let malformed = stamped(valid.clone(), Some("not-a-rex-instance"));
        assert!(matches!(
            ExecutionBinding::try_from(&malformed),
            Err(crate::rex::RexError::InvalidId)
        ));
        let started = stamped(valid.clone(), Some(FIXTURE_INSTANCE));
        assert_eq!(
            ExecutionBinding::try_from(&started)
                .unwrap()
                .worker_ref()
                .rex_instance_id,
            started.rex_instance_id
        );
        let mut nil_host = valid;
        nil_host.host_id = "00000000-0000-0000-0000-000000000000".into();
        assert!(matches!(
            ExecutionBinding::try_from(&nil_host),
            Err(crate::rex::RexError::InvalidId)
        ));
    }

    fn personal_executor(state: &std::path::Path) -> Executor {
        Executor::new(state, RexClient::for_process(None).unwrap())
    }

    async fn execute(command: HostCommand) -> HostResult {
        let directory = tempfile::tempdir().unwrap();
        personal_executor(directory.path()).execute(command).await
    }

    fn fixture_host() -> crate::protocol::WorkerHost {
        crate::protocol::WorkerHost {
            host_id: Some(fake_rex::HOST.into()),
            name: "fixture".into(),
            rex_server: None,
            coordinator: None,
            cwd: "/tmp".into(),
            agent_program: "/example/agent".into(),
            launch: None,
        }
    }

    fn fixture_origin() -> crate::protocol::WorkerRef {
        crate::protocol::WorkerRef {
            host_id: fake_rex::HOST.into(),
            session_id: fake_rex::ORIGIN_SESSION.into(),
            window_id: fake_rex::ORIGIN_WINDOW.into(),
            block_id: fake_rex::ORIGIN_BLOCK.into(),
            rex_instance_id: None,
        }
    }

    #[tokio::test]
    async fn spawns_are_not_started_only_when_rex_never_received_the_create() {
        const TEST: &str =
            "host::tests::spawns_are_not_started_only_when_rex_never_received_the_create";
        let Some(case) = fake_rex::case() else {
            for (case, variable, method) in [
                ("root-down-before", "AGENT_TEST_FAKE_REX_DOWN_AT", "whoami"),
                (
                    "root-down-at-create",
                    "AGENT_TEST_FAKE_REX_DOWN_AT",
                    "session.create",
                ),
                (
                    "root-lost-create",
                    "AGENT_TEST_FAKE_REX_FAIL_AT",
                    "session.create",
                ),
                ("root-created", "AGENT_TEST_FAKE_REX_DOWN_AT", ""),
                ("child-down-before", "AGENT_TEST_FAKE_REX_DOWN_AT", "whoami"),
                (
                    "child-down-at-create",
                    "AGENT_TEST_FAKE_REX_DOWN_AT",
                    "session.new_window",
                ),
                (
                    "child-lost-create",
                    "AGENT_TEST_FAKE_REX_FAIL_AT",
                    "session.new_window",
                ),
                ("child-created", "AGENT_TEST_FAKE_REX_DOWN_AT", ""),
            ] {
                fake_rex::run(TEST, case, &[(variable, method)]);
            }
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let executor = personal_executor(directory.path());
        let task_id: crate::protocol::TaskId =
            "77777777-7777-4777-8777-777777777777".parse().unwrap();
        let (command, create) = if case.starts_with("root") {
            (
                HostCommand::SpawnWorker {
                    host: fixture_host(),
                    parent: None,
                    task_id,
                    allocation_id: "allocation-root".into(),
                    title: "Synthetic task".into(),
                },
                "session.create",
            )
        } else {
            (
                HostCommand::SpawnSubagent {
                    host: fixture_host(),
                    parent: fixture_origin(),
                    task_id,
                    agent_id: "review".into(),
                    allocation_id: "allocation-child".into(),
                    title: "Review".into(),
                },
                "session.new_window",
            )
        };
        let result = executor.execute(command).await;
        let creates = fake_rex::methods()
            .iter()
            .filter(|method| *method == create)
            .count();
        match case.rsplit_once('-').unwrap().1 {
            "before" => {
                assert!(
                    matches!(&result, HostResult::NotStarted { message } if message == "No Rex server is running at /run/user/1000/rex/server.sock")
                );
                assert_eq!(creates, 0, "No create may follow a failed identity check");
            }
            "create" if case.contains("down") => {
                assert!(matches!(result, HostResult::NotStarted { .. }));
                assert_eq!(creates, 1);
            }
            "create" => assert!(matches!(result, HostResult::CreationUncertain { .. })),
            _ => {
                let HostResult::Spawned { binding } = result else {
                    panic!("Expected a confirmed worker, got {result:?}");
                };
                let session = if case.starts_with("root") {
                    fake_rex::CREATED_SESSION
                } else {
                    fake_rex::ORIGIN_SESSION
                };
                assert_eq!(binding.session_id, session);
                assert_eq!(creates, 1);
            }
        }
    }

    const PRIVATE_ENDPOINT: &str = "unix:///run/user/1000/rex-agent/server.sock";

    fn executor_on(state: &std::path::Path, case: &str) -> Executor {
        let server = if case.starts_with("private") {
            Some(PRIVATE_ENDPOINT)
        } else if case.starts_with("dead") {
            Some(fake_rex::DEAD_ENDPOINT)
        } else {
            None
        };
        Executor::new(state, RexClient::for_process(server).unwrap())
    }

    fn fixture_task() -> crate::protocol::TaskId {
        "77777777-7777-4777-8777-777777777777".parse().unwrap()
    }

    fn spawn_root(parent: Option<crate::protocol::WorkerRef>) -> HostCommand {
        HostCommand::SpawnWorker {
            host: fixture_host(),
            parent,
            task_id: fixture_task(),
            allocation_id: "allocation-root".into(),
            title: "Synthetic task".into(),
        }
    }

    fn spawn_child(parent: crate::protocol::WorkerRef) -> HostCommand {
        HostCommand::SpawnSubagent {
            host: fixture_host(),
            parent,
            task_id: fixture_task(),
            agent_id: "review".into(),
            allocation_id: "allocation-child".into(),
            title: "Review".into(),
        }
    }

    #[tokio::test]
    async fn a_private_executor_sends_every_worker_effect_to_its_server_and_ignores_rex_server() {
        const TEST: &str = "host::tests::a_private_executor_sends_every_worker_effect_to_its_server_and_ignores_rex_server";
        const PERSONAL: &str = "unix:///run/user/1000/rex/server.sock";
        let Some(case) = fake_rex::case() else {
            for case in ["private", "personal"] {
                fake_rex::run(TEST, case, &[("REX_SERVER", PERSONAL)]);
            }
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let executor = executor_on(directory.path(), &case);
        let HostResult::Spawned { binding: root } = executor.execute(spawn_root(None)).await else {
            panic!("The root worker must start");
        };
        let child = executor.execute(spawn_child(root.clone())).await;
        assert!(matches!(child, HostResult::Spawned { .. }), "{child:?}");
        let presence = executor
            .execute(HostCommand::InspectWorker {
                binding: root.clone(),
            })
            .await;
        assert!(
            matches!(presence, HostResult::WorkerPresence { .. }),
            "{presence:?}"
        );
        let resumed = executor
            .execute(HostCommand::ResumeWorker {
                host: fixture_host(),
                binding: root,
                task_id: fixture_task(),
                allocation_id: "allocation-root".into(),
            })
            .await;
        assert!(matches!(resumed, HostResult::Spawned { .. }), "{resumed:?}");

        let calls = fake_rex::calls();
        let methods: std::collections::BTreeSet<_> =
            calls.iter().map(|call| call.method()).collect();
        for method in [
            "whoami",
            "session.create",
            "session.new_window",
            "session.view",
            "session.list",
            "session.move",
            "com.superlogical.terminal.process",
        ] {
            assert!(methods.contains(method), "{method} was never exercised");
        }
        for call in &calls {
            if case == "private" {
                assert_eq!(call.server(), Some(PRIVATE_ENDPOINT), "{}", call.method());
                assert_eq!(
                    call.rex_server,
                    None,
                    "{} inherited REX_SERVER",
                    call.method()
                );
            } else {
                assert_eq!(call.server(), None, "{}", call.method());
                assert_eq!(
                    call.rex_server.as_deref(),
                    Some(PERSONAL),
                    "{}",
                    call.method()
                );
            }
        }
    }

    #[tokio::test]
    async fn a_private_root_opens_its_own_session_instead_of_the_personal_origin() {
        const TEST: &str =
            "host::tests::a_private_root_opens_its_own_session_instead_of_the_personal_origin";
        let Some(case) = fake_rex::case() else {
            for (case, envs) in [
                ("private-origin", &[][..]),
                ("personal-origin", &[][..]),
                ("private-foreign-origin", &[][..]),
                (
                    "private-child-of-missing-parent",
                    &[("AGENT_TEST_FAKE_REX_MISSING", fake_rex::ORIGIN_SESSION)][..],
                ),
            ] {
                fake_rex::run(TEST, case, envs);
            }
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let executor = executor_on(directory.path(), &case);
        let result = match case.as_str() {
            "private-foreign-origin" => {
                let mut origin = fixture_origin();
                origin.host_id = "55555555-5555-4555-8555-555555555555".into();
                executor.execute(spawn_root(Some(origin))).await
            }
            "private-child-of-missing-parent" => {
                executor.execute(spawn_child(fixture_origin())).await
            }
            _ => executor.execute(spawn_root(Some(fixture_origin()))).await,
        };
        let calls = fake_rex::calls();
        let creates = |method: &str| calls.iter().filter(|call| call.method() == method).count();
        let viewed_origin = calls.iter().any(|call| {
            call.method() == "session.view"
                && call.payload()["session_id"] == fake_rex::ORIGIN_SESSION
        });
        match case.as_str() {
            "private-origin" => {
                let HostResult::Spawned { binding } = result else {
                    panic!("Expected a confirmed root, got {result:?}");
                };
                assert_eq!(binding.session_id, fake_rex::CREATED_SESSION);
                assert_eq!(
                    (creates("session.create"), creates("session.new_window")),
                    (1, 0)
                );
                assert!(
                    !viewed_origin,
                    "A private root must not look up the personal origin"
                );
            }
            "personal-origin" => {
                let HostResult::Spawned { binding } = result else {
                    panic!("Expected a confirmed root, got {result:?}");
                };
                assert_eq!(binding.session_id, fake_rex::ORIGIN_SESSION);
                assert_eq!(
                    (creates("session.create"), creates("session.new_window")),
                    (0, 1)
                );
                assert!(viewed_origin);
            }
            "private-foreign-origin" => {
                assert!(
                    matches!(&result, HostResult::NotStarted { message } if message == "The feedback terminal must use its originating host"),
                    "{result:?}"
                );
                assert_eq!(
                    (creates("session.create"), creates("session.new_window")),
                    (0, 0)
                );
            }
            _ => {
                assert!(
                    matches!(result, HostResult::NotStarted { .. }),
                    "{result:?}"
                );
                assert_eq!(
                    (creates("session.create"), creates("session.new_window")),
                    (0, 0)
                );
            }
        }
    }

    #[tokio::test]
    async fn a_dead_private_server_leaves_spawns_not_started_and_names_its_socket() {
        const TEST: &str =
            "host::tests::a_dead_private_server_leaves_spawns_not_started_and_names_its_socket";
        let Some(case) = fake_rex::case() else {
            for (case, method) in [
                ("dead-before-root", "whoami"),
                ("dead-at-root-create", "session.create"),
                ("dead-before-child", "whoami"),
                ("dead-at-child-create", "session.new_window"),
            ] {
                fake_rex::run(TEST, case, &[("AGENT_TEST_FAKE_REX_DOWN_AT", method)]);
            }
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let executor = executor_on(directory.path(), &case);
        let (result, create) = if case.ends_with("root") || case.ends_with("root-create") {
            (executor.execute(spawn_root(None)).await, "session.create")
        } else {
            (
                executor.execute(spawn_child(fixture_origin())).await,
                "session.new_window",
            )
        };
        assert!(
            matches!(&result, HostResult::NotStarted { message } if message == "No Rex server is running at /run/user/1000/rex-probe-dead/missing.sock"),
            "{result:?}"
        );
        let creates = fake_rex::methods()
            .iter()
            .filter(|method| *method == create)
            .count();
        assert_eq!(creates, usize::from(case.starts_with("dead-at")));
    }

    #[tokio::test]
    async fn interrupt_releases_embedding_waiting_behind_the_owned_provider() {
        let directory = tempfile::tempdir().unwrap();
        let executor = std::sync::Arc::new(personal_executor(directory.path()));
        let held = executor.embeddings.lock().await;
        let (cancel, cancelled) = tokio::sync::watch::channel(false);
        let running = std::sync::Arc::clone(&executor);
        let operation = tokio::spawn(async move {
            running
                .execute_cancelled(
                    HostCommand::Embed {
                        texts: vec!["Retained context".into()],
                        purpose: crate::embeddings::EmbeddingPurpose::Query,
                    },
                    cancelled,
                )
                .await
        });
        cancel.send(true).unwrap();
        let result = timeout(TEST_HANG_LIMIT, operation)
            .await
            .expect("Cancellation must not wait for the held embedding provider")
            .unwrap();
        assert!(
            matches!(result, HostResult::Failed { message, .. } if message == "History embedding was interrupted")
        );
        assert!(
            held.is_none(),
            "Cancellation must not initialize another embedding provider"
        );
    }

    #[tokio::test]
    async fn source_capture_preserves_literal_arguments_and_nonzero_status() {
        let literal = "$(literal);*.chat";
        let result = run_process(ProcessRequest::new(
            "node",
            &[
                "--eval".into(),
                "process.stdout.write(process.argv[1]); process.stderr.write('diagnostic'); process.exitCode=7".into(),
                literal.into(),
            ],
            std::path::Path::new("/"),
            TEST_HANG_LIMIT,
            1024).unwrap(),
        )
        .await
        .unwrap();
        let ProcessOutput {
            exit_code,
            stdout,
            stderr,
            truncated,
        } = result;
        assert_eq!(exit_code, 7);
        assert_eq!(stdout, literal);
        assert_eq!(stderr, "diagnostic");
        assert!(!truncated);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 16)]
    async fn captured_output_closes_when_its_command_exits_while_other_commands_start() {
        async fn capture(program: &str, args: &[&str]) -> Result<i32, String> {
            let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
            run_process(
                ProcessRequest::new(
                    program,
                    &args,
                    std::path::Path::new("/"),
                    Duration::from_secs(30),
                    1024,
                )
                .unwrap(),
            )
            .await
            .map(|output| output.exit_code)
            .map_err(|failure| format!("{program}: {failure:?}"))
        }
        let window = Duration::from_secs(2);
        let started = std::time::Instant::now();
        let mut commands = Vec::new();
        for _ in 0..16 {
            commands.push(tokio::spawn(async move {
                while started.elapsed() < window {
                    capture("true", &[]).await?;
                }
                Ok(0)
            }));
        }
        while started.elapsed() < window {
            commands.push(tokio::spawn(capture("sleep", &["4"])));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut failures = Vec::new();
        for command in commands {
            if let Err(failure) = command.await.unwrap() {
                failures.push(failure);
            }
        }
        assert!(
            failures.is_empty(),
            "{} captures failed: {failures:?}",
            failures.len()
        );
    }

    #[tokio::test]
    async fn cancelled_source_capture_kills_descendants_reaps_the_child_and_drains_output() {
        #[derive(Deserialize)]
        struct Fixture {
            pid: i32,
            port: u16,
        }
        let directory = tempfile::tempdir().unwrap();
        let marker = directory.path().join("child.json");
        let script = r#"
const {spawn} = require('node:child_process');
const {writeFileSync} = require('node:fs');
const descendant = spawn(process.execPath, ['--eval', `
  const server = require('node:net').createServer();
  server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
`], {stdio:['ignore','pipe','ignore']});
descendant.stdout.once('data', (data) => {
  process.stdout.write('ready', () => {
    writeFileSync(process.argv[1], JSON.stringify({pid:process.pid,port:Number(data.toString())}));
  });
});
setInterval(() => {}, 1000);
"#;
        let (stop, cancelled) = oneshot::channel();
        let cwd = directory.path().to_owned();
        let args = vec![
            "--eval".into(),
            script.into(),
            marker.to_string_lossy().into_owned(),
        ];
        let running = tokio::spawn(async move {
            run_process_until(
                ProcessRequest::new(
                    "node",
                    &args,
                    &cwd,
                    Duration::from_secs(900),
                    2 * 1024 * 1024,
                )
                .unwrap(),
                async move {
                    let _ = cancelled.await;
                },
            )
            .await
        });
        let fixture: Fixture = timeout(TEST_HANG_LIMIT, async {
            loop {
                if let Ok(contents) = tokio::fs::read(&marker).await
                    && let Ok(fixture) = serde_json::from_slice(&contents)
                {
                    break fixture;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Native descendant must be listening before cancellation");
        assert!(
            TcpStream::connect(("127.0.0.1", fixture.port))
                .await
                .is_ok()
        );
        stop.send(()).unwrap();
        let result = timeout(TEST_HANG_LIMIT, running)
            .await
            .expect("Cancellation must complete cleanup")
            .unwrap()
            .unwrap();
        let ProcessOutput {
            exit_code,
            stdout,
            stderr,
            truncated,
        } = result;
        assert_eq!(exit_code, 143);
        assert_eq!(stdout, "ready");
        assert!(stderr.contains("cancelled"));
        assert!(!truncated);
        assert_eq!(
            unsafe { libc::kill(fixture.pid, 0) },
            -1,
            "The direct child must be reaped before the result is returned"
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        // Reaping the direct child does not wait for its orphaned descendant.
        // Group SIGKILL can still be completing socket teardown on another CPU.
        timeout(TEST_HANG_LIMIT, async {
            while TcpStream::connect(("127.0.0.1", fixture.port))
                .await
                .is_ok()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("The cancelled descendant must release its listening socket");
    }

    #[tokio::test]
    async fn runs_literal_arguments_and_retains_real_exit_status() {
        let result = execute(HostCommand::Exec {
            sender_conversation_id: None,
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf '%s' \"$1\"; printf failure >&2; exit 7".into(),
                "fixture".into(),
                "$(literal)".into(),
            ],
            cwd: "/".into(),
            timeout_seconds: 2,
        })
        .await;
        let HostResult::Process {
            exit_code,
            stdout,
            stderr,
            truncated,
        } = result
        else {
            panic!("Expected process result");
        };
        assert_eq!(exit_code, 7);
        assert_eq!(stdout, "$(literal)");
        assert_eq!(stderr, "failure");
        assert!(!truncated);
    }

    #[tokio::test]
    async fn command_start_failure_reports_missing_program_without_arguments() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory
            .path()
            .join("missing-program")
            .to_string_lossy()
            .into_owned();
        let cwd = directory.path().to_string_lossy().into_owned();
        let argument = "invented-sensitive-argument";
        let result = execute(HostCommand::Exec {
            sender_conversation_id: None,
            program: program.clone(),
            args: vec![argument.into()],
            cwd: cwd.clone(),
            timeout_seconds: 2,
        })
        .await;
        let HostResult::Failed { message, .. } = result else {
            panic!("Expected a command start failure");
        };
        assert!(message.contains(&program), "{message}");
        assert!(message.contains(&cwd), "{message}");
        assert!(
            message.contains(&std::io::Error::from_raw_os_error(libc::ENOENT).to_string()),
            "{message}"
        );
        assert!(!message.contains(argument), "{message}");
    }

    #[tokio::test]
    async fn command_start_failure_reports_missing_directory_on_cancellable_executor() {
        let directory = tempfile::tempdir().unwrap();
        let executor = personal_executor(directory.path());
        let cwd = directory
            .path()
            .join("missing-directory")
            .to_string_lossy()
            .into_owned();
        let argument = "invented-sensitive-argument";
        let (_cancel, cancelled) = tokio::sync::watch::channel(false);
        let result = executor
            .execute_cancelled(
                HostCommand::Exec {
                    sender_conversation_id: None,
                    program: "node".into(),
                    args: vec![argument.into()],
                    cwd: cwd.clone(),
                    timeout_seconds: 2,
                },
                cancelled,
            )
            .await;
        let HostResult::Failed { message, .. } = result else {
            panic!("Expected a command start failure");
        };
        assert!(message.contains("node"), "{message}");
        assert!(message.contains(&cwd), "{message}");
        assert!(
            message.contains(&std::io::Error::from_raw_os_error(libc::ENOENT).to_string()),
            "{message}"
        );
        assert!(!message.contains(argument), "{message}");
    }

    #[tokio::test]
    async fn ordinary_commands_accept_fifteen_minutes_and_the_positive_wire_domain() {
        for timeout_seconds in [900, u16::MAX] {
            let result = execute(HostCommand::Exec {
                sender_conversation_id: None,
                program: "node".into(),
                args: vec!["--eval".into(), "process.stdout.write('ready\\n')".into()],
                cwd: "/".into(),
                timeout_seconds,
            })
            .await;
            assert!(
                matches!(result,HostResult::Process {exit_code:0,stdout,..} if stdout=="ready\n"),
                "A quick command should accept timeout {timeout_seconds}"
            );
        }
        assert!(matches!(
            execute(HostCommand::Exec {
                sender_conversation_id: None,
                program: "node".into(),
                args: vec![],
                cwd: "/".into(),
                timeout_seconds: 0
            })
            .await,
            HostResult::Failed { .. }
        ));
    }

    #[tokio::test]
    async fn edits_require_one_exact_match_and_read_is_bounded() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("text").to_string_lossy().into_owned();
        assert!(matches!(
            execute(HostCommand::WriteFile {
                path: path.clone(),
                content: "alpha beta alpha".into()
            })
            .await,
            HostResult::Written
        ));
        assert!(matches!(
            execute(HostCommand::EditFile {
                path: path.clone(),
                old: "alpha".into(),
                new: "changed".into()
            })
            .await,
            HostResult::Failed { .. }
        ));
        assert!(matches!(
            execute(HostCommand::EditFile {
                path: path.clone(),
                old: "beta".into(),
                new: "gamma".into()
            })
            .await,
            HostResult::Written
        ));
        let HostResult::File { content, truncated } = execute(HostCommand::ReadFile {
            path,
            offset: 6,
            limit: 5,
            image: None,
        })
        .await
        else {
            panic!("Expected file contents");
        };
        assert_eq!(content, "gamma");
        assert!(truncated);
    }

    #[tokio::test]
    async fn command_timeout_is_an_explicit_result() {
        let result = execute(HostCommand::Exec {
            sender_conversation_id: None,
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "sleep 30".into()],
            cwd: "/".into(),
            timeout_seconds: 1,
        })
        .await;
        let HostResult::Process {
            exit_code, stderr, ..
        } = result
        else {
            panic!("Expected timed-out process");
        };
        assert_eq!(exit_code, 124);
        assert!(stderr.contains("timed out"));
    }

    #[tokio::test]
    async fn run_process_strips_osc7577_token_even_from_explicit_environment() {
        let environment = vec![
            ("PATH".into(), "/usr/bin:/bin".into()),
            (
                crate::serialized_spawn::PROGRAM_RESUME_TOKEN_ENV.into(),
                "secret-resume-token".into(),
            ),
            ("OTHER_KEEP".into(), "kept".into()),
        ];
        let output = run_process(ProcessRequest {
            program: "/bin/sh",
            args: &[
                "-c".into(),
                "printf 'token=<%s> other=<%s>' \"${OSC7577_TOKEN:-}\" \"${OTHER_KEEP:-}\"".into(),
            ],
            cwd: std::path::Path::new("/"),
            deadline: Duration::from_secs(5),
            output_limit: 4096,
            sender_conversation_id: None,
            environment: Some(&environment),
            stdin: None,
        })
        .await
        .unwrap();
        assert_eq!(output.exit_code, 0);
        assert_eq!(output.stdout, "token=<> other=<kept>");
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod error_tests;
