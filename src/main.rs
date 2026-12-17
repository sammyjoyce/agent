mod chat_admission;
mod chat_history;
mod chat_view;
mod dreams_cli;
mod local_start;
mod mail;
mod state;

use agent_cli::serialized_spawn::{SerializedSpawn, SerializedTokioSpawn};
use std::{
    collections::{HashMap, VecDeque},
    env,
    fs::OpenOptions,
    io::{IsTerminal, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::{ExitCode, Stdio},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

use agent_cli::{
    background::BackgroundSettings,
    chat_commands::{ChatCommand, JobRunArgs},
    config::{self, ClientConfig},
    context::ContextStore,
    discovery,
    failover::{OWNER_FENCED_EXIT, OwnerEpoch, commands},
    feedback::FeedbackContext,
    history::{HistorySource, chatgpt::ChatGptHistory},
    host,
    host::effects::{Admission, Capacity, HostEffects},
    instructions, jobs,
    models::{ModelProvider, ModelSelection, Reasoning},
    owner_floor::{OwnerFloor, OwnerLink, OwnerWatch},
    protocol::{
        ActiveWorkItem, AuthStatus, ConversationChange, ConversationSettings, CoordinatorBootstrap,
        CoordinatorSettings, HostDelivery, HostResult, ImportPhase, ImportProgress, InputMode,
        MainInputContext, OwnerWaitRef, RuntimeCommand, RuntimeEventKind, SavedConversation,
        SearchMode, SidechatNotificationPreference, SidechatSummary, TaskId, TranscriptAnnotation,
        TranscriptClassification, WorkerLaunch, WorkerRef,
    },
    rex::{BlockId, RexClient, RexPane, SessionId},
    runtime::{
        FrameReader, OwnerClaim, OwnerFenced, Wire, decode_coordinator_event,
        lifecycle::RequestLifecycle,
    },
    scrawl_feedback, service,
    tui::attachments::ComposerInput,
    tui::{
        ProgramResumeScope, ProgramResumeToken, Tui, TuiHandle, TuiInfo, TuiInput, TuiResume,
        WorkStream, blocked_on_user_report,
    },
    usage,
};
use anyhow::{Context, Result, bail, ensure};
use clap::{Args, Parser, Subcommand};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::{Child, Command},
    signal::unix::{Signal, SignalKind, signal},
    time::{sleep, timeout},
};

#[derive(Parser)]
#[command(
    name = "beep-boop",
    version,
    about = "Beep Boop, an agent, regrettably"
)]
struct Arguments {
    #[arg(long, global = true)]
    state_dir: Option<PathBuf>,
    #[arg(long, global = true)]
    runtime: Option<PathBuf>,
    #[arg(long, global = true)]
    instructions: Option<PathBuf>,
    #[arg(long, global = true)]
    config: Option<PathBuf>,
    /// Connect to a coordinator through Tailscale or an existing SSH host.
    #[arg(long, global = true)]
    coordinator: Option<String>,
    /// Run Rex work on this private local server (unix:///absolute/socket)
    /// instead of the personal one. Workers this process starts inherit it.
    #[arg(long, global = true)]
    rex_server: Option<String>,
    /// Emit one typed event per JSON line; a response may contain multiple events.
    #[arg(long, global = true)]
    json: bool,
    /// Use the plain line interface in an interactive terminal.
    #[arg(long, global = true)]
    no_tui: bool,
    #[command(subcommand)]
    command: Option<Action>,
}

#[derive(Subcommand)]
enum Action {
    /// Create private TOML settings without overwriting an existing file.
    Init,
    /// Apply declarative preferences while preserving private machine settings.
    Config {
        #[command(subcommand)]
        command: ConfigAction,
    },
    /// Install the headless Messages reader in the local Rex server.
    Rex {
        #[command(subcommand)]
        command: RexAction,
    },
    Login,
    Status,
    Logout,
    Usage,
    /// Compact a conversation's active context into a durable summary checkpoint.
    Compact {
        /// Exact conversation ID to compact (defaults to Main chat, "1").
        #[arg(
            long,
            default_value = "1",
            value_parser = clap::builder::NonEmptyStringValueParser::new()
        )]
        conversation: String,
        /// Optional focus instructions for the compaction summary.
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        instructions: Option<String>,
    },
    /// Show background source coverage and checkpoints.
    Sources,
    /// Validate or reconcile Git-managed scheduled jobs, independently of sources.
    Jobs {
        #[command(subcommand)]
        command: JobsAction,
    },
    /// Review nightly Dreams proposals and apply an approved one. Local to the coordinator.
    Dreams {
        #[command(subcommand)]
        command: dreams_cli::DreamsAction,
    },
    /// Show shared settings and registered machines.
    Nodes,
    /// Inspect owned worktrees or collect eligible merged worktrees.
    Resources {
        #[command(subcommand)]
        command: ResourcesAction,
    },
    Chat {
        prompt: Option<String>,
        /// Open or send to a standing topic side chat by slug or conversation ID.
        #[arg(
            long,
            value_name = "SLUG_OR_ID",
            conflicts_with = "conversation",
            value_parser = clap::builder::NonEmptyStringValueParser::new()
        )]
        sidechat: Option<String>,
        /// Open or send to an existing saved conversation by its exact conversation ID.
        #[arg(
            long,
            value_name = "CONVERSATION_ID",
            conflicts_with = "sidechat",
            value_parser = clap::builder::NonEmptyStringValueParser::new()
        )]
        conversation: Option<String>,
        #[command(flatten)]
        selection: ModelArgs,
    },
    /// Manage standing topic side chats.
    Sidechats {
        #[command(subcommand)]
        command: SidechatsAction,
    },
    /// Search and read stored task conversations.
    Tasks {
        #[command(subcommand)]
        command: TasksAction,
    },
    /// Import local Codex history without creating tasks or Rex sessions.
    Import {
        #[command(subcommand)]
        command: ImportAction,
    },
    /// Find, read or continue saved conversations.
    History {
        #[command(subcommand)]
        command: HistoryAction,
    },
    /// Read a private debugging snapshot captured by /feedback.
    Feedback {
        #[command(subcommand)]
        command: FeedbackAction,
    },
    /// Back up a stopped coordinator, restore one into a new directory, or
    /// release a restored coordinator's background work.
    Backup {
        #[command(subcommand)]
        command: BackupAction,
    },
    /// Replicate a coordinator: enroll its owner, keep a standby, and promote
    /// the standby. Every command needs a [failover] section in the private config.
    Failover {
        #[command(subcommand)]
        command: FailoverAction,
    },
    /// Run this machine's coordinator or registered worker service.
    Serve {
        #[arg(long, default_value_t = agent_cli::tailnet::DEFAULT_PORT, value_parser = clap::value_parser!(u16).range(1..))]
        tailnet_port: u16,
        #[arg(long, hide = true, conflicts_with = "tailnet_port")]
        local_only: bool,
        #[arg(long)]
        no_sources: bool,
        #[arg(long, hide = true)]
        coordinator_only: bool,
    },
    /// Keep this worker connected and collect eligible owned worktrees.
    Maintain {
        #[arg(long, default_value_t = 300, value_parser = clap::value_parser!(u16).range(60..=3600))]
        interval_seconds: u16,
    },
    /// Bridge stdin/stdout to this machine's local coordinator.
    #[command(hide = true)]
    Rpc,
    /// Forward finished Scrawl captures to coordinators as feedback.
    #[command(hide = true)]
    ScrawlFeedback {
        #[arg(long)]
        captures_dir: Option<PathBuf>,
        /// Run one pass and exit.
        #[arg(long)]
        once: bool,
        /// Print each bundle's ledger state or routing decision as JSON, without network calls or writes.
        #[arg(long)]
        dry_run: bool,
    },
    /// Attach the task's Rex worker to its stored conversation.
    #[command(hide = true)]
    RunTask {
        task_id: TaskId,
        #[arg(long)]
        agent_id: Option<String>,
        #[arg(long)]
        allocation_id: String,
        #[command(flatten)]
        selection: ModelArgs,
    },
    Mail {
        #[command(subcommand)]
        command: MailAction,
    },
    #[command(hide = true)]
    MessagesRead {
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        argv: Vec<String>,
    },
}

#[derive(Args, Default)]
struct ModelArgs {
    #[arg(long, value_enum)]
    provider: Option<ModelProvider>,
    #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
    model: Option<String>,
    #[arg(long, value_enum)]
    reasoning: Option<Reasoning>,
    #[arg(long, conflicts_with = "no_fast")]
    fast: bool,
    #[arg(long, conflicts_with = "fast")]
    no_fast: bool,
    #[arg(long, hide = true, conflicts_with = "reasoning")]
    default_reasoning: bool,
}

impl ModelArgs {
    fn is_empty(&self) -> bool {
        self.provider.is_none()
            && self.model.is_none()
            && self.reasoning.is_none()
            && !self.fast
            && !self.no_fast
            && !self.default_reasoning
    }
    fn resolve(self, defaults: &ModelSelection) -> Result<ModelSelection> {
        let provider = self.provider.unwrap_or(defaults.provider);
        let model_id = self.model.unwrap_or_else(|| defaults.model_id.clone());
        // Coordinator settings contain the selected value, not its provenance.
        // Preserve unselected fields; runtime validation rejects unsupported
        // combinations before authentication or provider inference.
        let selection = ModelSelection {
            provider,
            model_id,
            reasoning: if self.default_reasoning {
                None
            } else {
                self.reasoning.or(defaults.reasoning)
            },
            fast: if self.fast {
                true
            } else if self.no_fast {
                false
            } else {
                defaults.fast
            },
        };
        selection.validate()?;
        Ok(selection)
    }
}

#[derive(Subcommand)]
enum SidechatsAction {
    /// List standing topic side chats (pinned first, then recently updated).
    List {
        /// Include archived side chats.
        #[arg(long)]
        archived: bool,
    },
    /// Create a fresh standing topic side chat.
    Create {
        #[arg(value_parser = clap::builder::NonEmptyStringValueParser::new())]
        title: String,
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        slug: Option<String>,
        #[arg(long)]
        charter: Option<String>,
        /// Wall this side chat off from cross-chat search and retrieval.
        #[arg(long)]
        isolated: bool,
        /// Per-sidechat push notification setting (inherit, on, off).
        #[arg(long, value_enum)]
        notifications: Option<SidechatNotificationPreference>,
        /// Initial handoff context to seed the new side chat.
        #[arg(long)]
        handoff: Option<String>,
    },
    /// Update a standing side chat's metadata, charter, isolation, or notifications.
    Update {
        #[arg(value_name = "SLUG_OR_ID", value_parser = clap::builder::NonEmptyStringValueParser::new())]
        sidechat: String,
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        title: Option<String>,
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        slug: Option<String>,
        #[arg(long, conflicts_with = "unpin")]
        pin: bool,
        #[arg(long, conflicts_with = "pin")]
        unpin: bool,
        #[arg(long, conflicts_with = "unarchive")]
        archive: bool,
        #[arg(long, conflicts_with = "archive")]
        unarchive: bool,
        #[arg(long, conflicts_with = "clear_charter")]
        charter: Option<String>,
        #[arg(long, conflicts_with = "charter")]
        clear_charter: bool,
        #[arg(long, conflicts_with = "shared")]
        isolated: bool,
        #[arg(long, conflicts_with = "isolated")]
        shared: bool,
        #[arg(long, value_enum)]
        notifications: Option<SidechatNotificationPreference>,
    },
}

#[derive(Subcommand)]
enum TasksAction {
    List,
    /// Show the coordinator's live work and what owns it: generations, tool calls, delegates and agents.
    Graph,
    Search {
        query: String,
    },
    Read {
        task_id: TaskId,
    },
    /// Send context directly to an existing task without posting to main chat.
    Send {
        task_id: TaskId,
        #[arg(value_parser = clap::builder::NonEmptyStringValueParser::new())]
        input: String,
        #[arg(long, value_enum, default_value = "steer")]
        mode: InputMode,
        /// Reuse this ID when retrying an uncertain delivery.
        #[arg(long)]
        input_id: Option<uuid::Uuid>,
    },
    /// Revoke one interrupted or uncertain allocation by its exact ID.
    Recover {
        task_id: TaskId,
        #[arg(long)]
        allocation_id: String,
        #[arg(long)]
        agent_id: Option<String>,
    },
    /// List the requests that wait on you, shown under "Needs you": task ID, age and title.
    Waits {
        /// Only requests left unanswered for 7 days or more.
        #[arg(long)]
        stale: bool,
    },
    /// Close requests that wait on you without answering them. Each task resolves with the
    /// dismissal on record, and a later message to it reopens it.
    Dismiss {
        #[arg(
            value_name = "TASK_ID",
            required_unless_present = "stale",
            conflicts_with = "stale"
        )]
        task_ids: Vec<TaskId>,
        /// Every request left unanswered for 7 days or more.
        #[arg(long)]
        stale: bool,
        /// Why the requests no longer need you.
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        reason: Option<String>,
    },
    /// Transfer an offline host's task to another online machine while preserving lineage.
    Transfer {
        task_id: TaskId,
        /// Target online host name or Rex host ID.
        #[arg(long, value_name = "NAME_OR_ID", value_parser = clap::builder::NonEmptyStringValueParser::new())]
        host: String,
        /// Working directory override on the target host (defaults to the host's configured home directory).
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        cwd: Option<String>,
    },
}

#[derive(Subcommand)]
enum ImportAction {
    Codex {
        /// Restrict import to these registered host IDs or names.
        #[arg(long = "host")]
        hosts: Vec<String>,
        /// Prefer this registered host for indexing; compute falls back locally.
        #[arg(long, value_name = "NAME_OR_ID", value_parser = clap::builder::NonEmptyStringValueParser::new())]
        embedding_host: Option<String>,
    },
    /// Import a downloaded ChatGPT data export. The export is checked before anything is
    /// saved; nothing in it runs, and system or custom instructions are never imported.
    #[command(name = "chatgpt")]
    ChatGpt {
        /// The export: its ZIP, the first part of a split download, an extracted folder,
        /// or a conversations JSON file.
        #[arg(required = true, num_args = 1.., value_name = "EXPORT")]
        paths: Vec<PathBuf>,
        /// Check the export and report what would be imported, without contacting the
        /// coordinator.
        #[arg(long)]
        check: bool,
    },
    Status,
    /// Resume existing history indexing parked by the restart limit.
    RetryIndex,
}

#[derive(Subcommand)]
enum HistoryAction {
    Search {
        query: String,
        #[arg(long, default_value_t = 8, value_parser = clap::value_parser!(u32).range(1..=50))]
        limit: u32,
        #[arg(long, value_enum, default_value_t = SearchMode::Semantic)]
        mode: SearchMode,
    },
    Read {
        conversation_id: String,
        #[arg(long)]
        cursor: Option<String>,
    },
    Open {
        conversation_id: String,
        #[arg(long)]
        host: Option<String>,
    },
    /// Classify confirmed internal entries without deleting their originals.
    Classify {
        conversation_id: String,
        #[arg(required = true, num_args = 1..)]
        entry_ids: Vec<String>,
        #[arg(long = "as", value_enum)]
        classification: TranscriptClassification,
    },
}

#[derive(Subcommand)]
enum FeedbackAction {
    Latest,
    Show {
        id: String,
    },
    /// Retry the exact locally retained report after an unconfirmed delivery.
    Retry {
        id: uuid::Uuid,
    },
}

#[derive(Subcommand)]
enum BackupAction {
    /// Copy the stopped coordinator's state into DESTINATION, which must not exist.
    Create { destination: PathBuf },
    /// Rebuild a state directory at TARGET, which must be absent or empty, from ARCHIVE.
    Restore { archive: PathBuf, target: PathBuf },
    /// Report unresolved effects from a copy of the state without starting a coordinator.
    InspectState,
    /// Let a restored coordinator run background work again.
    Release,
}

#[derive(Subcommand)]
enum FailoverAction {
    /// Print the authority's record and the log position this state directory holds.
    Status {
        /// The coordinator to ask about, when the state directory names none.
        #[arg(long)]
        coordinator_id: Option<agent_cli::coordinator_id::CoordinatorId>,
    },
    /// Make the stopped coordinator the first owner of its replicated state.
    Enroll {
        #[arg(long, hide = true)]
        part_bytes: Option<u64>,
    },
    /// Store a new checkpoint from the stopped owner, which drops the log entries it covers.
    Checkpoint {
        #[arg(long, hide = true)]
        part_bytes: Option<u64>,
    },
    /// Build a standby of COORDINATOR_ID in the state directory, which must be absent or empty.
    Join {
        coordinator_id: agent_cli::coordinator_id::CoordinatorId,
        /// First rename the state directory that is there to <name>.replaced-<time>.
        #[arg(long)]
        replace: bool,
    },
    /// Apply new log entries and their files to a standby until interrupted.
    Follow {
        /// Return when the standby holds the whole log.
        #[arg(long)]
        once: bool,
        /// Seconds between two reads of the log.
        #[arg(long, default_value_t = 5, value_parser = clap::value_parser!(u64).range(1..))]
        interval: u64,
    },
    /// Make this standby the owner in place of the owner at EPOCH.
    Promote {
        /// The owner epoch that `failover status` shows now.
        #[arg(long, value_name = "EPOCH")]
        replace_epoch: u64,
        /// Your statement that the old owner is stopped, for a host that cannot be reached.
        #[arg(long, value_name = "STATEMENT")]
        old_owner_stopped: Option<String>,
        /// Seconds to wait for the old owner's stop evidence.
        #[arg(long, default_value_t = 60)]
        wait: u64,
    },
    /// On the old owner's host: prove that no process of this state directory is alive.
    Release,
}

#[derive(Subcommand)]
enum ConfigAction {
    Apply { settings: PathBuf },
}

#[derive(Subcommand)]
enum RexAction {
    /// Install the headless Messages reader module in the local Rex server.
    Install,
    /// Install optional interactive Rex UI actions (task picker and quick main-chat prompt).
    InstallActions,
}

#[derive(Subcommand)]
enum ResourcesAction {
    List,
    Collect,
}

#[derive(Subcommand)]
enum JobsAction {
    /// Run an applied job now, choosing a schedule when it has several.
    Run(JobRunArgs),
    /// Validate the complete job catalog and preview upcoming occurrences.
    Check {
        #[arg(long = "directory")]
        directories: Vec<PathBuf>,
        #[arg(long, default_value_t = 5, value_parser = clap::value_parser!(u16).range(1..=100))]
        next: u16,
    },
    /// Reconcile the complete catalog; built-in source timers are unaffected.
    Sync {
        #[arg(long = "directory")]
        directories: Vec<PathBuf>,
    },
    /// List the applied jobs and their next occurrences.
    List,
    /// Show coordinator background work and retained errors.
    Status,
    /// Show an applied job's prompt, model and schedules.
    Get { id: String },
    /// Resume an interrupted run parked by the restart limit.
    Retry { id: String },
}

#[derive(Subcommand)]
enum MailAction {
    Accounts,
    Search {
        query: String,
        #[arg(long)]
        namespace: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: u16,
        #[arg(long)]
        cursor: Option<String>,
    },
}

struct WatchGuard(tokio::task::JoinHandle<()>);
impl Drop for WatchGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn job_directories(config: &ClientConfig, explicit: Vec<PathBuf>) -> Result<Vec<PathBuf>> {
    if explicit.is_empty() {
        ensure!(
            !config.job_directories.is_empty(),
            "Configure job_directories or pass --directory; use an empty directory to remove all managed jobs"
        );
        return Ok(config.job_directories.clone());
    }
    explicit
        .into_iter()
        .map(|path| std::path::absolute(path).map_err(Into::into))
        .collect()
}

fn startup_jobs(config: &ClientConfig) -> Option<Vec<jobs::ScheduledJob>> {
    if config.job_directories.is_empty() {
        return None;
    }
    match jobs::load(&config.job_directories) {
        Ok(jobs) => Some(jobs),
        Err(error) => {
            eprintln!(
                "Scheduled job validation failed; previously applied jobs are retained: {error:#}"
            );
            None
        }
    }
}

fn print_receipt(json: bool, receipt: &(impl serde::Serialize + std::fmt::Display)) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(receipt)?);
    } else {
        println!("{receipt}");
    }
    Ok(())
}

fn runtime_script(explicit: Option<PathBuf>) -> PathBuf {
    explicit
        .or_else(|| env::var_os("AGENT_RUNTIME_PATH").map(PathBuf::from))
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime/dist/src/bridge.js")
        })
}

/// The origin an input from this command line carries: `cli`, a person at a
/// terminal, unless an actor's effect started this process. The executor sets
/// the actor's conversation in the environment of every program an actor runs,
/// main's own included, so a `beep-boop chat` or `tasks send` a task or turn
/// runs is that actor's message, never the user's, and carries no origin.
fn cli_origin() -> Option<agent_cli::protocol::InputOrigin> {
    env::var_os(agent_cli::host::ACTOR_CONVERSATION_ENV)
        .is_none()
        .then_some(agent_cli::protocol::InputOrigin::Cli)
}

fn task_message_sender() -> Result<Option<String>> {
    let value = match env::var(agent_cli::host::ACTOR_CONVERSATION_ENV) {
        Ok(value) => value,
        Err(env::VarError::NotPresent) => return Ok(None),
        Err(error) => return Err(error).context("Invalid actor conversation identity"),
    };
    let id = value
        .parse::<u64>()
        .context("Actor conversation identity must be a canonical positive native ID")?;
    ensure!(
        id > 0 && id <= 9_007_199_254_740_991 && id.to_string() == value,
        "Actor conversation identity must be a canonical positive native ID"
    );
    Ok(Some(value))
}

fn wants_json_flag() -> bool {
    std::env::args_os()
        .skip(1)
        .take_while(|argument| argument != "--")
        .any(|argument| argument == "--json")
}

fn json_error(error: &anyhow::Error) -> (agent_cli::protocol::ErrorCode, String) {
    use agent_cli::protocol::ErrorCode;
    if let Some(failure) = error.downcast_ref::<CoordinatorFailure>() {
        return (failure.code.clone(), failure.message.clone());
    }
    if error.downcast_ref::<OwnerFenced>().is_some() || ViewError::is_transport(error) {
        return (ErrorCode::CoordinatorUnavailable, format!("{error:#}"));
    }
    if let Some(rex_error) = error.downcast_ref::<agent_cli::rex::RexError>() {
        let code = match rex_error {
            agent_cli::rex::RexError::InvalidInput | agent_cli::rex::RexError::InvalidId => {
                ErrorCode::InvalidRequest
            }
            agent_cli::rex::RexError::Unavailable | agent_cli::rex::RexError::ServerDown { .. } => {
                ErrorCode::CoordinatorUnavailable
            }
            _ => ErrorCode::Internal,
        };
        return (code, format!("{error:#}"));
    }
    if error.chain().any(|cause| {
        cause.is::<agent_cli::history::chatgpt::PackageError>() || cause.is::<toml::de::Error>()
    }) {
        return (ErrorCode::InvalidRequest, format!("{error:#}"));
    }
    (ErrorCode::Internal, format!("{error:#}"))
}

fn emit_failure_or_stderr(
    code: agent_cli::protocol::ErrorCode,
    message: impl Into<String>,
    stderr_line: &str,
    json: bool,
) {
    if json {
        let _ = display(
            &RuntimeEventKind::Failure {
                code,
                message: message.into(),
            },
            true,
        );
    }
    eprintln!("{stderr_line}");
}

fn main() -> Result<ExitCode> {
    // SAFETY: No threads have been started yet. Removing `OSC7577_TOKEN` here
    // before building the Tokio runtime ensures no child process (Node runtime,
    // Rex CLI, git, ssh, codex, bash tools) can ever inherit the terminal's
    // Program Resume authentication secret.
    let program_resume_token = unsafe { ProgramResumeToken::take_from_env_single_threaded() };
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("Could not start async runtime")?
        .block_on(async_main(program_resume_token))
}

async fn async_main(program_resume_token: Option<ProgramResumeToken>) -> Result<ExitCode> {
    let raw_args: Vec<std::ffi::OsString> = env::args_os().collect();
    #[cfg(target_os = "linux")]
    if raw_args
        .get(1)
        .is_some_and(|name| name == agent_cli::coding_link::placement::LINK_SUBCOMMAND)
    {
        return Ok(
            match agent_cli::coding_link::channel::foreground(&raw_args[2..]).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            },
        );
    }
    let arguments = match Arguments::try_parse_from(&raw_args) {
        Ok(arguments) => arguments,
        Err(error) => {
            if !matches!(
                error.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ) && wants_json_flag()
            {
                let _ = display(
                    &RuntimeEventKind::Failure {
                        code: agent_cli::protocol::ErrorCode::InvalidRequest,
                        message: error.render().to_string().trim().to_owned(),
                    },
                    true,
                );
            }
            error.exit();
        }
    };
    let json = arguments.json;
    match run(arguments, raw_args, program_resume_token).await {
        Ok(()) => Ok(ExitCode::SUCCESS),
        Err(error) if error.downcast_ref::<OwnerFenced>().is_some() => {
            emit_failure_or_stderr(
                agent_cli::protocol::ErrorCode::CoordinatorUnavailable,
                error.to_string(),
                &format!("Error: {error:?}"),
                json,
            );
            Ok(ExitCode::from(OWNER_FENCED_EXIT))
        }
        Err(error) => {
            if json {
                let (code, message) = json_error(&error);
                let _ = display(&RuntimeEventKind::Failure { code, message }, true);
            }
            Err(error)
        }
    }
}

async fn run(
    mut arguments: Arguments,
    raw_args: Vec<std::ffi::OsString>,
    program_resume_token: Option<ProgramResumeToken>,
) -> Result<()> {
    #[allow(clippy::disallowed_methods)]
    let rex = RexClient::for_process(arguments.rex_server.as_deref())?;
    let action = arguments.command.take().unwrap_or(Action::Chat {
        prompt: None,
        sidechat: None,
        conversation: None,
        selection: ModelArgs::default(),
    });
    let mut chatgpt = None;
    match action {
        Action::MessagesRead { argv } => {
            let output = agent_cli::sources::messages_read::capture(&argv).await?;
            println!("{}", serde_json::to_string(&output)?);
            return Ok(());
        }
        Action::Rex {
            command: RexAction::Install,
        } => {
            let installed =
                agent_cli::rex::install::install(agent_cli::rex::source::MODULE).await?;
            if arguments.json {
                println!("{}", serde_json::to_string(&installed)?);
            } else {
                println!("Messages reads configured through Rex Server");
                if let Some(warning) = &installed.full_disk_access_warning {
                    eprintln!("Warning: {warning}");
                }
            }
            return Ok(());
        }
        Action::Rex {
            command: RexAction::InstallActions,
        } => {
            let installed =
                agent_cli::rex::install::install_actions(agent_cli::rex::actions::MODULE).await?;
            if arguments.json {
                println!("{}", serde_json::to_string(&installed)?);
            } else {
                println!("Optional Rex UI actions configured");
            }
            return Ok(());
        }
        Action::Config {
            command: ConfigAction::Apply { settings },
        } => {
            let path = arguments
                .config
                .clone()
                .map(Ok)
                .unwrap_or_else(config::default_path)?;
            let result = config::apply(&path, &settings)?;
            if arguments.json {
                println!("{}", serde_json::to_string(&result)?);
            } else {
                println!(
                    "{} {}",
                    if result.changed {
                        "Updated"
                    } else {
                        "Unchanged"
                    },
                    result.path.display()
                );
            }
            return Ok(());
        }
        Action::Import {
            command: ImportAction::ChatGpt { ref paths, check },
        } => {
            let source = check_chatgpt_export(paths.clone(), arguments.json, check).await?;
            if check {
                return Ok(());
            }
            chatgpt = Some(source);
        }
        Action::Init => {
            let path = arguments
                .config
                .clone()
                .map(Ok)
                .unwrap_or_else(config::default_path)?;
            config::initialize(&path, arguments.coordinator.as_deref())?;
            println!("Created {}", path.display());
            return Ok(());
        }
        Action::Jobs {
            command: JobsAction::Check { directories, next },
        } => {
            let config = config::load(arguments.config.as_deref())?;
            let jobs = jobs::load(&job_directories(&config, directories)?)?;
            let now = jobs::UtcMillis::now()?;
            #[derive(serde::Serialize)]
            struct Preview {
                job_id: jobs::JobId,
                schedule_id: jobs::ScheduleId,
                timezone: jobs::TimezoneId,
                occurrences: Vec<jobs::UtcMillis>,
            }
            let mut previews = Vec::new();
            for job in jobs {
                for schedule in &job.schedules {
                    previews.push(Preview {
                        job_id: job.id.clone(),
                        schedule_id: schedule.id.clone(),
                        timezone: job.timezone.clone(),
                        occurrences: jobs::preview(
                            schedule,
                            &job.timezone,
                            now,
                            usize::from(next),
                        )?,
                    });
                }
            }
            println!("{}", serde_json::to_string_pretty(&previews)?);
            return Ok(());
        }
        Action::ScrawlFeedback {
            captures_dir,
            dry_run: true,
            ..
        } => {
            for preview in scrawl_feedback::preview(
                &scrawl_captures(captures_dir)?,
                &state::path(arguments.state_dir.clone())?,
            )? {
                println!("{}", serde_json::to_string(&preview)?);
            }
            return Ok(());
        }
        Action::Dreams { command } => {
            let config = config::load(arguments.config.as_deref())?;
            return dreams_cli::run(
                &state::directory(arguments.state_dir.clone())?,
                &config,
                arguments.json,
                command,
            )
            .await;
        }
        Action::Mail { command } => {
            match command {
                MailAction::Accounts => println!(
                    "{}",
                    serde_json::to_string_pretty(&mail::accounts().await?)?
                ),
                MailAction::Search {
                    query,
                    namespace,
                    limit,
                    cursor,
                } => println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &mail::search(&query, namespace.as_deref(), limit, cursor.as_deref())
                            .await?
                    )?
                ),
            }
            return Ok(());
        }
        Action::Backup { command } => {
            let runtime = runtime_script(arguments.runtime.clone());
            match command {
                BackupAction::Create { destination } => print_receipt(
                    arguments.json,
                    &agent_cli::backup::create(
                        &state::path(arguments.state_dir.clone())?,
                        &destination,
                        &runtime,
                    )?,
                )?,
                BackupAction::Restore { archive, target } => {
                    ensure!(
                        arguments.state_dir.is_none(),
                        "backup restore writes TARGET; it does not take --state-dir"
                    );
                    print_receipt(
                        arguments.json,
                        &agent_cli::backup::restore(&archive, &target, &runtime)?,
                    )?
                }
                BackupAction::InspectState => print_receipt(
                    arguments.json,
                    &commands::inspect_state(&state::path(arguments.state_dir.clone())?, &runtime)?,
                )?,
                BackupAction::Release => print_receipt(
                    arguments.json,
                    &agent_cli::backup::release(&state::path(arguments.state_dir.clone())?)?,
                )?,
            }
            return Ok(());
        }
        Action::Failover { command } => {
            let script = runtime_script(arguments.runtime.clone());
            let state = state::path(arguments.state_dir.clone())?;
            let config = config::load(arguments.config.as_deref())?;
            let failover = config.failover.as_ref().context(
                "The failover commands need a [failover] section in the private config file",
            )?;
            let json = arguments.json;
            match command {
                FailoverAction::Status { coordinator_id } => print_receipt(
                    json,
                    &commands::status(&state, coordinator_id, &script, failover)?,
                )?,
                FailoverAction::Enroll { part_bytes } => print_receipt(
                    json,
                    &commands::enroll(&state, &script, failover, part_bytes)?,
                )?,
                FailoverAction::Checkpoint { part_bytes } => print_receipt(
                    json,
                    &commands::checkpoint(&state, &script, failover, part_bytes)?,
                )?,
                FailoverAction::Join {
                    coordinator_id,
                    replace,
                } => print_receipt(
                    json,
                    &commands::join(&state, coordinator_id, replace, &script, failover)?,
                )?,
                FailoverAction::Follow { once, interval } => {
                    if once {
                        commands::follow(&state, &script, failover, None, None, |followed| {
                            print_receipt(json, followed)
                        })?;
                    } else {
                        let (stop_tx, stop_rx) = std::sync::mpsc::channel();
                        let state = state.clone();
                        let script = script.clone();
                        let failover = failover.clone();
                        let mut task = tokio::task::spawn_blocking(move || {
                            commands::follow(
                                &state,
                                &script,
                                &failover,
                                Some(Duration::from_secs(interval)),
                                Some(stop_rx),
                                |followed| print_receipt(json, followed),
                            )
                        });
                        let mut terminate = signal(SignalKind::terminate())?;
                        tokio::select! {
                            result = &mut task => result??,
                            signal_result = tokio::signal::ctrl_c() => {
                                signal_result?;
                                drop(stop_tx);
                                task.await??;
                            }
                            _ = terminate.recv() => {
                                drop(stop_tx);
                                task.await??;
                            }
                        }
                    }
                }
                FailoverAction::Promote {
                    replace_epoch,
                    old_owner_stopped,
                    wait,
                } => {
                    ensure!(
                        old_owner_stopped
                            .as_deref()
                            .is_none_or(|statement| !statement.trim().is_empty()),
                        "--old-owner-stopped needs your statement of why the old owner is stopped"
                    );
                    print_receipt(
                        json,
                        &commands::promote(
                            &state,
                            &script,
                            failover,
                            commands::Promotion {
                                replace_epoch: OwnerEpoch::new(replace_epoch)?,
                                old_owner_stopped,
                                wait: Duration::from_secs(wait),
                                apns_configured: config.apns.is_some(),
                            },
                        )?,
                    )?
                }
                FailoverAction::Release => {
                    print_receipt(json, &commands::release(&state, &script, failover)?)?
                }
            }
            return Ok(());
        }
        _ => {}
    }
    let directory = state::directory(arguments.state_dir.clone())?;
    let script = runtime_script(arguments.runtime.clone());
    let mut config = config::load(arguments.config.as_deref())?;
    config.launch = Some(worker_launch(&arguments, &config, &directory, &script)?);
    let coordinator = arguments
        .coordinator
        .clone()
        .or_else(|| env::var("AGENT_COORDINATOR").ok())
        .or_else(|| config.coordinator.clone());
    if let Some(value) = &coordinator {
        config::validate_coordinator(value)?;
    }
    let cwd = env::current_dir()?;
    // A worker's pane is on the server that started it. Any other terminal is
    // on the server its REX_SERVER names, else the personal server, which is
    // how Rex's own CLI chooses.
    #[allow(clippy::disallowed_methods)]
    let terminal = if matches!(action, Action::RunTask { .. }) {
        rex.clone()
    } else {
        RexClient::for_process(None)?
    };
    let client = ClientContext {
        config: &config,
        coordinator: coordinator.as_deref(),
        script: &script,
        directory: &directory,
        rex: &rex,
        terminal: &terminal,
    };
    if let Action::Serve {
        tailnet_port,
        local_only,
        no_sources,
        coordinator_only,
    } = action
    {
        ensure!(
            !coordinator_only || coordinator.is_none(),
            "The coordinator service cannot use a worker configuration"
        );
        if coordinator.is_some() {
            ensure!(
                !local_only,
                "A worker profile cannot start a second local coordinator"
            );
            return worker_service(client, 300).await;
        }
        // A host that does not own the coordinator must set up nothing, not even Messages.
        let claim = OwnerClaim::acquire(&directory, &script, config.failover.as_ref())?;
        if !no_sources {
            configure_messages(&config.sources).await;
        }
        let policy =
            agent_cli::tailnet::PeerPolicy::new(&config.trusted_nodes, &config.trusted_user_ids)?;
        let daemon = agent_cli::tailnet::Daemon::new(config.tailscale_socket.as_deref())?;
        let contexts = ContextStore::load(&config.context_repositories)?;
        let global = arguments
            .instructions
            .clone()
            .unwrap_or(instructions::default_path()?);
        let launch = config
            .launch
            .clone()
            .context("Missing local launch metadata")?;
        // Discovery queries Rex and Tailscale, which can take seconds on a
        // loaded host. It only reads, so it runs while Pi loads.
        let node = {
            let (rex, daemon, launch) = (rex.clone(), daemon.clone(), launch.clone());
            let name = config.node_name.clone();
            let policy = config.node_policy.clone();
            async move {
                if policy
                    .as_ref()
                    .is_some_and(|policy| policy.local().is_none())
                {
                    return Ok(None);
                }
                match discovery::local_node(
                    &rex,
                    None,
                    launch,
                    name.as_deref(),
                    &daemon,
                    policy.as_ref(),
                )
                .await
                {
                    Ok(node) => Ok(Some(node)),
                    // Exit so the service manager restarts us once the private Rex is up.
                    Err(error) if rex.is_private() => {
                        Err(error
                            .context("The private Rex server for this coordinator is unavailable"))
                    }
                    Err(_) => {
                        eprintln!(
                            "Local Rex is unavailable; this coordinator has no local worker until restarted."
                        );
                        Ok(None)
                    }
                }
            }
        };
        let bootstrap = CoordinatorBootstrap {
            settings: CoordinatorSettings {
                pr_review_policy: config.pr_review_policy,
                model: config.model.clone(),
                instructions: instructions::global(&global)?,
                context_repositories: contexts.repositories().to_vec(),
                sources: config.sources.clone(),
            },
            node: None,
            background: Some(BackgroundSettings {
                poll_interval_seconds: u32::try_from(config.poll_interval_seconds)?,
                sources: !no_sources,
                jobs: startup_jobs(&config),
            }),
            observer_release_after_seconds: config.observer_release_after_seconds,
            task_budget: config.task_budget,
        };
        let dreams = config.dreams_policy()?;
        return service::serve_configured(
            &script,
            claim,
            (!local_only).then_some(tailnet_port),
            policy,
            daemon,
            rex,
            bootstrap,
            service::NodeDiscovery::new(launch, node),
            dreams,
            agent_cli::dreams::DreamsPolicySource::Config(arguments.config.clone()),
        )
        .await;
    }
    if matches!(action, Action::Rpc) {
        // The relay copies a client's frames as sent, origin included, so a
        // program an actor runs could start a turn that reads as the user's.
        ensure!(
            env::var_os(agent_cli::host::ACTOR_CONVERSATION_ENV).is_none(),
            "beep-boop rpc relays frames as sent, so an actor's program may not use it; send a task's message with `beep-boop tasks send`"
        );
        ensure!(
            coordinator.is_none(),
            "RPC must run on the selected coordinator"
        );
        return service::relay(
            local_connection(&rex, &script, &directory, arguments.config.as_deref()).await?,
        )
        .await;
    }
    if let Action::Maintain { interval_seconds } = action {
        ensure!(
            coordinator.is_some(),
            "Worker service requires a selected remote coordinator"
        );
        return worker_service(client, interval_seconds).await;
    }
    if let Action::ScrawlFeedback {
        captures_dir, once, ..
    } = action
    {
        let dialer = ScrawlDialer::new(client)?;
        let mut watcher =
            scrawl_feedback::Watcher::open(&scrawl_captures(captures_dir)?, &directory)?;
        if once {
            watcher
                .poll(&dialer)
                .await
                .into_iter()
                .for_each(service_notice);
        } else {
            scrawl_feedback::watch(watcher, &dialer, service_notice).await;
        }
        return Ok(());
    }
    if let Some(source) = chatgpt {
        let package = source.summary().clone();
        return request_presented(
            &arguments,
            client,
            RuntimeCommand::ImportChatGpt { package },
            None,
            PlainNoticeRoute::Direct,
            Some(Arc::new(source)),
        )
        .await
        .map(|_| ());
    }
    let command = match action {
        Action::Login => RuntimeCommand::Login,
        Action::Status => RuntimeCommand::Status,
        Action::Usage => RuntimeCommand::Usage {
            provider: conversation_settings(client, None, None, None, false)
                .await?
                .model
                .provider,
        },
        Action::Logout => RuntimeCommand::Logout,
        Action::Sources => RuntimeCommand::SourceStates,
        Action::Compact {
            conversation,
            instructions,
        } => RuntimeCommand::CompactConversation {
            conversation_id: conversation,
            instructions: instructions
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        },
        Action::Jobs { command } => match command {
            JobsAction::Run(args) => args.request(),
            JobsAction::Sync { directories } => {
                ensure!(
                    coordinator.is_none(),
                    "Run jobs sync on the coordinator in the checkout that owns the job files; client paths cannot select the coordinator's working directory"
                );
                RuntimeCommand::SyncJobs {
                    jobs: jobs::load(&job_directories(&config, directories)?)?,
                }
            }
            JobsAction::List => RuntimeCommand::ListJobs,
            JobsAction::Status => RuntimeCommand::JobStatus,
            JobsAction::Get { id } => RuntimeCommand::ReadJob {
                job_id: jobs::JobId::try_from(id)?,
            },
            JobsAction::Retry { id } => RuntimeCommand::RetryJob {
                job_id: jobs::JobId::try_from(id)?,
            },
            JobsAction::Check { .. } => bail!("Job checks must run locally"),
        },
        Action::Nodes => RuntimeCommand::Environment { telemetry: false },
        Action::Feedback { command } => match command {
            FeedbackAction::Latest => RuntimeCommand::ReadFeedback { id: None },
            FeedbackAction::Show { id } => RuntimeCommand::ReadFeedback { id: Some(id) },
            FeedbackAction::Retry { id } => read_feedback_submission(&directory, id)?,
        },
        Action::Resources { command } => match command {
            ResourcesAction::List => RuntimeCommand::ListResources,
            ResourcesAction::Collect => RuntimeCommand::CollectResources {
                host_id: rex.whoami().await?.host_id.to_string(),
            },
        },
        Action::Sidechats { command } => match command {
            SidechatsAction::List { archived } => RuntimeCommand::ListSidechats {
                include_archived: archived,
            },
            SidechatsAction::Create {
                title,
                slug,
                charter,
                isolated,
                notifications,
                handoff,
            } => RuntimeCommand::CreateSidechat {
                title,
                slug,
                charter,
                isolated: isolated.then_some(true),
                notifications,
                seed: None,
                handoff,
            },
            SidechatsAction::Update {
                sidechat,
                title,
                slug,
                pin,
                unpin,
                archive,
                unarchive,
                charter,
                clear_charter,
                isolated,
                shared,
                notifications,
            } => RuntimeCommand::UpdateSidechat {
                conversation_id: sidechat,
                title,
                slug,
                pinned: if pin {
                    Some(true)
                } else if unpin {
                    Some(false)
                } else {
                    None
                },
                archived: if archive {
                    Some(true)
                } else if unarchive {
                    Some(false)
                } else {
                    None
                },
                charter,
                clear_charter: clear_charter.then_some(true),
                isolated: if isolated {
                    Some(true)
                } else if shared {
                    Some(false)
                } else {
                    None
                },
                notifications,
            },
        },
        Action::Tasks { command } => match command {
            TasksAction::List => RuntimeCommand::ListTasks,
            TasksAction::Graph => RuntimeCommand::ReadTaskGraph {
                graph_version: None,
            },
            TasksAction::Search { query } => RuntimeCommand::SearchTasks { query },
            TasksAction::Read { task_id } => RuntimeCommand::ReadTask { task_id },
            TasksAction::Send {
                task_id,
                input,
                mode,
                input_id,
            } => {
                let sender_conversation_id = task_message_sender()?;
                RuntimeCommand::TaskInput {
                    origin: cli_origin(),
                    sender_conversation_id,
                    task_id,
                    input_id: input_id.unwrap_or_else(uuid::Uuid::new_v4).to_string(),
                    input,
                    mode,
                }
            }
            TasksAction::Recover {
                task_id,
                allocation_id,
                agent_id,
            } => RuntimeCommand::RevokeAllocation {
                task_id,
                allocation_id,
                agent_id,
            },
            TasksAction::Transfer { task_id, host, cwd } => {
                RuntimeCommand::TransferTask { task_id, host, cwd }
            }
            TasksAction::Waits { stale } => {
                let waits = owner_waits(client, stale).await?;
                if arguments.json {
                    println!("{}", serde_json::to_string(&waits)?);
                } else {
                    println!(
                        "{}",
                        agent_cli::task_graph_view::format_owner_waits(&waits, SystemTime::now())
                    );
                }
                return Ok(());
            }
            TasksAction::Dismiss {
                task_ids,
                stale,
                reason,
            } => {
                let waits: Vec<OwnerWaitRef> = if stale {
                    owner_waits(client, true)
                        .await?
                        .into_iter()
                        .filter_map(|item| {
                            Some(OwnerWaitRef {
                                task_id: item.task_id?,
                                since: Some(item.owner_wait?.since),
                            })
                        })
                        .collect()
                } else {
                    task_ids
                        .into_iter()
                        .map(|task_id| OwnerWaitRef {
                            task_id,
                            since: None,
                        })
                        .collect()
                };
                if waits.is_empty() {
                    return display(
                        &RuntimeEventKind::OwnerWaitsDismissed {
                            results: Vec::new(),
                        },
                        arguments.json,
                    );
                }
                RuntimeCommand::DismissOwnerWaits {
                    waits,
                    reason,
                    origin: cli_origin(),
                    sender_conversation_id: task_message_sender()?,
                }
            }
        },
        Action::Import { command } => match command {
            ImportAction::Codex {
                hosts,
                embedding_host,
            } => RuntimeCommand::ImportCodex {
                hosts,
                embedding_host,
            },
            ImportAction::ChatGpt { .. } => {
                bail!("ChatGPT exports are checked locally before import")
            }
            ImportAction::Status => RuntimeCommand::ImportStatus,
            ImportAction::RetryIndex => RuntimeCommand::RetryHistoryIndex,
        },
        Action::History { command } => match command {
            HistoryAction::Search { query, limit, mode } => {
                RuntimeCommand::SearchHistory { query, limit, mode }
            }
            HistoryAction::Read {
                conversation_id,
                cursor,
            } => RuntimeCommand::ReadConversation {
                conversation_id,
                cursor,
            },
            HistoryAction::Open {
                conversation_id,
                host,
            } => RuntimeCommand::OpenConversation {
                conversation_id,
                host,
            },
            HistoryAction::Classify {
                conversation_id,
                entry_ids,
                classification,
            } => RuntimeCommand::AnnotateTranscript {
                conversation_id,
                entries: entry_ids
                    .into_iter()
                    .map(|entry_id| TranscriptAnnotation {
                        entry_id,
                        classification,
                    })
                    .collect(),
            },
        },
        Action::RunTask {
            task_id,
            agent_id,
            allocation_id,
            selection,
        } => RuntimeCommand::RunTask {
            task_id,
            agent_id,
            allocation_id,
            binding: local_worker_binding(
                &rex,
                &terminal,
                &RexPane::from_env()?.context("Task worker has no assigned Rex pane")?,
            )
            .await?,
            instructions: instructions::project(&cwd)?,
            model: selection.resolve(&environment(client).await?.model)?,
            cwd: cwd.to_string_lossy().into_owned(),
            interactive: Some(true),
        },
        Action::Chat {
            prompt: Some(input),
            sidechat,
            conversation,
            selection,
        } => {
            let model = selected_model(selection, client).await?;
            let resolved_sidechat = match sidechat {
                Some(target) => Some(chat_view::resolve_sidechat(client, &target).await?),
                None => None,
            };
            let resolved_conversation = match conversation {
                Some(target) => Some(
                    conversation_settings(client, None, Some(target), None, false)
                        .await?
                        .conversation_id,
                ),
                None => None,
            };
            let resume = program_resume_token.and_then(|token| {
                Some(TuiResume::new(
                    token,
                    build_program_resume_scope(
                        &raw_args,
                        &cwd,
                        env::var("AGENT_COORDINATOR").ok(),
                    )?,
                ))
            });
            if let Some(command) = ChatCommand::parse(&input) {
                let command = command?;
                match command {
                    ChatCommand::Help => {
                        println!("{}", agent_cli::tui::help_text());
                        return Ok(());
                    }
                    ChatCommand::Exit => return Ok(()),
                    ChatCommand::Resume { query } if use_tui(&arguments) => {
                        return chat_tui(
                            &arguments,
                            client,
                            &cwd,
                            ChatStart {
                                model,
                                prompt: Some(format!("/resume {}", query.join(" "))),
                                sidechat: None,
                                conversation: None,
                                resume,
                            },
                        )
                        .await;
                    }
                    ChatCommand::Sidechat { target } if use_tui(&arguments) => {
                        let resolved = match target {
                            Some(slug_or_id) => {
                                Some(chat_view::resolve_sidechat(client, &slug_or_id).await?)
                            }
                            None => None,
                        };
                        return chat_tui(
                            &arguments,
                            client,
                            &cwd,
                            ChatStart {
                                model,
                                prompt: resolved.is_none().then(|| "/sidechat".into()),
                                sidechat: resolved,
                                conversation: None,
                                resume,
                            },
                        )
                        .await;
                    }
                    ChatCommand::Main => {
                        if use_tui(&arguments) {
                            return chat_tui(
                                &arguments,
                                client,
                                &cwd,
                                ChatStart {
                                    model,
                                    prompt: None,
                                    sidechat: None,
                                    conversation: None,
                                    resume,
                                },
                            )
                            .await;
                        }
                        return Ok(());
                    }
                    ChatCommand::History => {
                        let history_command = match (resolved_sidechat, resolved_conversation) {
                            (Some(sc), _) => RuntimeCommand::ReadConversation {
                                conversation_id: sc.conversation_id,
                                cursor: None,
                            },
                            (None, Some(conversation_id)) => RuntimeCommand::ReadConversation {
                                conversation_id,
                                cursor: None,
                            },
                            (None, None) => RuntimeCommand::ReadHistory {
                                task_id: None,
                                agent_id: None,
                                cursor: None,
                            },
                        };
                        return request(&arguments, client, history_command)
                            .await
                            .map(|_| ());
                    }
                    ChatCommand::Feedback { .. } => {}
                    command => {
                        let target_conversation_id = resolved_sidechat
                            .as_ref()
                            .map(|sc| sc.conversation_id.clone())
                            .or(resolved_conversation.clone());
                        if !matches!(
                            command,
                            ChatCommand::Machines
                                | ChatCommand::Worktrees
                                | ChatCommand::Sidechat { .. }
                                | ChatCommand::Resume { .. }
                        ) && let Some(model) = model
                        {
                            conversation_settings(
                                client,
                                None,
                                target_conversation_id.clone(),
                                Some(ConversationChange::SetSelection { model }),
                                false,
                            )
                            .await?;
                        }
                        return local_command_plain(
                            client,
                            &command,
                            None,
                            target_conversation_id,
                            &cwd,
                            arguments.json,
                        )
                        .await;
                    }
                }
            }
            if use_tui(&arguments) {
                return chat_tui(
                    &arguments,
                    client,
                    &cwd,
                    ChatStart {
                        model,
                        prompt: Some(input),
                        sidechat: resolved_sidechat,
                        conversation: resolved_conversation,
                        resume,
                    },
                )
                .await;
            }
            if let Some(resolved) = resolved_sidechat {
                if let Some(model) = model {
                    let settings = conversation_settings(
                        client,
                        None,
                        Some(resolved.conversation_id.clone()),
                        Some(ConversationChange::SetSelection { model }),
                        false,
                    )
                    .await?;
                    if arguments.json {
                        display(&RuntimeEventKind::ConversationSettings { settings }, true)?;
                    }
                }
                let context = main_input_context(&rex, &cwd).await?;
                RuntimeCommand::SidechatInput {
                    origin: cli_origin(),
                    conversation_id: resolved.conversation_id,
                    input_id: uuid::Uuid::new_v4().to_string(),
                    input,
                    mode: InputMode::FollowUp,
                    context: Some(context),
                    attachments: None,
                    reply_to: None,
                }
            } else if let Some(conversation_id) = resolved_conversation {
                if let Some(model) = model {
                    let settings = conversation_settings(
                        client,
                        None,
                        Some(conversation_id.clone()),
                        Some(ConversationChange::SetSelection { model }),
                        false,
                    )
                    .await?;
                    if arguments.json {
                        display(&RuntimeEventKind::ConversationSettings { settings }, true)?;
                    }
                }
                let context = main_input_context(&rex, &cwd).await?;
                RuntimeCommand::ConversationInput {
                    origin: cli_origin(),
                    conversation_id,
                    input_id: uuid::Uuid::new_v4().to_string(),
                    input,
                    attachments: None,
                    mode: InputMode::FollowUp,
                    context: Some(context),
                    reply_to: None,
                }
            } else {
                chat_command(&rex, &terminal, input, model, &cwd).await?
            }
        }
        Action::Chat {
            prompt: None,
            sidechat,
            conversation,
            selection,
        } => {
            enum PlainTarget {
                Main,
                Sidechat(SidechatSummary),
                Conversation(String),
            }
            impl PlainTarget {
                fn conversation_id(&self) -> Option<String> {
                    match self {
                        Self::Main => None,
                        Self::Sidechat(sc) => Some(sc.conversation_id.clone()),
                        Self::Conversation(id) => Some(id.clone()),
                    }
                }
                fn prompt(&self) -> String {
                    match self {
                        Self::Main => "Beep Boop> ".into(),
                        Self::Sidechat(sc) => format!("Beep Boop [{}]> ", sc.slug),
                        Self::Conversation(id) => format!("Beep Boop [{id}]> "),
                    }
                }
            }
            let model = selected_model(selection, client).await?;
            let resolved_sidechat = match sidechat {
                Some(target) => Some(chat_view::resolve_sidechat(client, &target).await?),
                None => None,
            };
            let resolved_conversation = match conversation {
                Some(target) => Some(
                    conversation_settings(client, None, Some(target), None, false)
                        .await?
                        .conversation_id,
                ),
                None => None,
            };
            if use_tui(&arguments) {
                let resume = program_resume_token.and_then(|token| {
                    Some(TuiResume::new(
                        token,
                        build_program_resume_scope(
                            &raw_args,
                            &cwd,
                            env::var("AGENT_COORDINATOR").ok(),
                        )?,
                    ))
                });
                return chat_tui(
                    &arguments,
                    client,
                    &cwd,
                    ChatStart {
                        model,
                        prompt: None,
                        sidechat: resolved_sidechat,
                        conversation: resolved_conversation,
                        resume,
                    },
                )
                .await;
            }
            let mut plain_target = match (resolved_sidechat, resolved_conversation) {
                (Some(sc), _) => PlainTarget::Sidechat(sc),
                (None, Some(id)) => PlainTarget::Conversation(id),
                (None, None) => PlainTarget::Main,
            };
            let had_model = model.is_some();
            let applied = conversation_settings(
                client,
                None,
                plain_target.conversation_id(),
                model.map(|model| ConversationChange::SetSelection { model }),
                false,
            )
            .await?;
            if arguments.json && had_model && !matches!(plain_target, PlainTarget::Main) {
                display(
                    &RuntimeEventKind::ConversationSettings { settings: applied },
                    true,
                )?;
            }
            let model: Option<ModelSelection> = None;
            let mut _watch = if matches!(plain_target, PlainTarget::Main) {
                Some(watch(client, arguments.json).await?)
            } else {
                None
            };
            let mut history_cursor = match &plain_target {
                PlainTarget::Main => {
                    request(
                        &arguments,
                        client,
                        RuntimeCommand::ReadHistory {
                            task_id: None,
                            agent_id: None,
                            cursor: None,
                        },
                    )
                    .await?
                }
                PlainTarget::Sidechat(sc) => {
                    request(
                        &arguments,
                        client,
                        RuntimeCommand::ReadConversation {
                            conversation_id: sc.conversation_id.clone(),
                            cursor: None,
                        },
                    )
                    .await?
                }
                PlainTarget::Conversation(id) => {
                    request(
                        &arguments,
                        client,
                        RuntimeCommand::ReadConversation {
                            conversation_id: id.clone(),
                            cursor: None,
                        },
                    )
                    .await?
                }
            };
            let mut input = BufReader::new(tokio::io::stdin()).lines();
            let mut feedback = tokio::task::JoinSet::new();
            let result = async {
                loop {
                    if !arguments.json && std::io::stdin().is_terminal() {
                        let mut stdout = tokio::io::stdout();
                        stdout.write_all(plain_target.prompt().as_bytes()).await?;
                        stdout.flush().await?;
                    }
                    let Some(line) = input.next_line().await? else {
                        return Ok(());
                    };
                    let local = ChatCommand::parse(&line);
                    if let Some(command) = local {
                        match command {
                            Err(error) => {
                                let text = error.to_string();
                                emit_failure_or_stderr(
                                    agent_cli::protocol::ErrorCode::InvalidRequest,
                                    &text,
                                    &text,
                                    arguments.json,
                                );
                                continue;
                            }
                            Ok(ChatCommand::Help) => {
                                println!("{}", agent_cli::tui::help_text());
                                continue;
                            }
                            Ok(ChatCommand::Exit) => return Ok(()),
                            Ok(ChatCommand::Sidechat {
                                target: Some(wanted),
                            }) => {
                                match chat_view::resolve_sidechat(client, &wanted).await {
                                    Ok(sc) => {
                                        if !arguments.json {
                                            println!(
                                                "Switched to side chat {} ({}).",
                                                agent_cli::sidechats::sanitize_terminal_text(
                                                    &sc.title
                                                ),
                                                agent_cli::sidechats::sanitize_terminal_text(
                                                    &sc.slug
                                                ),
                                            );
                                        }
                                        history_cursor = request(
                                            &arguments,
                                            client,
                                            RuntimeCommand::ReadConversation {
                                                conversation_id: sc.conversation_id.clone(),
                                                cursor: None,
                                            },
                                        )
                                        .await?;
                                        plain_target = PlainTarget::Sidechat(sc);
                                    }
                                    Err(error) => {
                                        let (code, message) = json_error(&error);
                                        emit_failure_or_stderr(
                                            code,
                                            message,
                                            &format!("Local command failed: {error}"),
                                            arguments.json,
                                        );
                                    }
                                }
                                continue;
                            }
                            Ok(ChatCommand::Main) => {
                                if matches!(plain_target, PlainTarget::Main) {
                                    if !arguments.json {
                                        println!("Already on the Main conversation.");
                                    }
                                } else {
                                    if _watch.is_none() {
                                        _watch = Some(watch(client, arguments.json).await?);
                                    }
                                    if !arguments.json {
                                        println!("Switched to the Main conversation.");
                                    }
                                    plain_target = PlainTarget::Main;
                                    history_cursor = request(
                                        &arguments,
                                        client,
                                        RuntimeCommand::ReadHistory {
                                            task_id: None,
                                            agent_id: None,
                                            cursor: None,
                                        },
                                    )
                                    .await?;
                                }
                                continue;
                            }
                            Ok(ChatCommand::History | ChatCommand::Feedback { .. }) => {}
                            Ok(command) => {
                                if let Err(error) = local_command_plain(
                                    client,
                                    &command,
                                    None,
                                    plain_target.conversation_id(),
                                    &cwd,
                                    arguments.json,
                                )
                                .await
                                {
                                    let (code, message) = json_error(&error);
                                    emit_failure_or_stderr(
                                        code,
                                        message,
                                        &format!("Local command failed: {error}"),
                                        arguments.json,
                                    );
                                }
                                continue;
                            }
                        }
                    }
                    if line.trim() == "/exit" {
                        return Ok(());
                    }
                    if let Some(description) = agent_cli::feedback::command(&line) {
                        let config = config.clone();
                        let coordinator = coordinator.clone();
                        let script = script.clone();
                        let directory = directory.clone();
                        let rex = rex.clone();
                        let terminal = terminal.clone();
                        let cwd = cwd.to_string_lossy().into_owned();
                        let model = model.clone();
                        let description = description.to_owned();
                        let json = arguments.json;
                        while feedback.try_join_next().is_some() {}
                        feedback.spawn(async move {
                            let client = ClientContext {
                                config: &config,
                                coordinator: coordinator.as_deref(),
                                script: &script,
                                directory: &directory,
                                rex: &rex,
                                terminal: &terminal,
                            };
                            let captured = async {
                                let context =
                                    feedback_context(&rex, &terminal, cwd, model, None).await?;
                                exchange(client, context.command(description)).await
                            }
                            .await;
                            match captured {
                                Ok(events) => {
                                    for event in events {
                                        if let Err(error) = display(&event, json) {
                                            eprintln!(
                                                "Feedback receipt could not be displayed: {error}"
                                            );
                                        }
                                    }
                                }
                                Err(error) => {
                                    let (code, message) = json_error(&error);
                                    emit_failure_or_stderr(
                                        code,
                                        message,
                                        &format!("Feedback could not start: {error}"),
                                        json,
                                    );
                                }
                            }
                        });
                        continue;
                    }
                    if line.trim() == "/history" {
                        if history_cursor.is_none() {
                            if !arguments.json {
                                println!("No older history.");
                            }
                        } else {
                            let history_command = match &plain_target {
                                PlainTarget::Main => RuntimeCommand::ReadHistory {
                                    task_id: None,
                                    agent_id: None,
                                    cursor: history_cursor,
                                },
                                PlainTarget::Sidechat(sc) => RuntimeCommand::ReadConversation {
                                    conversation_id: sc.conversation_id.clone(),
                                    cursor: history_cursor,
                                },
                                PlainTarget::Conversation(id) => RuntimeCommand::ReadConversation {
                                    conversation_id: id.clone(),
                                    cursor: history_cursor,
                                },
                            };
                            history_cursor = request(&arguments, client, history_command).await?;
                        }
                        continue;
                    }
                    if !line.trim().is_empty() {
                        match &plain_target {
                            PlainTarget::Main => {
                                let command =
                                    chat_command(&rex, &terminal, line, model.clone(), &cwd)
                                        .await?;
                                request_presented(
                                    &arguments,
                                    client,
                                    command,
                                    None,
                                    PlainNoticeRoute::Watch,
                                    None,
                                )
                                .await?;
                            }
                            PlainTarget::Sidechat(sc) => {
                                let context = main_input_context(&rex, &cwd).await?;
                                let command = RuntimeCommand::SidechatInput {
                                    origin: cli_origin(),
                                    conversation_id: sc.conversation_id.clone(),
                                    input_id: uuid::Uuid::new_v4().to_string(),
                                    input: line,
                                    mode: InputMode::FollowUp,
                                    context: Some(context),
                                    attachments: None,
                                    reply_to: None,
                                };
                                request_presented(
                                    &arguments,
                                    client,
                                    command,
                                    None,
                                    PlainNoticeRoute::Direct,
                                    None,
                                )
                                .await?;
                            }
                            PlainTarget::Conversation(id) => {
                                let context = main_input_context(&rex, &cwd).await?;
                                let command = RuntimeCommand::ConversationInput {
                                    origin: cli_origin(),
                                    conversation_id: id.clone(),
                                    input_id: uuid::Uuid::new_v4().to_string(),
                                    input: line,
                                    attachments: None,
                                    mode: InputMode::FollowUp,
                                    context: Some(context),
                                    reply_to: None,
                                };
                                request_presented(
                                    &arguments,
                                    client,
                                    command,
                                    None,
                                    PlainNoticeRoute::Direct,
                                    None,
                                )
                                .await?;
                            }
                        }
                    }
                }
            }
            .await;
            finish_controls(&mut feedback).await;
            return result;
        }
        _ => bail!("Unsupported client command"),
    };
    if use_tui(&arguments)
        && let RuntimeCommand::RunTask {
            model,
            cwd,
            task_id,
            agent_id,
            allocation_id,
            ..
        } = &command
    {
        let owner = UiRecoveryOwner::Task {
            task_id: task_id.clone(),
            agent_id: agent_id.clone(),
            allocation_id: allocation_id.clone(),
        };
        let mut signals = EndSignals::listen()?;
        let (handle, inputs, guard) = Tui::start(TuiInfo {
            title: "Connecting to task".into(),
            model: Some(model.clone()),
            cwd: cwd.clone(),
        })?;
        let mut ui = UiSession::new(handle, inputs);
        ui.initial_replay = Some(ui.handle.begin_history_replay()?);
        // A release ends the request without a failure. Only a terminal that
        // holds nothing ends with it. Any other terminal attaches again, and
        // the coordinator starts a new grace for it.
        let attached = async {
            loop {
                let attached = Instant::now();
                let result = request_with_ui(&arguments, client, command.clone(), &mut ui)
                    .await
                    .map(|_| ());
                let released =
                    result.is_ok() && !ui.exit_requested && attached.elapsed() >= SOONEST_RELEASE;
                if !released
                    || ui
                        .idle_at_release(task_id, agent_id.as_ref())
                        .await
                        .unwrap_or(true)
                {
                    break result;
                }
                ui.orphan_submitted();
            }
        };
        let (result, end) = tokio::select! {
            result = attached => (result, TerminalEnd::Own),
            signal = signals.next() => (
                Err(anyhow::anyhow!("{signal} ended this terminal")),
                TerminalEnd::Signal,
            ),
        };
        let unasked = result.is_err() || !ui.exit_requested;
        let (kept, end) = if unasked {
            let (draft, end) =
                interface_answer(ui.handle.stop_with_draft(), end, signals.next()).await;
            (
                preserve_ui_recovery(&directory, owner.clone(), &mut ui, draft),
                end,
            )
        } else {
            (preserve_orphaned(&directory, owner.clone(), &ui), end)
        };
        ui.close_view().await;
        finish_controls(&mut ui.controls).await;
        let (stopped, end) = interface_answer(guard.stop(), end, signals.next()).await;
        // The runtime would wait for the thread of an interface that never
        // stops. Nothing is left to show on its terminal.
        let Some(stopped) = stopped else {
            std::process::exit(1);
        };
        let kept = match kept {
            KeptInput::Nothing if unasked && end == TerminalEnd::Own => {
                let Some(text) = typed_after_last_read() else {
                    // The runtime's teardown takes milliseconds, and a key
                    // that arrives in them is lost with the pane. The view,
                    // its connections and their children have stopped, the
                    // interface restored the terminal, and exit flushes stdout.
                    if let Err(error) = result.and(stopped) {
                        eprintln!("Error: {error:?}");
                        std::process::exit(1);
                    }
                    std::process::exit(0);
                };
                let late = UiRecovery {
                    owner,
                    draft: ComposerInput {
                        text,
                        ..Default::default()
                    },
                    queued_inputs: Vec::new(),
                };
                save_recoveries(&directory, vec![late], None)
            }
            kept => kept,
        };
        tokio::select! {
            biased;
            () = present_kept_input(
                kept,
                end,
                std::io::stderr(),
                BufReader::new(tokio::io::stdin()),
            ) => {}
            // Tokio cannot cancel its read of stdin, and the runtime would
            // wait for that read before the process exits.
            _ = signals.next() => std::process::exit(1),
        }
        return result.and(stopped);
    }
    request(&arguments, client, command).await.map(|_| ())
}

async fn watch(client: ClientContext<'_>, json: bool) -> Result<WatchGuard> {
    let mut wire = connection(client, false).await?;
    write_command(&mut *wire.writer, &RuntimeCommand::Watch).await?;
    Ok(WatchGuard(tokio::spawn(async move {
        let _writer = wire.writer;
        let _child = wire.child;
        let mut reader = FrameReader::new(BufReader::new(wire.reader));
        while let Ok(Some(frame)) = reader.next_frame().await {
            let Ok(event) = decode_coordinator_event(&frame) else {
                break;
            };
            if matches!(event, RuntimeEventKind::Notice { .. }) && display(&event, json).is_err() {
                break;
            }
        }
        eprintln!("Live updates disconnected; saved work is retained.");
    })))
}

const WORK_WATCH_FIRST_PAUSE: Duration = Duration::from_secs(1);
const WORK_WATCH_PAUSE_BOUND: Duration = Duration::from_secs(30);

enum WorkWatchUpdate {
    Graph(agent_cli::protocol::TaskGraphSnapshot),
    Stream(WorkStream),
    Notice(String),
}

fn watch_task_graph(client: ClientContext<'_>, tui: TuiHandle) -> WatchGuard {
    let client = OwnedClient::new(client);
    WatchGuard(tokio::spawn(async move {
        let _ = keep_task_graph_watch(
            || connection(client.context(), false),
            sleep,
            |update| match update {
                WorkWatchUpdate::Graph(graph) => tui.event(RuntimeEventKind::TaskGraph { graph }),
                WorkWatchUpdate::Stream(stream) => tui.work_stream(stream),
                WorkWatchUpdate::Notice(text) => tui.notice(text),
            },
        )
        .await;
    }))
}

async fn keep_task_graph_watch<Opening, Pausing>(
    mut open: impl FnMut() -> Opening,
    mut pause: impl FnMut(Duration) -> Pausing,
    mut show: impl FnMut(WorkWatchUpdate) -> Result<()>,
) -> Result<()>
where
    Opening: Future<Output = Result<Wire>>,
    Pausing: Future<Output = ()>,
{
    let mut wait = WORK_WATCH_FIRST_PAUSE;
    let mut told = None;
    loop {
        let mut answered = false;
        let (stream, reason) = match open().await {
            Ok(wire) => {
                read_task_graph_watch(wire, |graph| {
                    answered = true;
                    show(WorkWatchUpdate::Graph(graph))
                })
                .await?
            }
            Err(error) => (
                WorkStream::Lost,
                Some(format!("Live active work updates unavailable: {error}")),
            ),
        };
        if answered {
            wait = WORK_WATCH_FIRST_PAUSE;
            told = None;
        }
        show(WorkWatchUpdate::Stream(stream))?;
        if let Some(text) = &reason
            && told.as_ref() != Some(text)
        {
            show(WorkWatchUpdate::Notice(text.clone()))?;
            told = reason;
        }
        pause(wait).await;
        wait = (wait * 2).min(WORK_WATCH_PAUSE_BOUND);
    }
}

async fn read_task_graph_watch(
    mut wire: Wire,
    mut graph: impl FnMut(agent_cli::protocol::TaskGraphSnapshot) -> Result<()>,
) -> Result<(WorkStream, Option<String>)> {
    let lost = |reason: String| Ok((WorkStream::Lost, Some(reason)));
    if let Err(error) = write_command(
        &mut *wire.writer,
        &RuntimeCommand::WatchTaskGraph {
            graph_version: None,
        },
    )
    .await
    {
        return lost(format!("Live active work updates unavailable: {error}"));
    }
    let mut reader = FrameReader::new(BufReader::new(wire.reader));
    let mut unanswered = true;
    loop {
        let frame = match reader.next_frame().await {
            Ok(Some(frame)) => frame,
            Ok(None) if unanswered => return Ok((WorkStream::Unreported, None)),
            Ok(None) => return Ok((WorkStream::Lost, None)),
            Err(error) => return lost(format!("Active work stream interrupted: {error}")),
        };
        unanswered = false;
        match decode_coordinator_event(&frame) {
            Ok(RuntimeEventKind::TaskGraph { graph: snapshot }) => graph(snapshot)?,
            Ok(RuntimeEventKind::Failure { message, .. }) => {
                return lost(format!("Active work updates unavailable: {message}"));
            }
            Ok(RuntimeEventKind::Done) => return Ok((WorkStream::Lost, None)),
            Ok(_) => {}
            Err(error) => return lost(format!("Active work stream decode failed: {error}")),
        }
    }
}

fn use_tui(arguments: &Arguments) -> bool {
    !arguments.json
        && !arguments.no_tui
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
}

/// Global value-taking flags that define which coordinator, profile, or server
/// a resumed `beep-boop chat` session must connect to. Kept verbatim (original
/// order, `--flag=value` vs `--flag value` form, and raw path string) so Rex's
/// `resume.trust.*.flags` verifier matches `/proc/<pid>/cmdline`.
const PROGRAM_RESUME_KEEP_FLAGS: &[&str] = &[
    "--coordinator",
    "--config",
    "--state-dir",
    "--instructions",
    "--runtime",
    "--rex-server",
];

/// Value-taking flags excluded from the resume command whose values must still
/// be skipped while scanning raw argv (so e.g. `--sidechat --config` is not
/// misread as a `--config` flag).
const PROGRAM_RESUME_DROP_VALUE_FLAGS: &[&str] = &[
    "--sidechat",
    "--conversation",
    "--provider",
    "--model",
    "--reasoning",
];

fn os_str_has_flag_eq_prefix(arg: &std::ffi::OsStr, flag: &str) -> bool {
    let bytes = arg.as_encoded_bytes();
    let prefix = flag.as_bytes();
    bytes.len() > prefix.len() && bytes.starts_with(prefix) && bytes[prefix.len()] == b'='
}

fn build_program_resume_scope(
    raw_args: &[std::ffi::OsString],
    cwd: &Path,
    env_coordinator: Option<String>,
) -> Option<ProgramResumeScope> {
    let abs_cwd = std::path::absolute(cwd).ok()?;
    let cwd_utf8 = abs_cwd.to_str()?.to_owned();
    let mut scope_args = Vec::new();
    let mut has_cli_coordinator = false;
    let mut index = 1;
    while let Some(arg) = raw_args.get(index) {
        if arg == std::ffi::OsStr::new("--") {
            break;
        }
        if let Some(&flag) = PROGRAM_RESUME_KEEP_FLAGS
            .iter()
            .find(|flag| arg == std::ffi::OsStr::new(flag))
        {
            let value = raw_args.get(index + 1)?.to_str()?;
            if flag == "--coordinator" {
                has_cli_coordinator = true;
            }
            scope_args.push(flag.to_owned());
            scope_args.push(value.to_owned());
            index += 2;
            continue;
        }
        if let Some(&flag) = PROGRAM_RESUME_KEEP_FLAGS
            .iter()
            .find(|flag| os_str_has_flag_eq_prefix(arg, flag))
        {
            let token = arg.to_str()?;
            if flag == "--coordinator" {
                has_cli_coordinator = true;
            }
            scope_args.push(token.to_owned());
            index += 1;
            continue;
        }
        if PROGRAM_RESUME_DROP_VALUE_FLAGS
            .iter()
            .any(|flag| arg == std::ffi::OsStr::new(flag))
        {
            index += 2;
            continue;
        }
        if PROGRAM_RESUME_DROP_VALUE_FLAGS
            .iter()
            .any(|flag| os_str_has_flag_eq_prefix(arg, flag))
        {
            index += 1;
            continue;
        }
        index += 1;
    }
    // Repeat `--coordinator` when provided via `AGENT_COORDINATOR`, because a
    // terminal resumes the command without the original shell environment.
    if !has_cli_coordinator
        && let Some(coordinator) = env_coordinator.filter(|value| !value.is_empty())
    {
        scope_args.push("--coordinator".into());
        scope_args.push(coordinator);
    }
    Some(ProgramResumeScope {
        cwd: Some(cwd_utf8),
        scope_args,
    })
}

struct ChatStart {
    model: Option<ModelSelection>,
    prompt: Option<String>,
    sidechat: Option<SidechatSummary>,
    conversation: Option<String>,
    resume: Option<TuiResume>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum UiRecoveryOwner {
    Main,
    Conversation {
        conversation_id: String,
    },
    Task {
        task_id: TaskId,
        agent_id: Option<String>,
        allocation_id: String,
    },
}
#[derive(serde::Serialize, serde::Deserialize)]
struct UiRecovery {
    owner: UiRecoveryOwner,
    draft: ComposerInput,
    queued_inputs: Vec<QueuedInput>,
}

impl UiRecovery {
    fn is_empty(&self) -> bool {
        self.draft.is_empty() && self.queued_inputs.is_empty()
    }
    /// Every input the recovery holds, as one text to show when no file took it.
    fn into_unsent(self) -> ComposerInput {
        let mut input = ComposerInput::default();
        for queued in self.queued_inputs {
            input.append(queued.input);
        }
        input.append(self.draft);
        input
    }
}

/// The signals that ask a task terminal to end.
struct EndSignals {
    terminate: Signal,
    hangup: Signal,
}

impl EndSignals {
    fn listen() -> Result<Self> {
        Ok(Self {
            terminate: signal(SignalKind::terminate())?,
            hangup: signal(SignalKind::hangup())?,
        })
    }
    async fn next(&mut self) -> &'static str {
        tokio::select! {
            _ = self.terminate.recv() => "SIGTERM",
            _ = self.hangup.recv() => "SIGHUP",
        }
    }
}

/// Who ended a task terminal. Rex closes the pane when `run-task` exits, so a
/// terminal that ended by itself waits for Enter while it shows what it kept.
/// A signal asks the terminal to end, so it waits only while it shows input
/// that it could not save.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TerminalEnd {
    Own,
    Signal,
}

struct UnsavedInput {
    input: ComposerInput,
    error: anyhow::Error,
}

/// What a task terminal kept of your unsent input when it ended.
enum KeptInput {
    Nothing,
    /// The recovery files that hold it, at least one.
    Saved(Vec<PathBuf>),
    Unsaved(UnsavedInput),
}

/// The shortest grace the coordinator's config allows. A request that ends
/// sooner was not released, and attaching again could repeat without end.
const SOONEST_RELEASE: Duration =
    Duration::from_secs(*config::OBSERVER_RELEASE_SECONDS.start() as u64);

/// How long a task terminal that a signal ended waits for its interface.
const INTERFACE_ANSWER_WAIT: Duration = Duration::from_secs(1);

/// Waits for the interface of an ending task terminal, and tells who ended
/// the terminal by then. A terminal that ended by itself is live, so its
/// interface answers, however slow a draw is. The wait has no limit, because
/// the composer is lost without the answer. After a signal the terminal may
/// be gone, and an interface without its terminal never answers. So once
/// `signal` arrives the wait ends after `INTERFACE_ANSWER_WAIT`, with no
/// answer, and the end is the signal's.
async fn interface_answer<T>(
    answer: impl Future<Output = T>,
    end: TerminalEnd,
    signal: impl Future,
) -> (Option<T>, TerminalEnd) {
    let mut answer = std::pin::pin!(answer);
    if end == TerminalEnd::Own {
        tokio::select! {
            biased;
            answer = &mut answer => return (Some(answer), TerminalEnd::Own),
            _ = signal => {}
        }
    }
    let answer = timeout(INTERFACE_ANSWER_WAIT, answer).await.ok();
    (answer, TerminalEnd::Signal)
}

/// Saves what a task terminal still holds when it ends without being asked
/// to. `draft` is the stopped interface's answer for the composer. The
/// composer and the inputs its request never read belong to the conversation
/// in view, which is the task unless the terminal switched.
fn preserve_ui_recovery(
    directory: &Path,
    owner: UiRecoveryOwner,
    ui: &mut UiSession,
    draft: Option<Result<ComposerInput>>,
) -> KeptInput {
    let (shown, mut failure) = match draft.context("The terminal interface did not answer") {
        Ok(Ok(draft)) => (draft, None),
        Ok(Err(error)) | Err(error) => (ComposerInput::default(), Some(error)),
    };
    let in_view = (shown, unread_submissions(&mut ui.inputs));
    let (of_task, of_selected) = if ui.selected.is_none() {
        (in_view, Default::default())
    } else {
        (Default::default(), in_view)
    };
    let mut recoveries = vec![UiRecovery {
        owner,
        draft: of_task.0,
        queued_inputs: ui.unplaced_inputs(of_task.1),
    }];
    match observed_recoveries(ui, of_selected.0, of_selected.1) {
        Ok(elsewhere) => recoveries.extend(elsewhere),
        Err(error) => failure = failure.or(Some(error)),
    }
    save_recoveries(directory, recoveries, failure)
}

/// Saves the orphaned inputs of a task terminal that you quit. A quit discards
/// what the terminal holds, but you sent an orphaned input, so it is kept.
fn preserve_orphaned(directory: &Path, owner: UiRecoveryOwner, ui: &UiSession) -> KeptInput {
    let orphaned = UiRecovery {
        owner,
        draft: ComposerInput::default(),
        queued_inputs: ui.orphaned_inputs(),
    };
    save_recoveries(directory, vec![orphaned], None)
}

/// Writes one file for each recovery that holds input. A `failure` to collect
/// part of the input does not stop the save of the rest. The terminal shows
/// that failure only when it saved nothing.
fn save_recoveries(
    directory: &Path,
    mut recoveries: Vec<UiRecovery>,
    failure: Option<anyhow::Error>,
) -> KeptInput {
    recoveries.retain(|recovery| !recovery.is_empty());
    let saved: Result<Vec<PathBuf>> = recoveries
        .iter()
        .map(|recovery| write_ui_recovery(directory, recovery))
        .collect();
    match (saved, failure) {
        (Ok(paths), None) if paths.is_empty() => KeptInput::Nothing,
        (Ok(paths), Some(error)) if paths.is_empty() => KeptInput::Unsaved(UnsavedInput {
            input: ComposerInput::default(),
            error,
        }),
        (Ok(paths), _) => KeptInput::Saved(paths),
        (Err(error), _) => KeptInput::Unsaved(UnsavedInput {
            input: all_unsent(recoveries),
            error,
        }),
    }
}

/// Every input the recoveries hold, as one text to show when no file took them.
fn all_unsent(recoveries: Vec<UiRecovery>) -> ComposerInput {
    let mut input = ComposerInput::default();
    for recovery in recoveries {
        input.append(recovery.into_unsent());
    }
    input
}

async fn submit_queued(
    queued: &mut VecDeque<QueuedInput>,
    submitted: &mut VecDeque<QueuedInput>,
    writer: &mut (dyn AsyncWrite + Unpin + Send),
) -> Result<()> {
    while let Some(input) = queued.pop_front() {
        submitted.push_back(input.clone());
        write_command(
            writer,
            &RuntimeCommand::SubmitInput {
                origin: cli_origin(),
                input_id: input.id,
                input: input.input.text,
                attachments: (!input.input.attachments.is_empty())
                    .then_some(input.input.attachments),
                mode: input.mode,
            },
        )
        .await?;
    }
    Ok(())
}

/// Inputs the task never placed, oldest first. An input leaves `queued` for
/// `submitted` before its write, so a submitted input is older than a queued
/// one, and both are older than an input the request never read. An orphaned
/// input was submitted to an earlier request, so it is the oldest.
fn unplaced_inputs(
    orphaned: &[QueuedInput],
    submitted: &VecDeque<QueuedInput>,
    queued: &VecDeque<QueuedInput>,
    unread: Vec<QueuedInput>,
) -> Vec<QueuedInput> {
    orphaned
        .iter()
        .chain(submitted)
        .chain(queued)
        .cloned()
        .chain(unread)
        .collect()
}

fn unread_submissions(
    inputs: &mut tokio::sync::mpsc::UnboundedReceiver<TuiInput>,
) -> Vec<QueuedInput> {
    let mut unread = Vec::new();
    while let Ok(input) = inputs.try_recv() {
        let (input, mode) = match input {
            TuiInput::Submit(input) => (input, InputMode::Steer),
            TuiInput::Queue(input) => (input, InputMode::FollowUp),
            // The recovery keeps the command as it was typed, so its text still reads as feedback.
            TuiInput::Feedback(mut input) => {
                input.text = format!("/feedback {}", input.text);
                (input, InputMode::Steer)
            }
            _ => continue,
        };
        unread.push(QueuedInput {
            id: uuid::Uuid::new_v4().to_string(),
            input,
            mode,
        });
    }
    unread
}

/// Shows what a task terminal kept, then waits for one line or the end of
/// `keys` while the pane holds something you would lose. A terminal that
/// ended by itself waits whenever it kept something. After a signal the saved
/// files keep the input, so the terminal waits only to show input that it
/// could not save. The stopped interface cleared its program status, so the
/// wait first reports that the terminal is blocked on you. Rex drops that
/// report when the process exits. A failed write to `screen` is ignored,
/// because the terminal may be gone after SIGHUP. A gone terminal also ends
/// the read of `keys` at once.
async fn present_kept_input(
    kept: KeptInput,
    end: TerminalEnd,
    mut screen: impl Write,
    mut keys: impl AsyncBufRead + Unpin,
) {
    let blocked_on = match kept {
        KeptInput::Nothing => return,
        KeptInput::Saved(paths) => {
            for path in paths {
                let _ = writeln!(
                    screen,
                    "Unsent input saved privately to {}. It will not be replayed automatically.",
                    path.display()
                );
            }
            if end == TerminalEnd::Signal {
                return;
            }
            "Unsent input saved. Press Enter to close this terminal."
        }
        KeptInput::Unsaved(unsaved) => {
            let _ = writeln!(
                screen,
                "Could not save your unsent input: {:#}",
                unsaved.error
            );
            if unsaved.input.is_empty() {
                return;
            }
            let _ = writeln!(screen, "\n{}\n", unsaved.input.text);
            let attachments = unsaved.input.attachment_count();
            if attachments > 0 {
                let _ = writeln!(
                    screen,
                    "It also had {attachments} attachments, which are not shown here."
                );
            }
            let _ = writeln!(screen, "Copy it now.");
            "Unsent input could not be saved. Copy it, then press Enter."
        }
    };
    let _ = write!(screen, "{}", blocked_on_user_report(blocked_on));
    let _ = write!(screen, "Press Enter to close this terminal.");
    let _ = keys.read_line(&mut String::new()).await;
}

/// What a person typed into a task terminal after its interface stopped
/// reading keys. A canonical terminal reports only whole lines, so the check
/// reads in non-canonical mode and then restores the terminal's modes.
fn typed_after_last_read() -> Option<String> {
    let stdin = libc::STDIN_FILENO;
    let mut modes = std::mem::MaybeUninit::<libc::termios>::uninit();
    if unsafe { libc::tcgetattr(stdin, modes.as_mut_ptr()) } != 0 {
        return None;
    }
    let modes = unsafe { modes.assume_init() };
    let mut reading = modes;
    reading.c_lflag &= !libc::ICANON;
    reading.c_cc[libc::VMIN] = 0;
    reading.c_cc[libc::VTIME] = 0;
    if unsafe { libc::tcsetattr(stdin, libc::TCSANOW, &reading) } != 0 {
        return None;
    }
    let mut arrived = Vec::new();
    let mut ready = libc::pollfd {
        fd: stdin,
        events: libc::POLLIN,
        revents: 0,
    };
    let mut buffer = [0u8; 4096];
    while unsafe { libc::poll(&mut ready, 1, 0) } > 0 {
        let read = unsafe { libc::read(stdin, buffer.as_mut_ptr().cast(), buffer.len()) };
        let Ok(read @ 1..) = usize::try_from(read) else {
            break;
        };
        arrived.extend_from_slice(&buffer[..read]);
    }
    unsafe { libc::tcsetattr(stdin, libc::TCSANOW, &modes) };
    typed_text(&arrived)
}

/// The text a person typed among the bytes a terminal delivered. Escape
/// sequences are keys a draft cannot hold or the terminal's own replies,
/// such as focus, mouse and cursor reports.
fn typed_text(bytes: &[u8]) -> Option<String> {
    let mut kept = Vec::new();
    let mut rest = bytes;
    while let Some((&byte, after)) = rest.split_first() {
        rest = match (byte, after) {
            (0x1b, [b'[', sequence @ ..]) => sequence
                .iter()
                .position(|byte| (0x40..=0x7e).contains(byte))
                .map_or(&[], |end| &sequence[end + 1..]),
            (0x1b, [b'O', _, sequence @ ..]) => sequence,
            (0x1b, [b']' | b'P' | b'_' | b'^' | b'X', sequence @ ..]) => {
                match sequence.iter().position(|byte| matches!(byte, 0x07 | 0x1b)) {
                    Some(end) if sequence[end] == 0x07 => &sequence[end + 1..],
                    Some(end) => sequence.get(end + 2..).unwrap_or(&[]),
                    None => &[],
                }
            }
            _ => {
                kept.push(byte);
                after
            }
        };
    }
    let mut text = String::new();
    for typed in String::from_utf8_lossy(&kept).chars() {
        match typed {
            '\x7f' | '\x08' => {
                text.pop();
            }
            '\r' | '\n' => text.push('\n'),
            '\t' => text.push('\t'),
            typed if !typed.is_control() => text.push(typed),
            _ => {}
        }
    }
    (!text.trim().is_empty()).then_some(text)
}

fn preserve_observed_recovery(
    directory: &Path,
    ui: &UiSession,
    draft: Option<Result<ComposerInput>>,
) -> Result<Vec<PathBuf>> {
    let (shown, draft_error) = match draft {
        Some(Ok(draft)) => (draft, None),
        Some(Err(error)) => (ComposerInput::default(), Some(error)),
        None => (
            ComposerInput::default(),
            Some(anyhow::anyhow!("The terminal interface did not answer")),
        ),
    };
    let saved = observed_recoveries(ui, shown, Vec::new())?
        .iter()
        .map(|recovery| write_ui_recovery(directory, recovery))
        .collect::<Result<Vec<_>>>()?;
    if let Some(error) = draft_error {
        for path in &saved {
            eprintln!(
                "Pending input saved privately to {}. It will not be replayed automatically.",
                path.display()
            );
        }
        return Err(error);
    }
    Ok(saved)
}

/// The unsent input of each conversation a terminal viewed. `shown` is the
/// composer and `unread` the inputs nothing read yet. Both belong to the
/// conversation in view.
fn observed_recoveries(
    ui: &UiSession,
    shown: ComposerInput,
    unread: Vec<QueuedInput>,
) -> Result<Vec<UiRecovery>> {
    let mut drafts = ui.drafts.clone();
    let mut queued = HashMap::<String, Vec<QueuedInput>>::new();
    for input in &ui.pending_admissions {
        if input.retained()? {
            queued
                .entry(input.conversation_id.clone())
                .or_default()
                .push(QueuedInput {
                    id: input.id.clone(),
                    input: input.input()?,
                    mode: input.mode,
                });
        }
    }
    if let Some(id) = &ui.conversation_id {
        drafts.insert(id.clone(), shown);
        queued.entry(id.clone()).or_default().extend(unread);
    }
    for id in queued.keys() {
        drafts.entry(id.clone()).or_default();
    }
    Ok(drafts
        .into_iter()
        .map(|(conversation_id, draft)| UiRecovery {
            queued_inputs: queued.remove(&conversation_id).unwrap_or_default(),
            owner: UiRecoveryOwner::Conversation { conversation_id },
            draft,
        })
        .filter(|recovery| !recovery.is_empty())
        .collect())
}

fn write_ui_recovery(directory: &Path, recovery: &UiRecovery) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let directory = directory.join("recovery");
    std::fs::create_dir_all(&directory)?;
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
    let id = uuid::Uuid::new_v4();
    let temporary = directory.join(format!(".tui-draft-{id}.tmp"));
    let path = directory.join(format!("tui-draft-{id}.json"));
    let saved = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        serde_json::to_writer(&mut file, recovery)?;
        file.sync_all()?;
        std::fs::rename(&temporary, &path)?;
        Ok(())
    })();
    if saved.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    saved?;
    Ok(path)
}
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct QueuedInput {
    id: String,
    input: ComposerInput,
    mode: InputMode,
}

struct UiSession {
    handle: TuiHandle,
    inputs: tokio::sync::mpsc::UnboundedReceiver<TuiInput>,
    queued: VecDeque<QueuedInput>,
    history_cursor: Option<String>,
    exit_requested: bool,
    failure_shown: bool,
    conversation_id: Option<String>,
    /// The conversation of this terminal's own request, whatever view is shown.
    own_conversation: Option<String>,
    submitted: VecDeque<QueuedInput>,
    /// Inputs still in `submitted` when their request ended at a release. No
    /// later request writes them again, because the coordinator does not
    /// ignore a repeated input ID.
    orphaned: Vec<QueuedInput>,
    errors: VecDeque<String>,
    controls: tokio::task::JoinSet<()>,
    tool_lookup: Option<tokio::task::AbortHandle>,
    selected: Option<SavedConversation>,
    admissions: tokio::task::JoinSet<()>,
    pending_admissions: Vec<Arc<chat_admission::Admission>>,
    interrupts: HashMap<String, tokio::sync::watch::Receiver<bool>>,
    drafts: HashMap<String, ComposerInput>,
    view: Option<chat_view::View>,
    observer_ready: bool,
    history: Option<chat_history::Job>,
    initial_replay: Option<agent_cli::tui::HistoryReplay>,
    initial_history: Vec<RuntimeEventKind>,
    view_sender: tokio::sync::mpsc::UnboundedSender<(uuid::Uuid, RuntimeEventKind)>,
    view_events: tokio::sync::mpsc::UnboundedReceiver<(uuid::Uuid, RuntimeEventKind)>,
}
impl UiSession {
    fn new(handle: TuiHandle, inputs: tokio::sync::mpsc::UnboundedReceiver<TuiInput>) -> Self {
        let (view_sender, view_events) = tokio::sync::mpsc::unbounded_channel();
        Self {
            handle,
            inputs,
            queued: VecDeque::new(),
            history_cursor: None,
            exit_requested: false,
            failure_shown: false,
            conversation_id: None,
            own_conversation: None,
            submitted: VecDeque::new(),
            orphaned: Vec::new(),
            errors: VecDeque::new(),
            controls: tokio::task::JoinSet::new(),
            tool_lookup: None,
            selected: None,
            admissions: tokio::task::JoinSet::new(),
            pending_admissions: Vec::new(),
            interrupts: HashMap::new(),
            drafts: HashMap::new(),
            view: None,
            observer_ready: false,
            history: None,
            initial_replay: None,
            initial_history: Vec::new(),
            view_sender,
            view_events,
        }
    }
    fn view_event(&mut self, token: uuid::Uuid, event: RuntimeEventKind) -> Result<()> {
        let id = match &event {
            RuntimeEventKind::InputAccepted { input_id, .. }
            | RuntimeEventKind::InputPlaced { input_id, .. }
            | RuntimeEventKind::InputRejected { input_id, .. } => Some(input_id),
            _ => None,
        };
        let admission = id
            .and_then(|id| self.pending_admissions.iter().find(|input| &input.id == id))
            .cloned();
        let previous = admission.as_ref().map(|input| input.stage()).transpose()?;
        if let Some(input) = &admission {
            input.observe(&event)?;
        }
        // An admission belongs to its conversation even if it outlived an old
        // view token. Other events remain isolated to their exact observer.
        let current = admission.as_ref().map_or_else(
            || self.view.as_ref().is_some_and(|view| view.token == token),
            |input| {
                self.selected
                    .as_ref()
                    .is_some_and(|selected| selected.conversation_id == input.conversation_id)
            },
        );
        if matches!(event, RuntimeEventKind::InputRejected { .. }) {
            if let Some(input) = &admission {
                if !matches!(
                    previous,
                    Some(
                        chat_admission::Stage::Placed
                            | chat_admission::Stage::Rejected
                            | chat_admission::Stage::Canceled
                    )
                ) {
                    if current {
                        self.handle.restore_composer(input.input()?)?;
                    } else {
                        let draft = self
                            .drafts
                            .entry(input.conversation_id.clone())
                            .or_default();
                        draft.append(input.input()?);
                    }
                }
            } else if current
                && let RuntimeEventKind::InputRejected { input_id, .. } = &event
                && let Some(index) = self
                    .submitted
                    .iter()
                    .position(|input| &input.id == input_id)
                && let Some(input) = self.submitted.remove(index)
            {
                self.handle.restore_composer(input.input)?;
            }
        }
        if !current {
            return Ok(());
        }
        if let RuntimeEventKind::InputPlaced { input_id, .. } = &event {
            self.placed_input(input_id);
        }
        if let RuntimeEventKind::ConversationReady { conversation, .. } = &event {
            self.selected = Some(conversation.clone());
            if self.observer_ready
                && let Some(view) = &self.view
            {
                let replay = self.handle.begin_history_reconciliation()?;
                self.history = Some(view.replay(replay));
            }
            self.observer_ready = true;
        }
        self.handle.event(event)?;
        self.reconcile_inputs()?;
        if let Some(view) = &self.view {
            self.handle.observation(view.state())?;
        }
        Ok(())
    }
    fn reconcile_inputs(&self) -> Result<()> {
        if let (Some(view), Some(selected)) = (&self.view, &self.selected) {
            let mut ids = Vec::new();
            for input in &self.pending_admissions {
                if input.conversation_id == selected.conversation_id && input.retained()? {
                    ids.push(input.id.clone());
                }
            }
            view.reconcile(ids);
        }
        Ok(())
    }
    async fn next(&mut self) -> Option<TuiInput> {
        loop {
            tokio::select! {
                input=self.inputs.recv()=>return input,
                frame=self.view_events.recv(),if self.view.is_some()=>{
                    if let Some((token,event))=frame && let Err(error)=self.view_event(token,event) {
                        let _=self.handle.notice(error.to_string());
                    }
                }
            }
        }
    }
    async fn finish_admissions(&mut self) -> Result<()> {
        // Detaching cannot discard an input still waiting for observation or
        // its write receipt. The coordinator owns work after durable admission;
        // its model generation may continue after this terminal closes.
        let mut readiness = self.view.as_ref().map(|view| view.ready.clone());
        loop {
            if self.view.as_ref().is_some_and(|view| {
                matches!(
                    view.state(),
                    agent_cli::tui::ObservationState::Reconnecting
                        | agent_cli::tui::ObservationState::Disconnected
                )
            }) {
                return Ok(());
            }
            let mut waiting = false;
            for input in &self.pending_admissions {
                waiting |= matches!(
                    input.stage()?,
                    chat_admission::Stage::Waiting | chat_admission::Stage::Sending
                );
            }
            if !waiting {
                return Ok(());
            }
            let next = tokio::select! {
                input = self.inputs.recv() => {
                    // A repeated exit abandons only the local receipt wait.
                    // Recovery retains the original ID; server work stays owned.
                    if matches!(input, Some(TuiInput::Exit) | None) {
                        return Ok(());
                    }
                    continue;
                }
                next = self.view_events.recv() => next,
                _ = async {
                    if let Some(ready) = &mut readiness {
                        let _ = ready.changed().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => continue,
            };
            let (token, event) =
                next.context("Input admission disconnected before it could be confirmed")?;
            let failure = match &event {
                RuntimeEventKind::Failure { message, .. } => Some(message.clone()),
                _ => None,
            };
            self.view_event(token, event)?;
            if let Some(message) = failure {
                bail!("Input admission could not be confirmed: {message}");
            }
        }
    }
    fn cancel_waiting(&mut self, conversation_id: &str) -> Result<Vec<String>> {
        let mut canceled = Vec::new();
        for input in &self.pending_admissions {
            if input.conversation_id == conversation_id && input.cancel_waiting()? {
                let draft = self.drafts.entry(conversation_id.to_owned()).or_default();
                draft.append(input.input()?);
                canceled.push(input.id.clone());
            }
        }
        Ok(canceled)
    }
    async fn close_view(&mut self) {
        if let Some(view) = self.view.take() {
            view.stop().await;
        }
        if let Some(history) = self.history.take() {
            history.cancel().await;
        }
        self.initial_replay.take();
        self.admissions.abort_all();
        while self.admissions.join_next().await.is_some() {}
        self.controls.abort_all();
        while self.controls.join_next().await.is_some() {}
    }
    fn enqueue(&mut self, input: ComposerInput, mode: InputMode) -> Result<()> {
        let id = uuid::Uuid::new_v4().to_string();
        self.handle.pending_composer(id.clone(), &input, mode)?;
        self.queued.push_back(QueuedInput { id, input, mode });
        Ok(())
    }
    /// Whether a released task terminal holds nothing, and so ends. A release
    /// never ends a terminal that you still use. The terminal ends only when
    /// it shows its own task, its composer is empty, no other conversation
    /// has a draft, and no input is queued, submitted, unread or waiting for
    /// admission. A terminal that ends has stopped reading keys.
    async fn idle_at_release(&self, task_id: &TaskId, agent_id: Option<&String>) -> Result<bool> {
        let shows_own_task = self.selected.as_ref().is_none_or(|selected| {
            selected.task_id.as_ref() == Some(task_id) && selected.agent_id.as_ref() == agent_id
        });
        if !shows_own_task || !self.queued.is_empty() || !self.submitted.is_empty() {
            return Ok(false);
        }
        for input in &self.pending_admissions {
            if input.retained()? {
                return Ok(false);
            }
        }
        // The composer holds the draft of the conversation in view.
        let elsewhere = |id: &String| self.conversation_id.as_ref() != Some(id);
        if self
            .drafts
            .iter()
            .any(|(id, draft)| elsewhere(id) && !draft.is_empty())
        {
            return Ok(false);
        }
        // Keys stop before the answer, so no key is read between this decision
        // and the exit. Text that left the composer through Enter is in
        // `inputs` by now.
        let composer = self.handle.pause_keys().await?;
        let idle = composer.is_empty() && self.inputs.is_empty();
        if !idle {
            self.handle.read_keys()?;
        }
        Ok(idle)
    }
    /// Sets apart the inputs still submitted to a request that a release ended.
    fn orphan_submitted(&mut self) {
        self.orphaned.extend(self.submitted.drain(..));
    }
    fn orphaned_inputs(&self) -> Vec<QueuedInput> {
        self.orphaned.clone()
    }
    /// The inputs that the task never placed, oldest first, with `unread` last.
    fn unplaced_inputs(&self, unread: Vec<QueuedInput>) -> Vec<QueuedInput> {
        unplaced_inputs(&self.orphaned, &self.submitted, &self.queued, unread)
    }
    /// Follows the request of this terminal's own conversation. Its inputs are
    /// placed or rejected whatever view is shown.
    fn own_request_event(&mut self, event: &RuntimeEventKind) -> Result<()> {
        match event {
            RuntimeEventKind::TaskReady {
                conversation_id, ..
            }
            | RuntimeEventKind::MainReady {
                conversation_id, ..
            } => self.own_conversation = Some(conversation_id.clone()),
            RuntimeEventKind::InputPlaced { input_id, .. } => self.placed_input(input_id),
            RuntimeEventKind::InputRejected { input_id, .. } => self.rejected_input(input_id)?,
            _ => {}
        }
        Ok(())
    }
    /// Takes an input that this terminal wrote to a request of its own.
    fn take_written(&mut self, input_id: &str) -> Option<QueuedInput> {
        if let Some(index) = self.submitted.iter().position(|input| input.id == input_id) {
            return self.submitted.remove(index);
        }
        let index = self
            .orphaned
            .iter()
            .position(|input| input.id == input_id)?;
        Some(self.orphaned.remove(index))
    }
    fn placed_input(&mut self, input_id: &str) {
        self.take_written(input_id);
    }
    /// Returns an input that the request's conversation rejected to the draft
    /// of that conversation. The composer holds that draft while the
    /// conversation is in view.
    fn rejected_input(&mut self, input_id: &str) -> Result<()> {
        let Some(input) = self.take_written(input_id) else {
            return Ok(());
        };
        match &self.own_conversation {
            Some(own) if self.conversation_id.as_ref() != Some(own) => {
                self.drafts
                    .entry(own.clone())
                    .or_default()
                    .append(input.input);
                Ok(())
            }
            _ => self.handle.restore_composer(input.input),
        }
    }
}

fn selected_input(
    client: ClientContext<'_>,
    ui: &mut UiSession,
    input: ComposerInput,
    mode: InputMode,
    cwd: PathBuf,
) -> Result<()> {
    let conversation_id = ui
        .selected
        .as_ref()
        .context("Choose a saved conversation")?
        .conversation_id
        .clone();
    let view = ui
        .view
        .as_ref()
        .context("Conversation view is unavailable")?;
    if view.state() == agent_cli::tui::ObservationState::Disconnected {
        ui.handle.restore_composer(input)?;
        ui.handle.notice(format!(
            "Reconnect with `/resume {conversation_id}` before sending. Saved work may still be running."
        ))?;
        return Ok(());
    }
    let token = view.token;
    let mut ready = view.ready.clone();
    let retry = view.retry.clone();
    let interrupt = ui.interrupts.get(&conversation_id).cloned();
    let admission = Arc::new(chat_admission::Admission::new(conversation_id, input, mode));
    ui.pending_admissions
        .retain(|input| !matches!(input.retained(), Ok(false)));
    ui.handle
        .pending_composer(admission.id.clone(), &admission.input()?, admission.mode)?;
    ui.pending_admissions.push(admission.clone());
    ui.reconcile_inputs()?;
    let sender = ui.view_sender.clone();
    let handle = ui.handle.clone();
    let config = client.config.clone();
    let coordinator = client.coordinator.map(str::to_owned);
    let script = client.script.to_owned();
    let directory = client.directory.to_owned();
    let rex = client.rex.clone();
    let terminal = client.terminal.clone();
    while ui.admissions.try_join_next().is_some() {}
    ui.admissions.spawn(async move {
        let client = ClientContext { config: &config, coordinator: coordinator.as_deref(), script: &script, directory: &directory, rex: &rex, terminal: &terminal };
        loop {
        let mut attachment = None;
        let result: std::result::Result<(), ViewError> = async {
            if ready.wait_for(|ready| matches!(ready.state(), agent_cli::tui::ObservationState::Connected | agent_cli::tui::ObservationState::Disconnected)).await.is_err()
                || chat_view::observation(&ready) != agent_cli::tui::ObservationState::Connected
            {
                if admission.stage()? == chat_admission::Stage::Canceled {
                    return Ok(());
                }
                return Err(ViewError::Coordinator(anyhow::anyhow!("The conversation view did not attach; this input remains unsent.")));
            }
            attachment = ready.borrow().attachment();
            let attached = attachment.context("The conversation view has no active attachment")?;
            if admission.stage()? == chat_admission::Stage::Canceled {
                return Ok(());
            }
            let mut input = admission.input()?;
            let prepared = prepare_attachments(client, &mut input).await;
            admission.prepared(input.clone())?;
            prepared?;
            if admission.stage()? == chat_admission::Stage::Canceled {
                return Ok(());
            }
            if let Some(mut interrupted) = interrupt.clone()
                && interrupted.wait_for(|stopped| *stopped).await.is_err()
            {
                if admission.stage()? == chat_admission::Stage::Canceled {
                    return Ok(());
                }
                let _ = sender.send((token, RuntimeEventKind::InputRejected {
                    input_id: admission.id.clone(),
                    message: "The previous interruption could not be confirmed. This input remains unsent; reconnect before sending it again.".into(),
                }));
                return Ok(());
            }
            let context = match chat_command(&rex, &terminal, String::new(), None, &cwd).await? {
                RuntimeCommand::Chat {
                    instructions,
                    origin_host_id,
                    cwd,
                    hosts,
                    ..
                } => MainInputContext {
                    instructions,
                    origin_host_id,
                    cwd,
                    hosts,
                },
                _ => return Err(anyhow::anyhow!("The main chat context is unavailable").into()),
            };
            chat_view::control(
                client,
                RuntimeCommand::ConversationInput {
                    origin: cli_origin(),
                    conversation_id: admission.conversation_id.clone(),
                    input_id: admission.id.clone(),
                    input: admission.text.clone(),
                    attachments: (!input.attachments.is_empty()).then_some(input.attachments),
                    mode: admission.mode,
                    context: Some(context),
                    reply_to: None,
                },
                token,
                sender.clone(),
                &admission,
                &ready,
                attached,
            )
            .await
        }
        .await;
        if matches!(result, Err(ViewError::Coordinator(_))) && ready.has_changed().is_ok() {
            let _ = ready.borrow_and_update();
            if let Some(attachment) = attachment {
                let _ = retry.send(attachment).await;
            }
            // A claimed write is uncertain. Reattach reconciles its original ID;
            // only inputs that never claimed a write may resume automatically.
            if matches!(admission.stage(), Ok(chat_admission::Stage::Waiting)) {
                if matches!(*ready.borrow_and_update(), chat_view::Observation::Connected(current) if Some(current) != attachment) {
                    continue;
                }
                if ready.changed().await.is_ok() { continue; }
            } else {
                if matches!(admission.uncertain(), Ok(true)) {
                    let _ = handle.input_uncertain(admission.id.clone());
                }
                return;
            }
        }
        if let Err(error) = result {
            let event = error.event(&admission.conversation_id);
            if matches!(admission.stage(), Ok(chat_admission::Stage::Waiting)) {
                if let RuntimeEventKind::Failure { message, .. } = event {
                    let _ = sender.send((token, RuntimeEventKind::InputRejected {
                        input_id: admission.id.clone(), message,
                    }));
                }
            } else {
                let _ = sender.send((token, event));
            }
        }
        return;
        }
    });
    Ok(())
}

async fn selected_interrupt(client: ClientContext<'_>, ui: &mut UiSession) -> Result<()> {
    let Some(selected) = &ui.selected else {
        return Ok(());
    };
    let conversation_id = selected.conversation_id.clone();
    ui.drafts
        .insert(conversation_id.clone(), ui.handle.composer_draft().await?);
    let canceled = ui.cancel_waiting(&conversation_id)?;
    for input_id in &canceled {
        ui.handle.event(RuntimeEventKind::InputRejected {
            input_id: input_id.clone(),
            message: "Input canceled before admission.".into(),
        })?;
    }
    if !canceled.is_empty() {
        ui.handle
            .set_composer(ui.drafts.get(&conversation_id).cloned().unwrap_or_default())?;
    }
    // The stop and later input use independent connections. Retain their
    // conversation order so a delayed stop cannot abort the next request.
    let (stopped, receipt) = tokio::sync::watch::channel(false);
    let previous = ui.interrupts.insert(conversation_id.clone(), receipt);
    let command = RuntimeCommand::ConversationInterrupt { conversation_id };
    let config = client.config.clone();
    let coordinator = client.coordinator.map(str::to_owned);
    let script = client.script.to_owned();
    let directory = client.directory.to_owned();
    let rex = client.rex.clone();
    let terminal = client.terminal.clone();
    let sender = ui.view_sender.clone();
    let token = ui.view.as_ref().map(|view| view.token);
    // Switching views cancels local reads, not this already requested stop.
    ui.admissions.spawn(async move {
        let client = ClientContext {
            config: &config,
            coordinator: coordinator.as_deref(),
            script: &script,
            directory: &directory,
            rex: &rex,
            terminal: &terminal,
        };
        if let Some(mut previous) = previous {
            let _ = previous.wait_for(|stopped| *stopped).await;
        }
        match exchange(client, command).await {
            Ok(events) => {
                if let Some(token) = token {
                    for event in events {
                        let _ = sender.send((token, event));
                    }
                }
                let _ = stopped.send(true);
            }
            Err(error) => {
                if let Some(token) = token {
                    let _ = sender.send((
                        token,
                        RuntimeEventKind::Failure {
                            code: agent_cli::protocol::ErrorCode::Internal,
                            message: error.to_string(),
                        },
                    ));
                }
            }
        }
    });
    Ok(())
}

async fn feedback_context(
    rex: &RexClient,
    terminal: &RexClient,
    cwd: String,
    model: Option<ModelSelection>,
    target: Option<(TaskId, Option<String>)>,
) -> Result<FeedbackContext> {
    let origin_host_id = rex.whoami().await?.host_id.to_string();
    let binding = match RexPane::from_env()? {
        Some(pane) => Some(local_worker_binding(rex, terminal, &pane).await?),
        None => None,
    };
    let (task_id, agent_id) = target.map_or((None, None), |(task, agent)| (Some(task), agent));
    Ok(FeedbackContext {
        origin_host_id,
        cwd,
        conversation_id: None,
        task_id,
        agent_id,
        model,
        binding,
        draft: String::new(),
        queued_inputs: Vec::new(),
        client_errors: Vec::new(),
        truncated: None,
        attachments: None,
    })
}

fn feedback_from_ui(
    client: ClientContext<'_>,
    ui: &mut UiSession,
    target: Option<(TaskId, Option<String>)>,
    input: ComposerInput,
) {
    let config = client.config.clone();
    let coordinator = client.coordinator.map(str::to_owned);
    let script = client.script.to_owned();
    let directory = client.directory.to_owned();
    let rex = client.rex.clone();
    let terminal = client.terminal.clone();
    let handle = ui.handle.clone();
    let conversation_id = ui.conversation_id.clone();
    let queued_inputs = ui
        .queued
        .iter()
        .map(|input| &input.input.text)
        .chain(ui.submitted.iter().map(|input| &input.input.text))
        .cloned()
        .collect();
    let client_errors = ui.errors.iter().cloned().collect();
    while ui.controls.try_join_next().is_some() {}
    ui.controls.spawn(async move {
        let client = ClientContext { config: &config, coordinator: coordinator.as_deref(), script: &script, directory: &directory, rex: &rex, terminal: &terminal };
        let input_id = uuid::Uuid::new_v4();
        let mut input = input;
        let mut submitted = false;
        let result = async {
            let info = handle.info().await?;
            let draft = handle.draft().await?;
            let mut context = feedback_context(&rex, &terminal, info.cwd, info.model, target).await?;
            context.conversation_id = conversation_id;
            context.draft = draft;
            context.queued_inputs = queued_inputs;
            context.client_errors = client_errors;
            // Capture the origin pane before feedback can create a repair worker.
            // Preserve styled HTML when it fits, otherwise bounded pane text.
            let capture = if input.attachment_count() < agent_cli::attachments::MAX_ATTACHMENTS {
                match context.binding.as_ref() {
                    Some(binding) => match capture_feedback_view(&terminal, &directory, binding).await {
                        Ok(capture) => Some(capture),
                        Err(error) => {
                            context.client_errors.push(format!("Terminal view capture unavailable: {error}"));
                            None
                        }
                    },
                    None => {
                        context.client_errors.push("No exact Rex pane was available for a terminal view capture.".into());
                        None
                    }
                }
            } else {
                context.client_errors.push("Terminal view capture omitted because all attachment slots are occupied.".into());
                None
            };
            if let Some(capture) = &capture {
                input.files.push(agent_cli::tui::attachments::ComposerFile::read_metadata(capture.path.clone())?);
            }
            let prepared = prepare_attachments(client, &mut input).await;
            if prepared.is_err() && let Some(capture)=&capture {
                input.files.retain(|file| file.path != capture.path);
            }
            prepared?;
            context.attachments = (!input.attachments.is_empty()).then(||input.attachments.clone());
            let mut command = context.command(input.text.clone());
            if let RuntimeCommand::Feedback { input_id: id, .. } = &mut command {
                *id = Some(input_id.to_string());
            }
            write_feedback_submission(&directory,input_id,&command)?;
            submitted = true;
            let events = exchange(
                client,
                command)
            .await?;
            ensure!(events.iter().any(|event|matches!(event,RuntimeEventKind::FeedbackReady{input_id:Some(id),..} if id==&input_id.to_string())),"Feedback admission was not confirmed");
            acknowledge_feedback_submission(&directory,&input_id.to_string());
            Ok::<_,anyhow::Error>(events)
        }
        .await;
        match result {
            Ok(events) => {
                for event in events {
                    if let RuntimeEventKind::FeedbackReady { receipt, .. } = event {
                        let _ = handle.notice(format!(
                            "Feedback {}: debugging in the background; results will return here.",
                            receipt.id
                        ));
                    }
                }
            }
            Err(error) => {
                if submitted {
                    let _=handle.notice(format!("Feedback delivery is unconfirmed: {error}. The original report was retained; check `beep-boop feedback latest` before retrying with `beep-boop feedback retry {input_id}`."));
                } else {
                    input.text = if input.text.is_empty() {"/feedback".into()} else {format!("/feedback {}",input.text)};
                    let _=handle.restore_composer(input);
                    let _ = handle.notice(format!("Feedback was not sent: {error}"));
                }
            }
        }
    });
}

struct FeedbackViewCapture {
    path: PathBuf,
}
impl Drop for FeedbackViewCapture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        if let Some(directory) = self.path.parent() {
            let _ = std::fs::remove_dir(directory);
        }
    }
}
async fn capture_feedback_view(
    rex: &RexClient,
    directory: &Path,
    binding: &WorkerRef,
) -> Result<FeedbackViewCapture> {
    use std::io::Write;
    use std::os::unix::fs::DirBuilderExt;
    let capture = rex
        .capture_terminal(
            &SessionId::parse(&binding.session_id)?,
            &BlockId::parse(&binding.block_id)?,
        )
        .await?;
    let (name, content) = match capture {
        agent_cli::rex::TerminalCapture::Html(content) => ("terminal-view.html", content),
        agent_cli::rex::TerminalCapture::Text(content) => ("terminal-view.txt", content),
    };
    let folder = directory
        .join("feedback-views")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&folder)?;
    let capture = FeedbackViewCapture {
        path: folder.join(name),
    };
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&capture.path)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    Ok(capture)
}
fn write_feedback_submission(
    directory: &Path,
    id: uuid::Uuid,
    command: &RuntimeCommand,
) -> Result<()> {
    use std::{io::Write, os::unix::fs::DirBuilderExt};
    let folder = directory.join("feedback-outbox");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&folder)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(folder.join(format!("{id}.json")))?;
    file.write_all(&serde_json::to_vec(command)?)?;
    file.sync_all()?;
    Ok(())
}
fn read_feedback_submission(directory: &Path, id: uuid::Uuid) -> Result<RuntimeCommand> {
    ensure!(!id.is_nil(), "Invalid feedback input ID");
    let command: RuntimeCommand = serde_json::from_slice(&std::fs::read(
        directory.join("feedback-outbox").join(format!("{id}.json")),
    )?)?;
    ensure!(
        matches!(&command,RuntimeCommand::Feedback {input_id:Some(saved),..} if saved==&id.to_string()),
        "The retained report does not match this feedback input ID"
    );
    Ok(command)
}
fn acknowledge_feedback_submission(directory: &Path, id: &str) {
    if let Ok(id) = uuid::Uuid::parse_str(id) {
        let _ = std::fs::remove_file(directory.join("feedback-outbox").join(format!("{id}.json")));
    }
}
fn acknowledge_feedback_event(
    directory: &Path,
    command: &RuntimeCommand,
    event: &RuntimeEventKind,
) -> Result<()> {
    if let (
        RuntimeCommand::Feedback {
            input_id: Some(expected),
            ..
        },
        RuntimeEventKind::FeedbackReady { input_id, .. },
    ) = (command, event)
    {
        ensure!(
            input_id.as_ref() == Some(expected),
            "Feedback receipt does not match the submitted report"
        );
        acknowledge_feedback_submission(directory, expected);
    }
    Ok(())
}

async fn finish_controls(admissions: &mut tokio::task::JoinSet<()>) {
    // Wait for local settings or feedback admission, never for background repair.
    while let Some(result) = admissions.join_next().await {
        if let Err(error) = result {
            eprintln!("A local chat command stopped unexpectedly: {error}");
        }
    }
}

async fn conversation_settings(
    client: ClientContext<'_>,
    target: Option<(TaskId, Option<String>)>,
    conversation_id: Option<String>,
    change: Option<ConversationChange>,
    catalog: bool,
) -> Result<ConversationSettings> {
    let (task_id, agent_id) = target.map_or((None, None), |(task, agent)| (Some(task), agent));
    exchange(
        client,
        RuntimeCommand::ConversationSettings {
            task_id,
            agent_id,
            conversation_id,
            change,
            catalog,
        },
    )
    .await?
    .into_iter()
    .find_map(|event| match event {
        RuntimeEventKind::ConversationSettings { settings } => Some(settings),
        _ => None,
    })
    .context("The coordinator returned no conversation settings")
}

fn settings_text(
    command: &ChatCommand,
    settings: &ConversationSettings,
    info: &TuiInfo,
    coordinator: Option<&str>,
) -> String {
    let model = &settings.model;
    let selected = format!(
        "{}/{} · reasoning {} · fast {}",
        model.provider.as_str(),
        model.model_id,
        model.reasoning.map_or("default", Reasoning::as_str),
        if model.fast { "on" } else { "off" }
    );
    match command {
        ChatCommand::Model { model: None } => {
            let models = settings
                .catalog
                .iter()
                .filter(|option| option.provider == model.provider)
                .collect::<Vec<_>>();
            let mut text = format!("{selected}\n\nModels for {}:", model.provider.as_str());
            for option in models.iter().take(12) {
                text.push_str(&format!(
                    "\n  {}{}",
                    option.model_id,
                    if option.model_id == model.model_id {
                        " (selected)"
                    } else {
                        ""
                    }
                ));
            }
            if models.len() > 12 {
                text.push_str(&format!("\n  … {} more in Pi's catalog", models.len() - 12));
            }
            text.push_str("\nChoose with /model [provider/]model.");
            text
        }
        ChatCommand::Status => format!(
            "{}\n{selected}\n{}\nCoordinator: {}",
            info.title,
            info.cwd,
            coordinator.unwrap_or("local")
        ),
        ChatCommand::Fast { .. } => format!("Fast mode {}.", if model.fast { "on" } else { "off" }),
        ChatCommand::Reasoning { .. } => format!(
            "Reasoning: {}.",
            model.reasoning.map_or("default", Reasoning::as_str)
        ),
        _ => format!("Next generation: {selected}"),
    }
}

async fn local_settings(
    client: ClientContext<'_>,
    command: &ChatCommand,
    target: Option<(TaskId, Option<String>)>,
    conversation_id: Option<String>,
) -> Result<ConversationSettings> {
    let mut request = command
        .settings(target)
        .context("This command does not change conversation settings")?;
    if let (
        Some(conversation_id),
        RuntimeCommand::ConversationSettings {
            conversation_id: selected,
            ..
        },
    ) = (conversation_id, &mut request)
    {
        *selected = Some(conversation_id);
    }
    exchange(client, request)
        .await?
        .into_iter()
        .find_map(|event| match event {
            RuntimeEventKind::ConversationSettings { settings } => Some(settings),
            _ => None,
        })
        .context("The coordinator returned no conversation settings")
}

async fn conversation_usage(
    client: ClientContext<'_>,
    provider: ModelProvider,
) -> usage::UsageAvailability {
    exchange(client, RuntimeCommand::Usage { provider })
        .await
        .ok()
        .and_then(|events| {
            events.into_iter().find_map(|event| match event {
                RuntimeEventKind::Usage { usage } => Some(usage),
                _ => None,
            })
        })
        .unwrap_or(usage::UsageAvailability::Unavailable {
            reason: usage::UsageUnavailable::ReadFailed,
        })
}

async fn native_conversation_usage(
    client: ClientContext<'_>,
    conversation_id: &str,
) -> Result<agent_cli::protocol::ConversationUsage, NativeUsageFailure> {
    let result = exchange(
        client,
        RuntimeCommand::ConversationUsage {
            conversation_id: conversation_id.to_owned(),
        },
    )
    .await;
    let cause = match result {
        Ok(events) => match events.into_iter().find_map(|event| match event {
            RuntimeEventKind::ConversationUsage { usage } => Some(usage),
            _ => None,
        }) {
            Some(usage) => return Ok(usage),
            None => NativeUsageFailure::MissingResponse,
        },
        Err(error) => match error.downcast_ref::<CoordinatorFailure>() {
            Some(failure) => NativeUsageFailure::Coordinator {
                code: failure.code.clone(),
            },
            None if ViewError::is_transport(&error) => NativeUsageFailure::Transport,
            None => NativeUsageFailure::InvalidResponse,
        },
    };
    Err(cause)
}

#[derive(Debug)]
enum NativeUsageFailure {
    Coordinator {
        code: agent_cli::protocol::ErrorCode,
    },
    Transport,
    InvalidResponse,
    MissingResponse,
}
impl std::fmt::Display for NativeUsageFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NativeUsageFailure::Coordinator { code } => write!(
                formatter,
                "coordinator returned {code:?}; see coordinator diagnostics"
            )?,
            NativeUsageFailure::Transport => write!(formatter, "coordinator connection failed")?,
            NativeUsageFailure::InvalidResponse => {
                write!(formatter, "invalid coordinator response")?
            }
            NativeUsageFailure::MissingResponse => {
                write!(formatter, "coordinator returned no usage record")?
            }
        }
        Ok(())
    }
}
fn native_usage_text(
    usage: &Result<agent_cli::protocol::ConversationUsage, NativeUsageFailure>,
) -> String {
    match usage {
        Ok(usage) => usage::format_conversation(usage),
        Err(error) => format!("Conversation usage unavailable: {error}"),
    }
}

fn local_command_from_ui(
    client: ClientContext<'_>,
    ui: &mut UiSession,
    target: Option<(TaskId, Option<String>)>,
    command: ChatCommand,
) {
    let config = client.config.clone();
    let coordinator = client.coordinator.map(str::to_owned);
    let script = client.script.to_owned();
    let directory = client.directory.to_owned();
    let rex = client.rex.clone();
    let terminal = client.terminal.clone();
    let handle = ui.handle.clone();
    let selected = ui
        .selected
        .as_ref()
        .map(|item| item.conversation_id.clone());
    let goal_target = selected.clone().map_or_else(
        || agent_cli::protocol::GoalTarget::from(target.clone()),
        |conversation_id| agent_cli::protocol::GoalTarget::Conversation { conversation_id },
    );
    while ui.controls.try_join_next().is_some() {}
    ui.controls.spawn(async move {
        let client = ClientContext {
            config: &config,
            coordinator: coordinator.as_deref(),
            script: &script,
            directory: &directory,
            rex: &rex,
            terminal: &terminal,
        };
        let changed = async {
            let goal = command
                .goal(goal_target, uuid::Uuid::new_v4())
                .transpose()?;
            if let Some(request) = goal.or_else(|| command.request()) {
                let events = exchange(client, request).await?;
                for event in events {
                    let text = match &event {
                        RuntimeEventKind::Resources { resources } => {
                            Some(agent_cli::resources::format_inventory(resources))
                        }
                        RuntimeEventKind::Goal { status } => {
                            Some(agent_cli::goal_view::format(status))
                        }
                        _ => agent_cli::job_view::event(&event),
                    };
                    if let Some(text) = text {
                        handle.notice(text)?;
                    }
                }
                return Ok(());
            }
            if matches!(command, ChatCommand::Machines) {
                let inventory = machine_inventory(client).await?;
                return handle.notice(inventory.format(SystemTime::now()));
            }
            let info = handle.info().await?;
            let settings = local_settings(client, &command, target, selected).await?;
            let mut text = settings_text(&command, &settings, &info, coordinator.as_deref());
            let provider = settings.model.provider;
            let conversation_id = settings.conversation_id.clone();
            handle.event(RuntimeEventKind::ConversationSettings { settings })?;
            if matches!(command, ChatCommand::Status) {
                let metrics = native_conversation_usage(client, &conversation_id).await;
                text.push_str("\n\n");
                text.push_str(&native_usage_text(&metrics));
                let usage = conversation_usage(client, provider).await;
                text.push_str("\n\n");
                text.push_str(&usage::format_status(&usage, SystemTime::now()));
            }
            handle.notice(text)
        }
        .await;
        if let Err(error) = changed {
            let _ = handle.notice(format!("Local command failed: {error}"));
        }
    });
}

#[derive(Clone, Copy)]
struct ClientContext<'a> {
    config: &'a ClientConfig,
    coordinator: Option<&'a str>,
    script: &'a Path,
    directory: &'a Path,
    rex: &'a RexClient,
    terminal: &'a RexClient,
}

struct OwnedClient {
    config: ClientConfig,
    coordinator: Option<String>,
    script: PathBuf,
    directory: PathBuf,
    rex: RexClient,
    terminal: RexClient,
}

impl OwnedClient {
    fn new(client: ClientContext<'_>) -> Self {
        Self {
            config: client.config.clone(),
            coordinator: client.coordinator.map(str::to_owned),
            script: client.script.to_owned(),
            directory: client.directory.to_owned(),
            rex: client.rex.clone(),
            terminal: client.terminal.clone(),
        }
    }

    fn context(&self) -> ClientContext<'_> {
        ClientContext {
            config: &self.config,
            coordinator: self.coordinator.as_deref(),
            script: &self.script,
            directory: &self.directory,
            rex: &self.rex,
            terminal: &self.terminal,
        }
    }
}

async fn prepare_attachments(client: ClientContext<'_>, input: &mut ComposerInput) -> Result<()> {
    use agent_cli::attachments::{MAX_ATTACHMENTS, WireEnvelope, exchange_chunk, upload_file};
    ensure!(
        input.attachment_count() <= MAX_ATTACHMENTS,
        "Attach at most 8 files"
    );
    if input.files.is_empty() {
        return Ok(());
    }
    let Wire {
        reader,
        writer,
        child,
    } = connection(client, false).await?;
    // The upload callback owns this one connection across chunks, including
    // its buffered reader and any local relay child.
    let transfer = Arc::new(tokio::sync::Mutex::new((
        FrameReader::new(BufReader::new(reader)),
        writer,
        child,
    )));
    while let Some(file) = input.files.first().cloned() {
        let attachment = upload_file(file.upload_path(), |request| {
            let transfer = transfer.clone();
            async move {
                let mut owned = transfer.lock().await;
                let (reader, writer, _child) = &mut *owned;
                exchange_chunk(reader, &mut **writer, request, WireEnvelope::Runtime).await
            }
        })
        .await?;
        input.attachments.push(attachment);
        input.files.remove(0);
    }
    Ok(())
}

async fn machine_inventory(
    client: ClientContext<'_>,
) -> Result<agent_cli::machines::MachineInventory> {
    exchange(client, RuntimeCommand::Environment { telemetry: true })
        .await?
        .into_iter()
        .find_map(|event| match event {
            RuntimeEventKind::Environment {
                nodes,
                online_host_ids,
                unavailable_host_ids,
                ..
            } => Some(agent_cli::machines::MachineInventory {
                nodes,
                online_host_ids,
                unavailable_host_ids: unavailable_host_ids.unwrap_or_default(),
            }),
            _ => None,
        })
        .context("The coordinator returned no machine inventory")
}

async fn local_command_plain(
    client: ClientContext<'_>,
    command: &ChatCommand,
    target: Option<(TaskId, Option<String>)>,
    conversation_id: Option<String>,
    cwd: &Path,
    json: bool,
) -> Result<()> {
    if let ChatCommand::Sidechat { target } = command {
        let items = match target {
            Some(wanted) => vec![chat_view::resolve_sidechat(client, wanted).await?],
            None => chat_view::list_sidechats(client, false).await?,
        };
        display(&RuntimeEventKind::Sidechats { items }, json)?;
        return Ok(());
    }
    if matches!(command, ChatCommand::Main) {
        if !json {
            println!("Already on the Main conversation.");
        }
        return Ok(());
    }
    if let ChatCommand::Resume { query } = command {
        let items = chat_view::choices(client, query.join(" ")).await?;
        if json {
            display(
                &RuntimeEventKind::Conversations {
                    items,
                    next_cursor: None,
                },
                true,
            )?;
        } else {
            for item in items {
                println!("{}  {}", item.conversation_id, item.title);
            }
            println!("Open an interactive beep-boop chat to select a saved conversation.");
        }
        return Ok(());
    }
    let goal_target = conversation_id.clone().map_or_else(
        || agent_cli::protocol::GoalTarget::from(target.clone()),
        |conversation_id| agent_cli::protocol::GoalTarget::Conversation { conversation_id },
    );
    let goal = command
        .goal(goal_target, uuid::Uuid::new_v4())
        .transpose()?;
    if let Some(request) = goal.or_else(|| command.request()) {
        for event in exchange(client, request).await? {
            display(&event, json)?;
        }
        return Ok(());
    }
    if matches!(command, ChatCommand::Machines) {
        let inventory = machine_inventory(client).await?;
        if json {
            println!("{}", serde_json::to_string(&inventory)?);
        } else {
            println!("{}", inventory.format(SystemTime::now()));
        }
        return Ok(());
    }
    let settings = local_settings(client, command, target, conversation_id).await?;
    let quota = if matches!(command, ChatCommand::Status) {
        Some(conversation_usage(client, settings.model.provider).await)
    } else {
        None
    };
    let metrics = if matches!(command, ChatCommand::Status) {
        Some(native_conversation_usage(client, &settings.conversation_id).await)
    } else {
        None
    };
    if json {
        display(&RuntimeEventKind::ConversationSettings { settings }, true)?;
        if let Some(metrics) = metrics {
            match metrics {
                Ok(usage) => display(&RuntimeEventKind::ConversationUsage { usage }, true)?,
                Err(error) => display(
                    &RuntimeEventKind::Failure {
                        code: match &error {
                            NativeUsageFailure::Coordinator { code } => code.clone(),
                            NativeUsageFailure::Transport => {
                                agent_cli::protocol::ErrorCode::CoordinatorUnavailable
                            }
                            _ => agent_cli::protocol::ErrorCode::Internal,
                        },
                        message: format!("Conversation usage unavailable: {error}"),
                    },
                    true,
                )?,
            }
        }
        if let Some(usage) = quota {
            display(&RuntimeEventKind::Usage { usage }, true)?;
        }
    } else {
        let mut text = settings_text(
            command,
            &settings,
            &TuiInfo {
                title: "Beep Boop".into(),
                model: Some(settings.model.clone()),
                cwd: cwd.to_string_lossy().into_owned(),
            },
            client.coordinator,
        );
        if matches!(command, ChatCommand::Status) {
            text.push_str("\n\n");
            text.push_str(&metrics.as_ref().map_or_else(
                || "Conversation usage unavailable".into(),
                native_usage_text,
            ));
        }
        if let Some(usage) = quota {
            text.push_str("\n\n");
            text.push_str(&usage::format_status(&usage, SystemTime::now()));
        }
        println!("{text}");
    }
    Ok(())
}
struct Presentation<'a> {
    handle: TuiHandle,
    session: Option<&'a mut UiSession>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlainNoticeRoute {
    Direct,
    Watch,
}

async fn handle_tui_command(
    client: ClientContext<'_>,
    ui: &mut UiSession,
    fallback_target: Option<(TaskId, Option<String>)>,
    command: ChatCommand,
) -> Result<()> {
    match command {
        ChatCommand::Resume { query } => {
            if let Err(error) = chat_view::resume(client, ui, query.join(" ")).await {
                ui.handle.notice(error.to_string())?;
            }
        }
        ChatCommand::Sidechat { target } => {
            if let Err(error) = chat_view::open_sidechat(client, ui, target).await {
                ui.handle.notice(error.to_string())?;
            }
        }
        ChatCommand::Main => {
            if let Err(error) = chat_view::open_main(client, ui).await {
                ui.handle.notice(error.to_string())?;
            }
        }
        command => {
            let target = ui.selected.as_ref().map_or(fallback_target, |item| {
                item.task_id.clone().map(|id| (id, item.agent_id.clone()))
            });
            local_command_from_ui(client, ui, target, command);
        }
    }
    Ok(())
}

async fn await_chat_step<T>(
    future: impl Future<Output = T>,
    signals: &mut EndSignals,
    sigcont: &mut Signal,
    handle: &TuiHandle,
    end: &mut TerminalEnd,
) -> Result<T> {
    let mut future = std::pin::pin!(future);
    loop {
        tokio::select! {
            output = &mut future => return Ok(output),
            signal = signals.next() => {
                *end = TerminalEnd::Signal;
                return Err(anyhow::anyhow!("{signal} ended this terminal"));
            }
            _ = sigcont.recv() => {
                let _ = handle.refresh_program_resume();
            }
        }
    }
}

async fn chat_tui(
    _arguments: &Arguments,
    client: ClientContext<'_>,
    cwd: &Path,
    start: ChatStart,
) -> Result<()> {
    let directory = client.directory;
    let initial_sidechat = start.sidechat;
    let initial_conversation = start.conversation;
    let resuming = start.prompt.as_ref().is_some_and(|prompt| {
        matches!(
            ChatCommand::parse(prompt),
            Some(Ok(ChatCommand::Resume { .. } | ChatCommand::Sidechat { .. }))
        )
    });
    let deferred_model = if resuming || initial_sidechat.is_some() || initial_conversation.is_some()
    {
        start.model.clone()
    } else {
        None
    };
    let mut initial_prompt = start.prompt;
    let initial_title = initial_sidechat
        .as_ref()
        .map(|sc| format!("{} ({})", sc.title, sc.slug))
        .or_else(|| {
            initial_conversation
                .as_ref()
                .map(|id| format!("Conversation {id}"))
        })
        .unwrap_or_else(|| "Main agent".into());
    let mut signals = EndSignals::listen()?;
    let mut sigcont = signal(SignalKind::from_raw(libc::SIGCONT))?;
    let (handle, inputs, guard) = Tui::connecting_with_resume(
        initial_title,
        cwd.to_string_lossy().into_owned(),
        start.resume,
    )?;
    handle.observation(agent_cli::tui::ObservationState::Connecting)?;
    let mut ui = UiSession::new(handle, inputs);
    let mut startup_inputs = VecDeque::new();
    let mut user_exit = false;
    let mut end = TerminalEnd::Own;
    let result = async {
        let request = conversation_settings(
            client,
            None,
            None,
            if resuming || initial_sidechat.is_some() || initial_conversation.is_some() {
                None
            } else {
                start
                    .model
                    .map(|model| ConversationChange::SetSelection { model })
            },
            false,
        );
        tokio::pin!(request);
        let settings = loop {
            tokio::select! {
                result = &mut request => break result.context("Could not load the main conversation settings")?,
                signal = signals.next() => {
                    end = TerminalEnd::Signal;
                    return Err(anyhow::anyhow!("{signal} ended this terminal"));
                }
                _ = sigcont.recv() => {
                    let _ = ui.handle.refresh_program_resume();
                }
                input = ui.next() => match input {
                    Some(TuiInput::Exit) => {
                        user_exit = true;
                        ui.exit_requested = true;
                        return Ok(());
                    }
                    None => {
                        ui.exit_requested = true;
                        return Ok(());
                    }
                    Some(input) => startup_inputs.push_back(input),
                }
            }
        };
        ui.handle
            .set_main_conversation_id(settings.conversation_id.clone())?;
        let initial_target = if let Some(ref sc) = initial_sidechat {
            chat_view::sidechat_to_saved(sc)
        } else if let Some(ref conversation_id) = initial_conversation {
            SavedConversation {
                conversation_id: conversation_id.clone(),
                title: format!("Conversation {conversation_id}"),
                updated_at: None,
                task_id: None,
                agent_id: None,
                host: None,
                source_thread_id: None,
            }
        } else {
            SavedConversation {
                conversation_id: settings.conversation_id.clone(),
                title: "Main agent".into(),
                updated_at: None,
                task_id: None,
                agent_id: None,
                host: None,
                source_thread_id: None,
            }
        };
        ui.handle
            .event(RuntimeEventKind::ConversationSettings { settings })?;
        let resume_handle = ui.handle.clone();
        await_chat_step(
            chat_view::open(client, &mut ui, initial_target),
            &mut signals,
            &mut sigcont,
            &resume_handle,
            &mut end,
        )
        .await??;
        let _task_graph = watch_task_graph(client, ui.handle.clone());
        let initial_target_id = initial_sidechat
            .as_ref()
            .map(|sc| sc.conversation_id.as_str())
            .or(initial_conversation.as_deref());
        if let Some(target_id) = initial_target_id
            && let Some(model) = deferred_model.clone()
        {
            let settings = await_chat_step(
                conversation_settings(
                    client,
                    None,
                    Some(target_id.to_owned()),
                    Some(ConversationChange::SetSelection { model }),
                    false,
                ),
                &mut signals,
                &mut sigcont,
                &resume_handle,
                &mut end,
            )
            .await??;
            ui.handle
                .event(RuntimeEventKind::ConversationSettings { settings })?;
        }
        if let Some(prompt) = initial_prompt.clone() {
            if let Some(Ok(ChatCommand::Resume { query })) = ChatCommand::parse(&prompt) {
                if await_chat_step(
                    chat_view::resume(client, &mut ui, query.join(" ")),
                    &mut signals,
                    &mut sigcont,
                    &resume_handle,
                    &mut end,
                )
                .await??
                    && let Some(model) = deferred_model
                    && let Some(selected) = &ui.selected
                {
                    let target = selected
                        .task_id
                        .clone()
                        .map(|id| (id, selected.agent_id.clone()));
                    let settings = await_chat_step(
                        conversation_settings(
                            client,
                            target,
                            Some(selected.conversation_id.clone()),
                            Some(ConversationChange::SetSelection { model }),
                            false,
                        ),
                        &mut signals,
                        &mut sigcont,
                        &resume_handle,
                        &mut end,
                    )
                    .await??;
                    ui.handle
                        .event(RuntimeEventKind::ConversationSettings { settings })?;
                }
            } else if let Some(Ok(ChatCommand::Sidechat { target })) = ChatCommand::parse(&prompt) {
                if await_chat_step(
                    chat_view::open_sidechat(client, &mut ui, target),
                    &mut signals,
                    &mut sigcont,
                    &resume_handle,
                    &mut end,
                )
                .await??
                    && let Some(model) = deferred_model
                    && let Some(selected) = &ui.selected
                {
                    let settings = await_chat_step(
                        conversation_settings(
                            client,
                            None,
                            Some(selected.conversation_id.clone()),
                            Some(ConversationChange::SetSelection { model }),
                            false,
                        ),
                        &mut signals,
                        &mut sigcont,
                        &resume_handle,
                        &mut end,
                    )
                    .await??;
                    ui.handle
                        .event(RuntimeEventKind::ConversationSettings { settings })?;
                }
            } else {
                selected_input(client, &mut ui, prompt.into(), InputMode::Steer, cwd.to_owned())?;
            }
            initial_prompt = None;
        }
        while !ui.exit_requested {
            let input = match startup_inputs.pop_front() {
                Some(input) => Some(input),
                None => tokio::select! {
                    input = ui.next() => input,
                    signal = signals.next() => {
                        end = TerminalEnd::Signal;
                        return Err(anyhow::anyhow!("{signal} ended this terminal"));
                    }
                    _ = sigcont.recv() => {
                        let _ = ui.handle.refresh_program_resume();
                        continue;
                    }
                },
            };
            let Some(input) = input else {
                ui.exit_requested = true;
                break;
            };
            match input {
                TuiInput::Submit(text) => {
                    selected_input(client, &mut ui, text, InputMode::Steer, cwd.to_owned())?
                }
                TuiInput::Queue(text) => {
                    selected_input(client, &mut ui, text, InputMode::FollowUp, cwd.to_owned())?
                }
                TuiInput::Command(command) => {
                    await_chat_step(
                        handle_tui_command(client, &mut ui, None, command),
                        &mut signals,
                        &mut sigcont,
                        &resume_handle,
                        &mut end,
                    )
                    .await??;
                }
                TuiInput::Feedback(description) => {
                    let target = ui.selected.as_ref().and_then(|item| {
                        item.task_id.clone().map(|id| (id, item.agent_id.clone()))
                    });
                    feedback_from_ui(client,
                        &mut ui,
                        target,
                        description,
                    );
                }
                TuiInput::Interrupt => {
                    await_chat_step(
                        selected_interrupt(client, &mut ui),
                        &mut signals,
                        &mut sigcont,
                        &resume_handle,
                        &mut end,
                    )
                    .await??;
                }
                TuiInput::ToolDetails(request) => tool_details_from_ui(client, &mut ui, None, request),
                TuiInput::History => {} // All native pages are already being replayed in the background.
                TuiInput::Exit => {
                    user_exit = true;
                    await_chat_step(
                        ui.finish_admissions(),
                        &mut signals,
                        &mut sigcont,
                        &resume_handle,
                        &mut end,
                    )
                    .await??;
                    ui.exit_requested = true;
                }
            }
        }
        Ok(())
    }
    .await;
    // Before a conversation is selected, these inputs have no native admission.
    // Retain them locally on exit or a failed connection, without replaying them.
    if ui.selected.is_none() {
        while let Ok(input) = ui.inputs.try_recv() {
            startup_inputs.push_back(input);
        }
    }
    let queued_inputs = initial_prompt
        .into_iter()
        .map(|text| QueuedInput {
            id: uuid::Uuid::new_v4().to_string(),
            input: text.into(),
            mode: InputMode::Steer,
        })
        .chain(startup_inputs.iter().filter_map(|input| match input {
            TuiInput::Submit(input) => Some(QueuedInput {
                id: uuid::Uuid::new_v4().to_string(),
                input: input.clone(),
                mode: InputMode::Steer,
            }),
            TuiInput::Queue(input) => Some(QueuedInput {
                id: uuid::Uuid::new_v4().to_string(),
                input: input.clone(),
                mode: InputMode::FollowUp,
            }),
            _ => None,
        }))
        .collect::<Vec<_>>();
    let recovery = if ui.selected.is_none() || !queued_inputs.is_empty() {
        Some(
            async {
                let (draft, updated_end) =
                    interface_answer(ui.handle.composer_draft(), end, signals.next()).await;
                end = updated_end;
                let draft = draft.context("The terminal interface did not answer")??;
                if draft.is_empty() && queued_inputs.is_empty() {
                    return Ok(None);
                }
                write_ui_recovery(
                    directory,
                    &UiRecovery {
                        owner: UiRecoveryOwner::Main,
                        draft,
                        queued_inputs,
                    },
                )
                .map(Some)
            }
            .await,
        )
    } else {
        None
    };
    let observed_draft = if ui.conversation_id.is_some() {
        let (draft, updated_end) =
            interface_answer(ui.handle.composer_draft(), end, signals.next()).await;
        end = updated_end;
        draft
    } else {
        Some(Ok(ComposerInput::default()))
    };
    let observed_recovery = preserve_observed_recovery(directory, &ui, observed_draft);
    ui.close_view().await;
    finish_controls(&mut ui.controls).await;
    let (stopped, _) = if user_exit && end == TerminalEnd::Own {
        interface_answer(guard.stop_user_exit(), end, signals.next()).await
    } else {
        interface_answer(guard.stop(), end, signals.next()).await
    };
    let stopped = match stopped {
        Some(stopped) => stopped,
        None => std::process::exit(1),
    };
    let retained = match recovery {
        Some(Ok(Some(path))) => {
            eprintln!(
                "Unsent input saved privately to {}. It will not be replayed automatically.",
                path.display()
            );
            Ok(())
        }
        Some(Err(error)) => Err(error),
        _ => Ok(()),
    };
    if let Ok(paths) = &observed_recovery {
        for path in paths {
            eprintln!(
                "Pending input saved privately to {}. It will not be replayed automatically.",
                path.display()
            );
        }
    }
    result
        .and(stopped)
        .and(retained)
        .and(observed_recovery.map(|_| ()))
}

// A detail read owns one cancellable action connection. It never enters the
// model-input/admission path and its UI identity rejects late view results.
fn tool_details_from_ui(
    client: ClientContext<'_>,
    ui: &mut UiSession,
    fallback: Option<(agent_cli::protocol::TaskId, Option<String>)>,
    request: Option<agent_cli::tui::activity::ToolDetailRequest>,
) {
    if let Some(previous) = ui.tool_lookup.take() {
        previous.abort();
    }
    let Some(request) = request else {
        return;
    };
    let (target, conversation_id) = match ui.selected.as_ref() {
        Some(selected) => {
            if let Some(task) = selected.task_id.clone() {
                (Some((task, selected.agent_id.clone())), None)
            } else {
                (None, Some(selected.conversation_id.clone()))
            }
        }
        None => (fallback, None),
    };
    let config = client.config.clone();
    let coordinator = client.coordinator.map(str::to_owned);
    let script = client.script.to_owned();
    let directory = client.directory.to_owned();
    let rex = client.rex.clone();
    let terminal = client.terminal.clone();
    let handle = ui.handle.clone();
    while ui.controls.try_join_next().is_some() {}
    ui.tool_lookup = Some(ui.controls.spawn(async move {
        let client = ClientContext {
            config: &config,
            coordinator: coordinator.as_deref(),
            script: &script,
            directory: &directory,
            rex: &rex,
            terminal: &terminal,
        };
        let details = read_tool_details_in(client, &request, target, conversation_id)
            .await
            .map_err(|error| error.to_string());
        let _ = handle.tool_details(request, details);
    }));
}

#[cfg(test)]
async fn read_tool_details(
    client: ClientContext<'_>,
    request: &agent_cli::tui::activity::ToolDetailRequest,
    target: Option<(agent_cli::protocol::TaskId, Option<String>)>,
) -> Result<agent_cli::native::ToolDetails> {
    read_tool_details_in(client, request, target, None).await
}

async fn read_tool_details_in(
    client: ClientContext<'_>,
    request: &agent_cli::tui::activity::ToolDetailRequest,
    target: Option<(agent_cli::protocol::TaskId, Option<String>)>,
    conversation_id: Option<String>,
) -> Result<agent_cli::native::ToolDetails> {
    let (task_id, agent_id) = target.map_or((None, None), |(task, agent)| (Some(task), agent));
    let events = tokio::time::timeout(
        Duration::from_secs(30),
        exchange(
            client,
            request.command_in(task_id, agent_id, conversation_id),
        ),
    )
    .await
    .context("Tool details timed out; expand the tool to retry.")??;
    events
        .into_iter()
        .find_map(|event| match event {
            RuntimeEventKind::ToolDetails { details } => Some(details),
            _ => None,
        })
        .context("The coordinator returned no tool details.")
}

/// How a coordinator exchange failed: the connection (retry or reattach) or
/// the request itself. `exchange` and the view's observer and control loops
/// produce it; `json_error`, native usage and history replay classify it.
#[derive(Debug)]
pub(crate) enum ViewError {
    Coordinator(anyhow::Error),
    Internal(anyhow::Error),
}
impl From<anyhow::Error> for ViewError {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast::<Self>() {
            Ok(error) => error,
            Err(error) => Self::Internal(error),
        }
    }
}
impl std::fmt::Display for ViewError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Coordinator(error) | Self::Internal(error) => write!(formatter, "{error}"),
        }
    }
}
impl std::error::Error for ViewError {}
impl ViewError {
    pub(crate) fn transport(error: anyhow::Error) -> anyhow::Error {
        Self::Coordinator(error).into()
    }
    pub(crate) fn is_transport(error: &anyhow::Error) -> bool {
        matches!(error.downcast_ref::<Self>(), Some(Self::Coordinator(_)))
    }
    pub(crate) fn read(error: anyhow::Error) -> Self {
        if error.is::<std::io::Error>() {
            Self::Coordinator(error)
        } else {
            Self::Internal(error)
        }
    }
    pub(crate) fn event(self, conversation_id: &str) -> RuntimeEventKind {
        use agent_cli::protocol::ErrorCode;
        let (code, message) = match self {
            Self::Coordinator(error) => (
                ErrorCode::CoordinatorUnavailable,
                format!(
                    "{error}\n\nReconnect with `/resume {conversation_id}`. Saved work may still be running; pending inputs will be reconciled."
                ),
            ),
            Self::Internal(error) => (ErrorCode::Internal, error.to_string()),
        };
        RuntimeEventKind::Failure { code, message }
    }
}

#[derive(Debug)]
struct CoordinatorFailure {
    code: agent_cli::protocol::ErrorCode,
    message: String,
}
impl std::fmt::Display for CoordinatorFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}
impl std::error::Error for CoordinatorFailure {}

async fn exchange(
    client: ClientContext<'_>,
    command: RuntimeCommand,
) -> Result<Vec<RuntimeEventKind>> {
    let directory = client.directory;
    let feedback = matches!(&command, RuntimeCommand::Feedback { .. });
    let mut wire = connection(client, false)
        .await
        .map_err(ViewError::transport)?;
    write_command(&mut *wire.writer, &command)
        .await
        .map_err(ViewError::read)?;
    let mut reader = FrameReader::new(BufReader::new(wire.reader));
    let mut events = Vec::new();
    loop {
        let frame = reader
            .next_frame()
            .await
            .map_err(ViewError::read)?
            .ok_or_else(|| ViewError::transport(anyhow::anyhow!("Coordinator disconnected")))?;
        let event = decode_coordinator_event(&frame)?;
        acknowledge_feedback_event(directory, &command, &event)?;
        match event {
            event @ RuntimeEventKind::FeedbackReady { .. } if feedback => {
                events.push(event);
                return Ok(events);
            }
            RuntimeEventKind::Done => return Ok(events),
            RuntimeEventKind::Failure { code, message } => {
                return Err(CoordinatorFailure { code, message }.into());
            }
            RuntimeEventKind::HostCall { .. } => {
                bail!("Coordinator unexpectedly delegated an owned effect to a CLI client")
            }
            event => events.push(event),
        }
    }
}

/// The Active work rows that wait on the owner, as the coordinator orders them.
async fn owner_waits(client: ClientContext<'_>, stale_only: bool) -> Result<Vec<ActiveWorkItem>> {
    let graph = exchange(
        client,
        RuntimeCommand::ReadTaskGraph {
            graph_version: None,
        },
    )
    .await?
    .into_iter()
    .find_map(|event| match event {
        RuntimeEventKind::TaskGraph { graph } => Some(graph),
        _ => None,
    })
    .context("Coordinator returned no Active work")?;
    agent_cli::task_graph_view::owner_waits(graph, stale_only)
}

async fn environment(client: ClientContext<'_>) -> Result<CoordinatorSettings> {
    exchange(client, RuntimeCommand::Environment { telemetry: false })
        .await?
        .into_iter()
        .find_map(|event| match event {
            RuntimeEventKind::Environment { settings, .. } => Some(settings),
            _ => None,
        })
        .context("Coordinator returned no shared settings")
}

async fn selected_model(
    selection: ModelArgs,
    client: ClientContext<'_>,
) -> Result<Option<ModelSelection>> {
    if selection.is_empty() {
        return Ok(None);
    }
    Ok(Some(selection.resolve(&environment(client).await?.model)?))
}

fn service_notice(message: impl std::fmt::Display) {
    let timestamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    eprintln!("[{timestamp}] {message}");
}

async fn configure_messages(sources: &[agent_cli::sources::SourceConfig]) {
    if sources.iter().any(|source| {
        matches!(
            source,
            agent_cli::sources::SourceConfig::Messages { enabled: true, .. }
        )
    }) && let Err(error) = agent_cli::rex::install::install(agent_cli::rex::source::MODULE).await
    {
        service_notice(format_args!("Messages Rex setup is unavailable: {error}"));
    }
}

fn scrawl_captures(explicit: Option<PathBuf>) -> Result<PathBuf> {
    explicit
        .or_else(scrawl_feedback::default_captures_dir)
        .context("Scrawl captures exist only on macOS; pass --captures-dir")
}

struct ScrawlDialer {
    config: ClientConfig,
    coordinator: Option<String>,
    script: PathBuf,
    directory: PathBuf,
    rex: RexClient,
    terminal: RexClient,
    policy: agent_cli::tailnet::PeerPolicy,
    daemon: agent_cli::tailnet::Daemon,
}

impl ScrawlDialer {
    fn new(client: ClientContext<'_>) -> Result<Self> {
        Ok(Self {
            policy: agent_cli::tailnet::PeerPolicy::new(
                &client.config.trusted_nodes,
                &client.config.trusted_user_ids,
            )?,
            daemon: agent_cli::tailnet::Daemon::new(client.config.tailscale_socket.as_deref())?,
            config: client.config.clone(),
            coordinator: client.coordinator.map(str::to_owned),
            script: client.script.to_owned(),
            directory: client.directory.to_owned(),
            rex: client.rex.clone(),
            terminal: client.terminal.clone(),
        })
    }
}

#[async_trait::async_trait]
impl scrawl_feedback::Dialer for ScrawlDialer {
    async fn dial(&self, destination: &scrawl_feedback::Destination) -> Result<Wire> {
        match destination {
            scrawl_feedback::Destination::Configured => {
                let client = ClientContext {
                    config: &self.config,
                    coordinator: self.coordinator.as_deref(),
                    script: &self.script,
                    directory: &self.directory,
                    rex: &self.rex,
                    terminal: &self.terminal,
                };
                connection(client, false).await
            }
            scrawl_feedback::Destination::Pinned { address, .. } => {
                scrawl_feedback::dial_pinned(address, &self.policy, &self.daemon).await
            }
        }
    }
}

fn scrawl_watcher(client: ClientContext<'_>) -> Option<WatchGuard> {
    if !client.config.scrawl_feedback {
        return None;
    }
    let Some(captures) = scrawl_feedback::default_captures_dir() else {
        service_notice("scrawl_feedback is set, but Scrawl feedback runs only on macOS.");
        return None;
    };
    let dialer = match ScrawlDialer::new(client) {
        Ok(dialer) => dialer,
        Err(error) => {
            service_notice(format_args!("Scrawl feedback is off: {error:#}"));
            return None;
        }
    };
    let state = client.directory.to_owned();
    Some(WatchGuard(tokio::spawn(async move {
        match scrawl_feedback::Watcher::open(&captures, &state) {
            Ok(watcher) => scrawl_feedback::watch(watcher, &dialer, service_notice).await,
            Err(error) => service_notice(format_args!("Scrawl feedback is off: {error:#}")),
        }
    })))
}

/// How long a worker waits for one answer from its coordinator while it
/// registers. The coordinator may take that long for the two metadata updates
/// of a registration.
const WORKER_REGISTRATION_LIMIT: Duration =
    Duration::from_secs(2 * agent_cli::broker::CONTROL_LIMIT.as_secs());

/// A worker reads its coordinator's address only when it dials, so a wait
/// without an end would keep it from the address an operator moved to a new
/// owner.
async fn coordinator_answer<T>(exchange: impl Future<Output = Result<T>>) -> Result<T> {
    match timeout(WORKER_REGISTRATION_LIMIT, exchange).await {
        Ok(answer) => answer,
        Err(_) => {
            let limit = WORKER_REGISTRATION_LIMIT.as_secs();
            service_notice(format_args!(
                "The coordinator did not answer this worker's registration within {limit}s."
            ));
            bail!("The coordinator did not answer a registration within {limit}s")
        }
    }
}

async fn worker_service(client: ClientContext<'_>, interval: u16) -> Result<()> {
    let ClientContext {
        config,
        coordinator,
        script,
        directory,
        rex,
        terminal,
    } = client;
    ensure!(
        coordinator.is_some(),
        "A worker needs a selected coordinator"
    );
    let general = config
        .node_policy
        .as_ref()
        .is_none_or(|policy| policy.local().is_some_and(config::NodeAccess::general));
    let _scrawl = general.then(|| scrawl_watcher(client));
    let daemon = agent_cli::tailnet::Daemon::new(config.tailscale_socket.as_deref())?;
    let executor = Arc::new(
        host::Executor::with_tailscale(directory, daemon.clone(), rex.clone())
            .with_browser(script, config.browser.clone()),
    );
    let floor = OwnerFloor::for_user()?;
    let watch = config
        .failover
        .as_ref()
        .map(|failover| OwnerWatch::new(failover, script))
        .transpose()?;
    let status = match agent_cli::native::local_status::LocalStatusServer::start_worker(
        directory,
        coordinator.unwrap_or_default().to_owned(),
    ) {
        Ok(server) => Some(server),
        Err(error) => {
            service_notice(format_args!(
                "Local worker status socket unavailable: {error:#}"
            ));
            None
        }
    };
    let mut delay = 1;
    let mut terminate = signal(SignalKind::terminate())?;
    let shutdown = async {
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    };
    tokio::pin!(shutdown);
    loop {
        // Registration owns no effects yet, so shutdown can cancel this setup.
        let register = async {
            let node = discovery::local_node(
                rex,
                coordinator,
                config
                    .launch
                    .clone()
                    .context("Missing worker launch metadata")?,
                config.node_name.as_deref(),
                &daemon,
                config.node_policy.as_ref(),
            )
            .await?;
            if general {
                let settings = coordinator_answer(environment(client)).await?;
                configure_messages(&settings.sources).await;
            }
            let (reader, mut writer, child, link, coordinator_id, coding) =
                coordinator_answer(async {
                    let mut wire = connection(client, false).await?;
                    write_command(
                        &mut *wire.writer,
                        &RuntimeCommand::ConnectWorker { node: node.clone() },
                    )
                    .await?;
                    let mut reader = FrameReader::new(BufReader::new(wire.reader));
                    let frame = reader
                        .next_frame()
                        .await?
                        .context("Coordinator closed the worker registration")?;
                    let ready = decode_coordinator_event(&frame)?;
                    let RuntimeEventKind::WorkerReady {
                        coordinator_id,
                        owner_epoch,
                        ..
                    } = ready
                    else {
                        bail!("Coordinator did not accept this worker");
                    };
                    let link = OwnerLink::new(coordinator_id, owner_epoch);
                    let coding = agent_cli::broker::observations::Reader::worker(
                        &node,
                        config.node_policy.as_ref(),
                        &ready,
                    );
                    Ok((
                        reader,
                        wire.writer,
                        wire.child,
                        link,
                        coordinator_id,
                        coding,
                    ))
                })
                .await?;
            if let Err(error) = floor.admit(link) {
                service_notice(format_args!("{error:#}"));
                let _ = close_connection(&mut *writer, child).await;
                return Err(error);
            }
            Ok::<_, anyhow::Error>((node, reader, writer, child, link, coordinator_id, coding))
        };
        let registered = tokio::select! {
            registered = register => registered,
            signal = &mut shutdown => { signal?; return Ok(()); }
        };
        match registered {
            Ok((
                node,
                mut reader,
                mut writer,
                child,
                link,
                coordinator_id,
                (coding, mut observations),
            )) => {
                delay = 1;
                if let Some(status) = &status {
                    let coordinator_id =
                        coordinator_id.map(|id| id.to_string()).unwrap_or_default();
                    status.set_worker_connected(coordinator_id, node.name.clone());
                }
                service_notice(format_args!("Worker connected as {}.", node.name));
                // Collection needs another connection while this one serves effects.
                let profile = config.clone();
                let target = coordinator.map(str::to_owned);
                let runtime = script.to_owned();
                let state = directory.to_owned();
                let collector = rex.clone();
                let terminal = terminal.clone();
                let collection = WatchGuard(tokio::spawn(async move {
                    if !general {
                        return;
                    }
                    let client = ClientContext {
                        config: &profile,
                        coordinator: target.as_deref(),
                        script: &runtime,
                        directory: &state,
                        rex: &collector,
                        terminal: &terminal,
                    };
                    loop {
                        if exchange(
                            client,
                            RuntimeCommand::CollectResources {
                                host_id: node.host_id.clone(),
                            },
                        )
                        .await
                        .is_err()
                        {
                            service_notice(
                                "Worker cleanup could not complete; saved ownership is retained.",
                            );
                        }
                        sleep(Duration::from_secs(interval.into())).await;
                    }
                }));
                let watched = async {
                    match &watch {
                        Some(watch) => watch.ended(&floor, link).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::pin!(watched);
                let mut counter = agent_cli::broker::counter::WorkerCounter::default();
                let mut effects = HostEffects::new(Capacity::RegisteredWorker);
                let result = async {
                    loop {
                        tokio::select! {
                            signal = &mut shutdown => { signal?; return Ok::<_, anyhow::Error>(true); }
                            error = &mut watched => {
                                service_notice(format_args!("{error:#}"));
                                return Err(error);
                            }
                            observation = observations.next(), if coding.is_some() => {
                                floor.check(link)?;
                                write_command(&mut *writer, &RuntimeCommand::WorkerObservation { observation: Box::new(observation) }).await?;
                            }
                            completed = effects.next(), if !effects.is_empty() => {
                                let reply = completed?.context("Worker effect queue closed")?;
                                write_command(&mut *writer, &RuntimeCommand::HostReply { call_id: reply.call_id, result: reply.result }).await?;
                            }
                            frame = reader.next_frame() => {
                                let frame = frame?.context("Coordinator closed the worker connection")?;
                                match decode_coordinator_event(&frame)? {
                                    RuntimeEventKind::CounterReady { connection_id, version } => {
                                        counter.acknowledge(node.capabilities.as_ref(), coding.as_deref(), connection_id, version)?;
                                    }
                                    RuntimeEventKind::WorkerObservationCancel { subscription } if coding.is_some() => {
                                        if let Some(reader) = &coding { reader.cancel(*subscription); }
                                    }
                                    RuntimeEventKind::WorkerObservationAck { subscription, sequence } if coding.is_some() => {
                                        observations.acknowledge(&subscription, sequence);
                                    }
                                    RuntimeEventKind::HostCancel { call_id } => { effects.cancel(&call_id); }
                                    RuntimeEventKind::HostCall { call_id, command } => {
                                        if let Err(error) = floor.check(link) {
                                            service_notice(format_args!("{error:#}"));
                                            let result = HostResult::Failed {
                                                delivery: Some(HostDelivery::NotStarted),
                                                message: format!("{error:#}; no command was started"),
                                            };
                                            write_command(&mut *writer, &RuntimeCommand::HostReply { call_id, result }).await?;
                                            return Err(error);
                                        }
                                        if let Some(admission) = counter.spawn(&mut effects, &call_id, &command)? {
                                            if let Admission::Rejected(reply) = admission {
                                                write_command(&mut *writer, &RuntimeCommand::HostReply { call_id: reply.call_id, result: reply.result }).await?;
                                            }
                                            continue;
                                        }
                                        let executor = executor.clone();
                                        let reader = coding.clone();
                                        if let Admission::Rejected(reply) = effects.spawn(call_id, |cancelled| async move {
                                            if agent_cli::broker::observations::handles(&command) && let Some(reader) = reader {
                                                return reader.execute(&command, cancelled).await;
                                            }
                                            if !general {
                                                return HostResult::Failed { delivery: Some(HostDelivery::NotStarted), message: "No ordinary work is allowed on this node".into() };
                                            }
                                            executor.execute_cancelled(*command, cancelled).await
                                        })? {
                                            write_command(&mut *writer, &RuntimeCommand::HostReply { call_id: reply.call_id, result: reply.result }).await?;
                                        }
                                    }
                                    _ => bail!("Unexpected event on the registered worker connection"),
                                }
                            }
                        }
                    }
                }
                .await;
                drop(collection);
                drop(counter);
                drop(coding);
                drop(observations);
                // Reconnecting must not abandon a write admitted by this connection.
                let mut draining = effects.shutdown();
                let mut drained = Ok(());
                while let Some(reply) = draining.next().await {
                    let delivery = match reply {
                        Ok(reply) => {
                            write_command(
                                &mut *writer,
                                &RuntimeCommand::HostReply {
                                    call_id: reply.call_id,
                                    result: reply.result,
                                },
                            )
                            .await
                        }
                        Err(error) => Err(error),
                    };
                    drained = drained.and(delivery);
                }
                let closed = close_connection(&mut *writer, child).await;
                if result.as_ref().is_ok_and(|stopped| *stopped) {
                    return result.map(|_| ()).and(drained).and(closed);
                }
                if let (Some(status), Err(error)) = (&status, &result) {
                    status.set_worker_reconnecting(format!("{error:#}"));
                }
            }
            Err(error) => {
                if let Some(status) = &status {
                    status.set_worker_reconnecting(format!("{error:#}"));
                }
            }
        }
        service_notice(format_args!(
            "Worker connection unavailable; retrying in {delay}s. Saved work is retained."
        ));
        tokio::select! {
            _ = sleep(Duration::from_secs(delay)) => {}
            signal = &mut shutdown => { signal?; return Ok(()); }
        }
        delay = (delay * 2).min(30);
    }
}

async fn chat_command(
    rex: &RexClient,
    terminal: &RexClient,
    input: String,
    model: Option<ModelSelection>,
    cwd: &Path,
) -> Result<RuntimeCommand> {
    if let Some(description) = agent_cli::feedback::command(&input) {
        return Ok(feedback_context(
            rex,
            terminal,
            cwd.to_string_lossy().into_owned(),
            model,
            None,
        )
        .await?
        .command(description.to_owned()));
    }
    Ok(RuntimeCommand::Chat {
        origin: cli_origin(),
        input,
        attachments: None,
        input_id: None,
        instructions: instructions::project(cwd)?,
        model,
        origin_host_id: rex
            .whoami()
            .await
            .ok()
            .map(|identity| identity.host_id.to_string()),
        cwd: cwd.to_string_lossy().into_owned(),
        hosts: Vec::new(),
        reply_to: None,
    })
}

fn worker_launch(
    arguments: &Arguments,
    config: &ClientConfig,
    directory: &Path,
    script: &Path,
) -> Result<WorkerLaunch> {
    let instructions = arguments
        .instructions
        .clone()
        .unwrap_or(instructions::default_path()?);
    Ok(WorkerLaunch {
        state_dir: Some(
            std::path::absolute(directory)?
                .to_string_lossy()
                .into_owned(),
        ),
        runtime: Some(std::path::absolute(script)?.to_string_lossy().into_owned()),
        config: config
            .path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        instructions: Some(
            std::path::absolute(instructions)?
                .to_string_lossy()
                .into_owned(),
        ),
        model: None,
    })
}

async fn local_worker_binding(
    rex: &RexClient,
    terminal: &RexClient,
    pane: &RexPane,
) -> Result<WorkerRef> {
    let identity = rex.whoami().await?;
    let (session, window) = terminal
        .locate_pane(pane)
        .await?
        .context("Assigned worker pane is no longer present")?;
    Ok(WorkerRef {
        host_id: identity.host_id.to_string(),
        session_id: session.to_string(),
        window_id: window.to_string(),
        block_id: pane.block().to_string(),
        rex_instance_id: Some(identity.instance_id.to_string()),
    })
}

async fn local_connection(
    rex: &RexClient,
    script: &Path,
    directory: &Path,
    config_path: Option<&Path>,
) -> Result<UnixStream> {
    local_start::connect(directory, local_start::START_LIMIT, || {
        Ok(local_service_command(
            rex,
            &config::program()?,
            script,
            directory,
            config_path,
        ))
    })
    .await
}

fn local_service_command(
    rex: &RexClient,
    program: &Path,
    script: &Path,
    directory: &Path,
    config_path: Option<&Path>,
) -> Command {
    let mut command = Command::new(program);
    if let Some(path) = config_path {
        command.arg("--config").arg(path);
    }
    command
        .arg("--state-dir")
        .arg(directory)
        .arg("--runtime")
        .arg(script)
        .args(rex.rex_server_args())
        .arg("serve")
        .arg("--local-only");
    command
}

fn quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

async fn connection(client: ClientContext<'_>, login: bool) -> Result<Wire> {
    let ClientContext {
        config,
        coordinator,
        script,
        directory,
        ..
    } = client;
    let Some(coordinator) = coordinator else {
        return Ok(Wire::local(
            local_connection(client.rex, script, directory, config.path.as_deref()).await?,
        ));
    };
    if let Some(address) = coordinator.strip_prefix("tailscale://") {
        let address = config::tailnet_address(address)?;
        let policy =
            agent_cli::tailnet::PeerPolicy::new(&config.trusted_nodes, &config.trusted_user_ids)?;
        let daemon = agent_cli::tailnet::Daemon::new(config.tailscale_socket.as_deref())?;
        return Ok(Wire::tcp(
            agent_cli::tailnet::connect(address, &policy, &daemon).await?,
        ));
    }
    let mut command = Command::new("ssh");
    command.args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
    if login {
        command.args([
            "-o",
            "ExitOnForwardFailure=yes",
            "-L",
            "1455:127.0.0.1:1455",
        ]);
    }
    let remote = format!(
        "{} rpc",
        quoted(
            config
                .coordinator_program
                .as_deref()
                .unwrap_or(env!("CARGO_PKG_NAME"))
        )
    );
    command
        .arg("--")
        .arg(coordinator)
        .arg(remote)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    let mut child = command
        .spawn_serialized()
        .context("Could not start the coordinator SSH connection")?;
    let reader = child.stdout.take().context("SSH output is unavailable")?;
    let writer = child.stdin.take().context("SSH input is unavailable")?;
    Ok(Wire {
        reader: Box::new(reader),
        writer: Box::new(writer),
        child: Some(child),
    })
}

async fn write_command(
    writer: &mut (dyn AsyncWrite + Unpin + Send),
    command: &RuntimeCommand,
) -> Result<()> {
    let mut bytes = serde_json::to_vec(command)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    Ok(())
}

async fn close_connection(
    writer: &mut (dyn AsyncWrite + Unpin + Send),
    child: Option<Child>,
) -> Result<()> {
    let stopped = writer.shutdown().await.map_err(anyhow::Error::from);
    let reaped = async {
        if let Some(mut child) = child {
            match timeout(Duration::from_secs(3), child.wait()).await {
                Ok(status) => ensure!(status?.success(), "Coordinator SSH connection failed"),
                Err(_) => {
                    child.kill().await?;
                    child.wait().await?;
                }
            }
        }
        Ok(())
    }
    .await;
    stopped.and(reaped)
}

async fn request(
    arguments: &Arguments,
    client: ClientContext<'_>,
    command: RuntimeCommand,
) -> Result<Option<String>> {
    request_presented(
        arguments,
        client,
        command,
        None,
        PlainNoticeRoute::Direct,
        None,
    )
    .await
}

async fn request_with_ui(
    arguments: &Arguments,
    client: ClientContext<'_>,
    command: RuntimeCommand,
    ui: &mut UiSession,
) -> Result<Option<String>> {
    ui.failure_shown = false;
    request_presented(
        arguments,
        client,
        command,
        Some(Presentation {
            handle: ui.handle.clone(),
            session: Some(ui),
        }),
        PlainNoticeRoute::Direct,
        None,
    )
    .await
}

async fn request_presented(
    arguments: &Arguments,
    client: ClientContext<'_>,
    command: RuntimeCommand,
    mut presentation: Option<Presentation<'_>>,
    notices: PlainNoticeRoute,
    history: Option<Arc<dyn HistorySource>>,
) -> Result<Option<String>> {
    let ClientContext {
        config,
        coordinator,
        script,
        directory,
        rex,
        terminal,
    } = client;
    let lifecycle = RequestLifecycle::for_command(&command)
        .context("Transport controls require an active request")?;
    let mut active_turn = lifecycle.allows(&RuntimeCommand::Interrupt);
    let importing = matches!(
        command,
        RuntimeCommand::ImportCodex { .. } | RuntimeCommand::ImportChatGpt { .. }
    );
    let mut ui_controls = presentation
        .as_ref()
        .is_some_and(|view| view.session.is_some());
    let mut interactive = lifecycle.allows(&RuntimeCommand::DetachWorker);
    let history_target = match &command {
        RuntimeCommand::RunTask {
            task_id, agent_id, ..
        } => Some((task_id.clone(), agent_id.clone())),
        _ => None,
    };
    let feedback_settings = match &command {
        RuntimeCommand::RunTask { model, cwd, .. } => Some((Some(model.clone()), cwd.clone())),
        RuntimeCommand::Chat { model, cwd, .. } => Some((model.clone(), cwd.clone())),
        _ => None,
    };
    let mut ready = false;
    let mut history_cursor = None;
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    let mut feedback = tokio::task::JoinSet::new();
    let mut reads = tokio::task::JoinSet::new();
    let mut thinking = false;
    let mut wire = connection(client, lifecycle == RequestLifecycle::Login).await?;
    let relay_needed = match (
        lifecycle == RequestLifecycle::Login,
        coordinator.and_then(|value| value.strip_prefix("tailscale://")),
    ) {
        (true, Some(address)) => {
            let address = config::tailnet_address(address)?;
            let daemon = agent_cli::tailnet::Daemon::new(config.tailscale_socket.as_deref())?;
            address.ip() != agent_cli::tailnet::self_address(0, &daemon).await?.ip()
        }
        _ => false,
    };
    let mut callback = if relay_needed {
        Some(agent_cli::callback::CallbackRelay::bind()?)
    } else {
        None
    };
    let result = async {
    write_command(&mut *wire.writer, &command).await?;
    let mut reader = FrameReader::new(BufReader::new(wire.reader));
    let mut failure = None::<CoordinatorFailure>;
    let mut outcome = false;
    let mut progress_key = None;
    let mut attached = Instant::now();
    // A plain terminal that attached again has shown its task, its settings, its history and
    // its prompt. Each new attachment sends them again, up to the first idle or new event.
    let mut shown_before = false;
    loop {
        let frame = tokio::select! {
            frame = reader.next_frame() => match frame.map_err(ViewError::read)? {
                Some(frame) => frame,
                None => {
                    if let Some(failure) = failure.take() {
                        return Err(failure.into());
                    }
                    return Err(ViewError::transport(anyhow::anyhow!(
                        "Coordinator disconnected; saved work is retained"
                    )));
                }
            },
            read = reads.join_next(), if !reads.is_empty() => {
                let (call_id, result) = read.context("Export reads stopped")??;
                write_command(&mut *wire.writer, &RuntimeCommand::HostReply { call_id, result }).await?;
                continue;
            }
            target = async {
                match callback.as_mut() {
                    Some(callback) => callback.next().await,
                    None => std::future::pending().await,
                }
            } => {
                write_command(&mut *wire.writer, &RuntimeCommand::OAuthCallback { target: target? }).await?;
                continue;
            }
            action = async {
                match presentation.as_mut().and_then(|view| view.session.as_deref_mut()) {
                    Some(ui) => ui.next().await,
                    None => std::future::pending().await,
                }
            }, if ui_controls => {
                let action = action.unwrap_or(TuiInput::Exit);
                let mode = if matches!(action, TuiInput::Queue(_)) { InputMode::FollowUp } else { InputMode::Steer };
                match action {
                    TuiInput::Submit(mut input) | TuiInput::Queue(mut input) => {
                        let ui = presentation.as_mut().and_then(|view| view.session.as_deref_mut()).context("Missing terminal input owner")?;
                        if ui.selected.is_some() {
                            let cwd=feedback_settings.as_ref().map(|(_,cwd)|PathBuf::from(cwd)).unwrap_or(env::current_dir()?);
                            selected_input(client,ui,input,mode,cwd)?;
                        } else {
                            if let Err(error) = prepare_attachments(client, &mut input).await {
                                ui.handle.restore_composer(input)?;
                                ui.handle.notice(format!("Nothing was sent: {error}"))?;
                                continue;
                            }
                            if lifecycle.input_ready(ready) {
                                active_turn = true;
                                let input_id = uuid::Uuid::new_v4().to_string();
                                ui.handle.pending_composer(input_id.clone(), &input, mode)?;
                                ui.submitted.push_back(QueuedInput {id:input_id.clone(), input:input.clone(), mode});
                                write_command(&mut *wire.writer, &RuntimeCommand::SubmitInput {
                                    origin: cli_origin(), input_id, input: input.text, attachments: (!input.attachments.is_empty()).then_some(input.attachments), mode }).await?;
                            } else { ui.enqueue(input, mode)?; }
                        }
                    }
                    TuiInput::Feedback(description) => {
                        if let Some(ui) = presentation.as_mut().and_then(|view| view.session.as_deref_mut()) {
                            let target=ui.selected.as_ref().map_or_else(||history_target.clone(),|item|item.task_id.clone().map(|id|(id,item.agent_id.clone())));
                            feedback_from_ui(client, ui, target, description);
                        }
                    }
                    TuiInput::Command(command) => {
                        if let Some(ui) = presentation.as_mut().and_then(|view| view.session.as_deref_mut()) {
                            handle_tui_command(client, ui, history_target.clone(), command).await?;
                        }
                    }
                    TuiInput::Interrupt => {
                        if let Some(ui)=presentation.as_mut().and_then(|view|view.session.as_deref_mut()).filter(|ui|ui.selected.is_some()) {
                            selected_interrupt(client,ui).await?;
                        } else if active_turn && lifecycle.allows(&RuntimeCommand::Interrupt) { write_command(&mut *wire.writer, &RuntimeCommand::Interrupt).await?; }
                        else if let Some(view) = &presentation { view.handle.working(false)?; }
                    }
                    TuiInput::ToolDetails(request) => {
                        if let Some(ui) = presentation.as_mut().and_then(|view| view.session.as_deref_mut()) {
                            tool_details_from_ui(client, ui, history_target.clone(), request);
                        }
                    }
                    TuiInput::History => {
                        if presentation.as_ref().and_then(|view|view.session.as_ref()).is_some_and(|ui|ui.selected.is_some()) {continue;}
                        let view = presentation.as_mut().context("Missing terminal presentation")?;
                        let cursor = if lifecycle.is_worker() { history_cursor.take() } else { view.session.as_mut().and_then(|ui| ui.history_cursor.take()) };
                        if let Some(cursor) = cursor {
                            let (task_id, agent_id) = history_target.clone().map_or((None, None), |(task, agent)| (Some(task), agent));
                            let next = Box::pin(request_presented(arguments, client,
                                RuntimeCommand::ReadHistory { task_id, agent_id, cursor: Some(cursor) },
                                Some(Presentation { handle: view.handle.clone(), session: None }), PlainNoticeRoute::Direct, None)).await?;
                            if lifecycle.is_worker() { history_cursor = next; } else if let Some(ui) = view.session.as_mut() { ui.history_cursor = next; }
                        } else { view.handle.event(RuntimeEventKind::Notice { task_id: None, text: "No older history.".into() })?; }
                    }
                    TuiInput::Exit => {
                        if let Some(ui) = presentation.as_mut().and_then(|view| view.session.as_deref_mut()) {
                            ui.finish_admissions().await?;
                            ui.exit_requested = true;
                        }
                        if lifecycle == RequestLifecycle::Chat || lifecycle.is_view() { return Ok(history_cursor); }
                        if lifecycle.is_worker() { write_command(&mut *wire.writer, &RuntimeCommand::DetachWorker).await?; }
                        ui_controls = false;
                    }
                }
                continue;
            }
            line = input.next_line(), if interactive && ready && presentation.is_none() => {
                let line = line?;
                if line.as_deref().is_none_or(|line| line.trim() == "/exit") {
                    write_command(&mut *wire.writer, &RuntimeCommand::DetachWorker).await?;
                    interactive = false;
                } else if let Some(line) = line {
                    if let Some(command) = ChatCommand::parse(&line) {
                        match command {
                            Err(error) => {
                                let text = error.to_string();
                                emit_failure_or_stderr(
                                    agent_cli::protocol::ErrorCode::InvalidRequest,
                                    &text,
                                    &text,
                                    arguments.json,
                                );
                                continue;
                            }
                            Ok(ChatCommand::Help) => { println!("{}", agent_cli::tui::help_text()); continue; }
                            Ok(ChatCommand::Exit) => {
                                write_command(&mut *wire.writer, &RuntimeCommand::DetachWorker).await?;
                                interactive = false;
                                continue;
                            }
                            Ok(ChatCommand::History | ChatCommand::Feedback { .. }) => {}
                            Ok(command) => {
                                let cwd = feedback_settings.as_ref().map(|(_, cwd)| Path::new(cwd)).unwrap_or_else(|| Path::new("."));
                                if let Err(error) = local_command_plain(client, &command, history_target.clone(), None, cwd, arguments.json).await {
                                    let (code, message) = json_error(&error);
                                    emit_failure_or_stderr(
                                        code,
                                        message,
                                        &format!("Local command failed: {error}"),
                                        arguments.json,
                                    );
                                }
                                continue;
                            }
                        }
                    }
                    if line.trim() == "/history" {
                        if let Some((task_id, agent_id)) = &history_target {
                            if history_cursor.is_none() {
                                if !arguments.json { println!("No older history."); }
                            } else {
                                history_cursor = Box::pin(request(arguments,client,
                                    RuntimeCommand::ReadHistory { task_id: Some(task_id.clone()), agent_id: agent_id.clone(), cursor: history_cursor })).await?;
                            }
                        }
                    } else if let Some(description) = agent_cli::feedback::command(&line) {
                        if let Some((model, cwd)) = &feedback_settings {
                            let config = config.clone(); let coordinator = coordinator.map(str::to_owned);
                            let script = script.to_owned(); let directory = directory.to_owned(); let rex = rex.clone(); let terminal = terminal.clone();
                            let cwd = cwd.clone(); let model = model.clone(); let target = history_target.clone();
                            let description = description.to_owned(); let json = arguments.json;
                            while feedback.try_join_next().is_some() {}
                            feedback.spawn(async move {
                                let client = ClientContext { config: &config, coordinator: coordinator.as_deref(), script: &script, directory: &directory, rex: &rex, terminal: &terminal };
                            let captured = async {
                                let context = feedback_context(&rex, &terminal, cwd, model, target).await?;
                                exchange(client, context.command(description)).await
                            }.await;
                            match captured {
                                Ok(events) => for event in events { if let Err(error) = display(&event, json) { eprintln!("Feedback receipt could not be displayed: {error}"); } },
                                Err(error) => {
                                    let (code, message) = json_error(&error);
                                    emit_failure_or_stderr(
                                        code,
                                        message,
                                        &format!("Feedback could not start: {error}"),
                                        json,
                                    );
                                }
                            }
                            });
                        }
                    } else if !line.trim().is_empty() {
                        write_command(&mut *wire.writer, &RuntimeCommand::SubmitInput {
                            origin: cli_origin(),
                            input_id: uuid::Uuid::new_v4().to_string(), input: line, attachments:None, mode: InputMode::Steer,
                        }).await?;
                    }
                }
                continue;
            }
            signal = tokio::signal::ctrl_c(), if interactive && presentation.is_none() => {
                signal?;
                write_command(&mut *wire.writer, &RuntimeCommand::DetachWorker).await?;
                interactive = false;
                continue;
            }
        };
        let event = decode_coordinator_event(&frame)?;
        acknowledge_feedback_event(directory, &command, &event)?;
        if shown_before {
            match &event {
                RuntimeEventKind::TaskReady { .. } => { ready = true; continue; }
                RuntimeEventKind::ConversationSettings { .. } | RuntimeEventKind::History { .. } => continue,
                RuntimeEventKind::WorkerIdle => { shown_before = false; continue; }
                _ => shown_before = false,
            }
        }
        if let Some(ui) = presentation
            .as_mut()
            .and_then(|view| view.session.as_deref_mut())
        {
            ui.own_request_event(&event)?;
        }
        if let Some(ui) = presentation
            .as_mut()
            .and_then(|view| view.session.as_deref_mut()).filter(|ui|ui.selected.is_none())
        {
            match &event {
                RuntimeEventKind::Failure { message, .. } => {
                    if ui.errors.len() == 8 {
                        ui.errors.pop_front();
                    }
                    ui.errors.push_back(message.clone());
                }
                RuntimeEventKind::TaskReady {
                    conversation_id, ..
                }
                | RuntimeEventKind::MainReady { conversation_id, .. }
                | RuntimeEventKind::Answer {
                    conversation_id, ..
                } => ui.conversation_id = Some(conversation_id.clone()),
                _ => {}
            }
        }
        match &event {
            RuntimeEventKind::MainReady { .. }
            | RuntimeEventKind::Activity { .. }
            | RuntimeEventKind::Message {
                message:
                    agent_cli::protocol::HistoryMessage {
                        role: agent_cli::protocol::HistoryRole::User,
                        ..
                    },
            } => active_turn = true,
            RuntimeEventKind::Answer { .. }
            | RuntimeEventKind::Interrupted
            | RuntimeEventKind::WorkerIdle => active_turn = false,
            _ => {}
        }
        let replayed = if let Some(ui)=presentation.as_mut().and_then(|view|view.session.as_deref_mut()).filter(|ui|ui.selected.is_none()) {
            if let RuntimeEventKind::History{conversation_id,next_cursor,page_complete,..}=&event {
                if ui.initial_replay.is_some() {
                    ui.initial_history.push(event.clone());
                    if *page_complete && let Some(replay)=ui.initial_replay.take() {
                        replay.page(std::mem::take(&mut ui.initial_history))?;
                        if let Some(cursor)=next_cursor {
                            ui.history=Some(chat_history::Job::start(client,conversation_id.clone(),chat_history::Start::Older(cursor.clone()),replay));
                        }else{replay.finish()?;}
                    }
                    true
                }else{false}
            }else{false}
        }else{false};
        // Worker results render through their canonical messages and final answer.
        // Anonymous execution notices must not repeat that result in the same view.
        if let Some(view) = &presentation
            && view.session.as_ref().is_none_or(|ui|ui.selected.is_none())
            && !replayed
            && !matches!(event, RuntimeEventKind::Notice { .. })
        {
            view.handle.event(event.clone())?;
        }
        match event {
            RuntimeEventKind::HostCall { call_id, command } => {
                if let (Some(source), agent_cli::protocol::HostCommand::History { request }) = (&history, *command) {
                    let source = source.clone();
                    reads.spawn(async move {
                        let result = match source.request(request).await {
                            Ok(response) => agent_cli::protocol::HostResult::History { response },
                            Err(error) => agent_cli::protocol::HostResult::Failed { message: error.to_string(), delivery: None },
                        };
                        (call_id, result)
                    });
                    continue;
                }
                write_command(&mut *wire.writer, &RuntimeCommand::HostReply { call_id, result: outdated_coordinator_effect() }).await?;
                let notice = "Update the coordinator so this task's host runs its commands.";
                match &presentation {
                    Some(view) => view.handle.event(RuntimeEventKind::Notice { task_id: None, text: notice.into() })?,
                    None if !arguments.json => eprintln!("{notice}"),
                    None => {}
                }
            }
            RuntimeEventKind::HostCancel { .. } => {}
            RuntimeEventKind::Interrupted => {
                outcome = true;
                if presentation.is_none() {
                    display(&RuntimeEventKind::Interrupted, arguments.json)?;
                }
            }
            RuntimeEventKind::AuthorizationUrl { url } => {
                ensure!(
                    url.starts_with("https://auth.openai.com/"),
                    "Unexpected authorization host"
                );
                let status = std::process::Command::new("open")
                    .args(["-a", "Google Chrome", &url])
                    .status_serialized()
                    .context("Could not open Chrome for ChatGPT sign-in")?;
                ensure!(status.success(), "Chrome did not open");
                eprintln!("Finish ChatGPT sign-in in Chrome.");
            }
            RuntimeEventKind::Failure { code, message } => {
                if let Some(ui) = presentation
                    .as_mut()
                    .and_then(|view| view.session.as_deref_mut())
                {
                    ui.failure_shown = true;
                }
                failure = Some(CoordinatorFailure { code, message });
            }
            RuntimeEventKind::Done => {
                if (lifecycle == RequestLifecycle::Chat || lifecycle.is_view()) && let Some(view) = &presentation && view.session.as_ref().is_none_or(|ui|ui.selected.is_none()) { view.handle.working(false)?; }
                // Text that is typed and not entered sits in the tty's line buffer, where a plain
                // terminal cannot see it. So a release never ends a plain terminal that you have
                // not left. It attaches again, as a terminal that holds unsent input does.
                let released = presentation.is_none() && lifecycle.is_worker() && interactive
                    && failure.is_none() && attached.elapsed() >= SOONEST_RELEASE;
                if !released { break; }
                let next = connection(client, false).await?;
                close_connection(&mut *wire.writer, wire.child.take()).await?;
                wire.writer = next.writer;
                wire.child = next.child;
                reader = FrameReader::new(BufReader::new(next.reader));
                write_command(&mut *wire.writer, &command).await?;
                attached = Instant::now();
                ready = false;
                shown_before = true;
            }
            RuntimeEventKind::MainReady { .. } => {
                ready = true;
                if let Some(ui) = presentation.as_mut().and_then(|view| view.session.as_deref_mut()).filter(|_|lifecycle.input_ready(ready)) {
                    submit_queued(&mut ui.queued, &mut ui.submitted, &mut *wire.writer).await?;
                }
                if arguments.json { display(&event, true)?; }
            }
            RuntimeEventKind::TaskReady { ref title, .. } => {
                ready = true;
                outcome = true;
                if let Some(ui) = presentation
                    .as_mut()
                    .and_then(|view| view.session.as_deref_mut())
                    .filter(|_|lifecycle.input_ready(ready))
                {
                    submit_queued(&mut ui.queued, &mut ui.submitted, &mut *wire.writer).await?;
                } else if arguments.json {
                    display(&event, true)?;
                } else {
                    println!("{title}\n");
                }
            }
            RuntimeEventKind::History {
                ref next_cursor,
                ref conversation_id,
                ..
            } => {
                if let Some(ui) = presentation
                    .as_mut()
                    .and_then(|view| view.session.as_deref_mut()).filter(|ui|ui.selected.is_none())
                {
                    ui.conversation_id = Some(conversation_id.clone());
                }
                history_cursor = next_cursor.clone();
                outcome = true;
                if presentation.is_none() {
                    display(&event, arguments.json)?;
                }
            }
            RuntimeEventKind::WorkerIdle => {
                if presentation.is_some() {
                    continue;
                }
                if arguments.json {
                    display(&event, true)?;
                } else if std::io::stdin().is_terminal() {
                    let mut stdout = tokio::io::stdout();
                    stdout.write_all(b"task> ").await?;
                    stdout.flush().await?;
                }
            }
            RuntimeEventKind::Activity { ref activity }
                if !arguments.json && presentation.is_none() =>
            {
                use agent_cli::protocol::ModelActivity;
                match activity {
                    ModelActivity::Thinking { text } => {
                        if !thinking {
                            eprint!("thinking> ");
                            thinking = true;
                        }
                        eprint!("{text}");
                        std::io::Write::flush(&mut std::io::stderr())?;
                    }
                    ModelActivity::ToolStarted { name, .. } => {
                        if thinking {
                            eprintln!();
                            thinking = false;
                        }
                        eprintln!("[{name}]");
                    }
                    ModelActivity::ToolFinished { .. } => {}
                    ModelActivity::Compaction { active, failed } => {
                        if thinking {
                            eprintln!();
                            thinking = false;
                        }
                        if *failed {
                            eprintln!("Context compaction failed. Saved history is retained.");
                        } else if *active {
                            eprintln!("Compacting context");
                        }
                    }
                }
            }
            RuntimeEventKind::Notice { text, .. } if !arguments.json && presentation.is_none() => {
                outcome = true;
                if !lifecycle.is_worker() && notices == PlainNoticeRoute::Direct {
                    eprintln!("{text}");
                }
            }
            RuntimeEventKind::ImportProgress { ref progress } => {
                outcome = true;
                let key = (
                    import_phase(&progress.phase),
                    progress.threads_seen / 100,
                    progress
                        .threads_imported
                        .saturating_add(progress.threads_unchanged)
                        / 100,
                    progress.items_added / 1000,
                );
                if arguments.json || progress_key.as_ref() != Some(&key) {
                    display(&event, arguments.json)?;
                    progress_key = Some(key);
                }
                if importing && matches!(progress.phase, ImportPhase::Partial) {
                    failure = Some(CoordinatorFailure {
                        code: agent_cli::protocol::ErrorCode::StorageUnavailable,
                        message: format!(
                            "History import is partial ({} gaps); committed history and checkpoints are retained",
                            progress.gap_count
                        ),
                    });
                }
            }
            other => {
                if thinking {
                    eprintln!();
                    thinking = false;
                }
                outcome = true;
                if presentation.is_none() {
                    display(&other, arguments.json)?;
                }
            }
        }
    }
    if let Some(failure) = failure {
        return Err(failure.into());
    }
    ensure!(outcome || lifecycle.is_view(), "Coordinator completed without a result");
    Ok(history_cursor)
    }.await;
    let closed = close_connection(&mut *wire.writer, wire.child).await;
    finish_controls(&mut feedback).await;
    result.and_then(|cursor| closed.map(|()| cursor))
}

fn outdated_coordinator_effect() -> agent_cli::protocol::HostResult {
    agent_cli::protocol::HostResult::Failed {
        delivery: Some(agent_cli::protocol::HostDelivery::NotStarted),
        message: "This terminal no longer runs task commands, so nothing was started. Update the coordinator so the task's host runs them.".into(),
    }
}

fn display(event: &RuntimeEventKind, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(event)?);
        return Ok(());
    }
    match event {
        RuntimeEventKind::FeedbackReady { receipt, .. } => println!(
            "Feedback {}: debugging in the background; results will return to the main chat.",
            receipt.id
        ),
        RuntimeEventKind::Feedback { bundle } => {
            println!("{}", serde_json::to_string_pretty(bundle)?)
        }
        RuntimeEventKind::Interrupted => println!("Interrupted."),
        RuntimeEventKind::ImportProgress { progress } => {
            println!("{}", import_progress_line(progress));
            if matches!(progress.phase, ImportPhase::Complete | ImportPhase::Partial) {
                for gap in progress.gaps.iter().take(3) {
                    eprintln!("  {gap}");
                }
                if progress.gaps.len() > 3 {
                    eprintln!(
                        "  {} more gaps; use --json for details.",
                        progress.gaps.len() - 3
                    );
                }
            }
        }
        RuntimeEventKind::SavedMatches { matches, gaps } => {
            for found in matches {
                println!(
                    "{}  {}\n{}\n",
                    found.conversation_id,
                    found.title,
                    found.excerpt.chars().take(240).collect::<String>()
                );
            }
            for gap in gaps.iter().take(3) {
                eprintln!("Search coverage: {gap}");
            }
            if gaps.len() > 3 {
                eprintln!(
                    "{} more retrieval gaps; use --json for details.",
                    gaps.len() - 3
                );
            }
        }
        RuntimeEventKind::AuthStatus { status } => match status {
            AuthStatus::SignedOut => println!("Not signed in. Run beep-boop login."),
            AuthStatus::NeedsSignIn { .. } => {
                println!("ChatGPT needs sign-in. Run beep-boop login.")
            }
            AuthStatus::Connected { account, .. } => println!(
                "Using ChatGPT plan{}.",
                account
                    .email
                    .as_ref()
                    .map(|email| format!(": {email}"))
                    .unwrap_or_default()
            ),
        },
        RuntimeEventKind::Answer { text, .. } => println!("{text}"),
        RuntimeEventKind::Usage { usage } => {
            print!("{}", usage::format_status(usage, SystemTime::now()))
        }
        RuntimeEventKind::ConversationUsage { usage } => {
            println!("{}", usage::format_conversation(usage))
        }
        RuntimeEventKind::ConversationCompacted {
            conversation_id,
            compacted,
            entry_id,
        } => {
            if *compacted {
                println!(
                    "Compacted conversation {conversation_id}{}.",
                    entry_id
                        .as_deref()
                        .map(|id| format!(" (checkpoint entry {id})"))
                        .unwrap_or_default()
                );
            } else {
                println!("Conversation {conversation_id} had nothing to compact.");
            }
        }
        RuntimeEventKind::History { messages, .. } => {
            use agent_cli::protocol::HistoryRole;
            for message in messages {
                let role = match message.role {
                    HistoryRole::User => "user",
                    HistoryRole::Assistant | HistoryRole::Final => "Beep Boop",
                    HistoryRole::Commentary => "update",
                    HistoryRole::PartialAnswer => "partial answer",
                    HistoryRole::Notice => "notice",
                    HistoryRole::Thinking => "thinking",
                    HistoryRole::Tool => "tool",
                };
                if message.continuation {
                    println!("{}", message.text);
                } else {
                    println!("{role}> {}", message.text);
                }
            }
        }
        RuntimeEventKind::Message { message } => {
            if message.continuation {
                println!("{}", message.text);
            } else {
                println!(
                    "{}> {}",
                    if matches!(message.role, agent_cli::protocol::HistoryRole::User) {
                        "input"
                    } else {
                        "Beep Boop"
                    },
                    message.text
                );
            }
        }
        RuntimeEventKind::InputRejected { message, .. } => eprintln!("Input not saved: {message}"),
        RuntimeEventKind::Tasks { tasks } => {
            for task in tasks {
                println!("{}  {}", task.id, task.title);
            }
        }
        RuntimeEventKind::Sidechat { sidechat } => {
            println!("{}", format_sidechat_line(sidechat));
        }
        RuntimeEventKind::Sidechats { items } => {
            if items.is_empty() {
                println!("No side chats.");
            } else {
                for item in items {
                    println!("{}", format_sidechat_line(item));
                }
            }
        }
        RuntimeEventKind::Resources { resources } => {
            println!("{}", agent_cli::resources::format_inventory(resources));
        }
        RuntimeEventKind::Sources { sources } => {
            println!("{}", agent_cli::source_view::format(sources));
        }
        event @ (RuntimeEventKind::JobsSynced { .. }
        | RuntimeEventKind::JobStatus { .. }
        | RuntimeEventKind::JobRun { .. }
        | RuntimeEventKind::ScheduledJobs { .. }
        | RuntimeEventKind::ScheduledJob { .. }) => {
            if let Some(text) = agent_cli::job_view::event(event) {
                println!("{text}");
            }
        }
        RuntimeEventKind::Task { task, history } => println!("{}\n\n{history}", task.title),
        RuntimeEventKind::TaskGraph { graph } => {
            println!("{}", agent_cli::task_graph_view::format(graph));
        }
        RuntimeEventKind::OwnerWaitsDismissed { results } => {
            println!("{}", agent_cli::task_graph_view::format_dismissals(results));
        }
        RuntimeEventKind::Goal { status } => println!("{}", agent_cli::goal_view::format(status)),
        RuntimeEventKind::Environment {
            nodes,
            online_host_ids,
            ..
        } => {
            for node in nodes {
                println!(
                    "{}  {}  {}",
                    node.host_id,
                    node.name,
                    if online_host_ids.contains(&node.host_id) {
                        "online"
                    } else {
                        "offline"
                    }
                );
            }
        }
        RuntimeEventKind::Notice { text, .. } => println!("{text}"),
        _ => {}
    }
    Ok(())
}

fn format_sidechat_line(summary: &SidechatSummary) -> String {
    let mut badges = Vec::new();
    if summary.pinned {
        badges.push("pinned");
    }
    if summary.archived_at.is_some() {
        badges.push("archived");
    }
    if summary.isolated {
        badges.push("isolated");
    }
    match summary.notifications {
        SidechatNotificationPreference::Inherit => {}
        SidechatNotificationPreference::On => badges.push("alerts:on"),
        SidechatNotificationPreference::Off => badges.push("alerts:off"),
    }
    let suffix = if badges.is_empty() {
        String::new()
    } else {
        format!("  [{}]", badges.join(", "))
    };
    format!(
        "{}  {}  {}{}",
        agent_cli::sidechats::sanitize_terminal_text(&summary.conversation_id),
        agent_cli::sidechats::sanitize_terminal_text(&summary.slug),
        agent_cli::sidechats::sanitize_terminal_text(&summary.title),
        suffix
    )
}

async fn main_input_context(rex: &RexClient, cwd: &Path) -> Result<MainInputContext> {
    Ok(MainInputContext {
        instructions: instructions::project(cwd)?,
        origin_host_id: rex
            .whoami()
            .await
            .ok()
            .map(|identity| identity.host_id.to_string()),
        cwd: cwd.to_string_lossy().into_owned(),
        hosts: Vec::new(),
    })
}

fn import_phase(phase: &ImportPhase) -> u8 {
    match phase {
        ImportPhase::Discovering => 0,
        ImportPhase::Importing => 1,
        ImportPhase::Indexing => 2,
        ImportPhase::Complete => 3,
        ImportPhase::Partial => 4,
    }
}
fn import_phase_name(phase: &ImportPhase) -> &'static str {
    match phase {
        ImportPhase::Discovering => "discovering",
        ImportPhase::Importing => "importing",
        ImportPhase::Indexing => "indexing",
        ImportPhase::Complete => "complete",
        ImportPhase::Partial => "partial",
    }
}

fn import_progress_line(progress: &ImportProgress) -> String {
    format!(
        "{} {}: {} imported, {} unchanged, {} seen; {} items added, {} assets, {} gaps",
        progress.source.label(),
        import_phase_name(&progress.phase),
        progress.threads_imported,
        progress.threads_unchanged,
        progress.threads_seen,
        progress.items_added,
        progress.assets_saved,
        progress.gap_count
    )
}

async fn check_chatgpt_export(
    paths: Vec<PathBuf>,
    json: bool,
    check: bool,
) -> Result<ChatGptHistory> {
    let source = tokio::task::spawn_blocking(move || {
        ChatGptHistory::open(&paths, &mut |step| {
            if !json {
                eprintln!("{step}");
            }
        })
    })
    .await??;
    let summary = source.summary();
    if json && check {
        println!("{}", serde_json::to_string(summary)?);
        return Ok(source);
    }
    eprintln!(
        "ChatGPT export {}: {} conversations ({} archived) in {} shards",
        summary.digest.get(..8).unwrap_or(&summary.digest),
        summary.conversations,
        summary.archived,
        summary.shards
    );
    eprintln!(
        "  {} attachments, {} not in this export",
        summary.attachments, summary.missing_attachments
    );
    eprintln!(
        "  {} system, developer, custom-instruction and hidden messages and code outputs are left out",
        summary.excluded_messages
    );
    if !summary.unsupported.is_empty() {
        let total: u32 = summary.unsupported.iter().map(|kind| kind.count).sum();
        let kinds: Vec<String> = summary
            .unsupported
            .iter()
            .map(|kind| format!("{} × {}", kind.count, kind.content))
            .collect();
        eprintln!(
            "  {total} entries are of a kind this import does not read: {}",
            kinds.join(", ")
        );
    }
    if summary.dropped_library_files > 0 {
        eprintln!(
            "  {} library files have no kept message in this export and are left out",
            summary.dropped_library_files
        );
    }
    if summary.unreferenced_files > 0 {
        eprintln!(
            "  {} files in this export are not named by any imported message and are left out",
            summary.unreferenced_files
        );
    }
    for note in &summary.notes {
        eprintln!("  {note}");
    }
    for problem in &summary.problems {
        eprintln!("  Not imported: {problem}");
    }
    Ok(source)
}

#[cfg(test)]
#[path = "../tests/fixtures/executable.rs"]
mod executable_fixture;

#[cfg(test)]
#[path = "../tests/fixtures/fake_rex.rs"]
mod fake_rex;

#[cfg(test)]
#[path = "../tests/fixtures/hang_limit.rs"]
mod hang_limit;

#[cfg(test)]
use hang_limit::TEST_HANG_LIMIT;

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod tests {
    use crate::{
        Action, Arguments, INTERFACE_ANSWER_WAIT, KeptInput, ModelArgs, TEST_HANG_LIMIT,
        TerminalEnd, UiRecovery, UiRecoveryOwner, UnsavedInput, all_unsent,
        executable_fixture::write_executable, fake_rex, interface_answer, local_service_command,
        present_kept_input, unread_submissions,
    };
    use agent_cli::attachments::AttachmentRef;
    use agent_cli::models::{ModelProvider, ModelSelection, Reasoning};
    use agent_cli::protocol::{ImportPhase, ImportProgress, SearchMode};
    use agent_cli::rex::RexClient;
    use agent_cli::serialized_spawn::SerializedSpawn;
    use agent_cli::tui::{TuiInput, attachments::ComposerInput};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use clap::Parser;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncWriteExt, BufReader};

    fn personal_rex() -> RexClient {
        RexClient::for_process(None).unwrap()
    }

    enum Keyboard {
        Untouched,
        Enter,
        Closed,
    }

    struct Presented {
        screen: String,
        still_waits: bool,
    }

    async fn presented(kept: KeptInput, end: TerminalEnd, keyboard: Keyboard) -> Presented {
        let (mut typist, keys) = tokio::io::duplex(8);
        let typist = match keyboard {
            Keyboard::Untouched => Some(typist),
            Keyboard::Enter => {
                typist.write_all(b"\n").await.unwrap();
                Some(typist)
            }
            Keyboard::Closed => {
                drop(typist);
                None
            }
        };
        let mut screen = Vec::new();
        let still_waits = tokio::time::timeout(
            Duration::from_millis(200),
            present_kept_input(kept, end, &mut screen, BufReader::new(keys)),
        )
        .await
        .is_err();
        drop(typist);
        Presented {
            screen: String::from_utf8(screen).unwrap(),
            still_waits,
        }
    }

    const ASKS_FOR_ENTER: &str = "Press Enter to close this terminal.";
    const STATUS_REPORT_START: &str = "\x1b]7501;";

    /// What the one program status report on a screen says, and the text after it.
    struct StatusReport<'a> {
        state: Option<&'a str>,
        app: Option<&'a str>,
        kind: Option<&'a str>,
        msg: String,
        then_shown: &'a str,
    }

    fn the_status_report(screen: &str) -> StatusReport<'_> {
        let reports: Vec<_> = screen.split(STATUS_REPORT_START).skip(1).collect();
        let [report] = reports.as_slice() else {
            panic!(
                "Expected one program status report, got {}: {screen:?}",
                reports.len()
            );
        };
        let (body, then_shown) = report.split_once("\x1b\\").expect("A report ends in ST");
        let value = |key: &str| {
            body.split(':')
                .filter_map(|pair| pair.split_once('='))
                .find_map(|(name, value)| (name == key).then_some(value))
        };
        let msg = STANDARD
            .decode(value("msg").expect("A report says why"))
            .unwrap();
        StatusReport {
            state: value("state"),
            app: value("app"),
            kind: value("kind"),
            msg: String::from_utf8(msg).unwrap(),
            then_shown,
        }
    }

    fn assert_blocked_on_the_user(screen: &str, msg: &str) {
        let report = the_status_report(screen);
        assert_eq!(
            (report.state, report.app, report.kind),
            (Some("blocked"), Some("beep-boop"), None)
        );
        assert_eq!(report.msg, msg);
        assert_eq!(
            report.then_shown, ASKS_FOR_ENTER,
            "The report comes right before the wait"
        );
    }

    fn saved() -> KeptInput {
        KeptInput::Saved(vec![
            "/state/recovery/tui-draft-1.json".into(),
            "/state/recovery/tui-draft-2.json".into(),
        ])
    }

    fn unsaved(text: &str) -> KeptInput {
        KeptInput::Unsaved(UnsavedInput {
            input: text.into(),
            error: anyhow::anyhow!("The recovery directory is not writable"),
        })
    }

    /// Completes with `answer` after `after`, as a slow interface does.
    async fn answering(after: Duration, answer: &str) -> String {
        tokio::time::sleep(after).await;
        answer.to_owned()
    }

    fn no_signal() -> std::future::Pending<()> {
        std::future::pending()
    }

    const SLOWER_THAN_THE_LIMIT: Duration = Duration::from_millis(1500);
    const SIGNAL_AFTER: Duration = Duration::from_millis(300);
    const TIMER_SLACK: Duration = Duration::from_millis(400);

    #[tokio::test]
    async fn a_terminal_that_ended_by_itself_waits_for_a_slow_interface() {
        assert!(SLOWER_THAN_THE_LIMIT > INTERFACE_ANSWER_WAIT);
        let (answer, end) = interface_answer(
            answering(SLOWER_THAN_THE_LIMIT, "An unsent note"),
            TerminalEnd::Own,
            no_signal(),
        )
        .await;
        assert_eq!(answer.as_deref(), Some("An unsent note"));
        assert!(end == TerminalEnd::Own, "No signal arrived");
    }

    #[tokio::test]
    async fn after_a_signal_a_terminal_gives_a_slow_interface_only_the_limit() {
        let started = Instant::now();
        let (answer, end) = interface_answer(
            answering(SLOWER_THAN_THE_LIMIT, "An unsent note"),
            TerminalEnd::Signal,
            no_signal(),
        )
        .await;
        assert_eq!(answer, None);
        assert!(end == TerminalEnd::Signal);
        let waited = started.elapsed();
        assert!(
            (INTERFACE_ANSWER_WAIT..INTERFACE_ANSWER_WAIT + TIMER_SLACK).contains(&waited),
            "{waited:?}"
        );
    }

    #[tokio::test]
    async fn a_signal_during_the_wait_of_an_own_end_gives_the_interface_the_limit_more() {
        let started = Instant::now();
        let (answer, end) = interface_answer(
            std::future::pending::<String>(),
            TerminalEnd::Own,
            tokio::time::sleep(SIGNAL_AFTER),
        )
        .await;
        assert_eq!(answer, None);
        assert!(end == TerminalEnd::Signal, "The terminal must not hold");
        let waited = started.elapsed();
        let limit = SIGNAL_AFTER + INTERFACE_ANSWER_WAIT;
        assert!((limit..limit + TIMER_SLACK).contains(&waited), "{waited:?}");

        let within_the_limit = SIGNAL_AFTER + INTERFACE_ANSWER_WAIT / 2;
        let (answer, end) = interface_answer(
            answering(within_the_limit, "An unsent note"),
            TerminalEnd::Own,
            tokio::time::sleep(SIGNAL_AFTER),
        )
        .await;
        assert_eq!(answer.as_deref(), Some("An unsent note"));
        assert!(end == TerminalEnd::Signal, "The terminal must not hold");
    }

    #[tokio::test]
    async fn a_terminal_that_kept_nothing_ends_at_once_and_shows_nothing() {
        let shown = presented(KeptInput::Nothing, TerminalEnd::Own, Keyboard::Untouched).await;
        assert!(!shown.still_waits);
        assert_eq!(
            shown.screen, "",
            "A terminal that does not wait reports nothing"
        );
    }

    #[tokio::test]
    async fn a_terminal_that_saved_unsent_input_names_each_file_and_waits_for_a_line() {
        let shown = presented(saved(), TerminalEnd::Own, Keyboard::Untouched).await;
        assert!(shown.still_waits, "The pane must stay until Enter");
        assert!(shown.screen.contains("/state/recovery/tui-draft-1.json"));
        assert!(shown.screen.contains("/state/recovery/tui-draft-2.json"));
        assert!(shown.screen.ends_with(ASKS_FOR_ENTER), "{}", shown.screen);
        assert_blocked_on_the_user(
            &shown.screen,
            "Unsent input saved. Press Enter to close this terminal.",
        );

        let shown = presented(saved(), TerminalEnd::Own, Keyboard::Enter).await;
        assert!(!shown.still_waits, "Enter must close the terminal");
    }

    #[tokio::test]
    async fn a_terminal_that_could_not_save_shows_the_input_and_waits_for_a_line() {
        let note = "An unsent note";
        let shown = presented(unsaved(note), TerminalEnd::Own, Keyboard::Untouched).await;
        assert!(shown.still_waits, "The pane must stay until Enter");
        assert!(
            shown
                .screen
                .contains("The recovery directory is not writable")
        );
        assert!(shown.screen.contains(note), "{}", shown.screen);
        assert!(shown.screen.ends_with(ASKS_FOR_ENTER), "{}", shown.screen);
        assert_blocked_on_the_user(
            &shown.screen,
            "Unsent input could not be saved. Copy it, then press Enter.",
        );

        let shown = presented(unsaved(note), TerminalEnd::Own, Keyboard::Enter).await;
        assert!(!shown.still_waits, "Enter must close the terminal");

        let shown = presented(unsaved(""), TerminalEnd::Own, Keyboard::Untouched).await;
        assert!(
            !shown.still_waits,
            "A terminal with no input to show does not wait"
        );
        assert!(
            shown
                .screen
                .contains("The recovery directory is not writable")
        );
        assert!(
            !shown.screen.contains(STATUS_REPORT_START),
            "A terminal that does not wait reports nothing: {}",
            shown.screen
        );
    }

    #[tokio::test]
    async fn the_end_of_stdin_ends_the_wait_of_a_terminal_that_kept_input() {
        let shown = presented(saved(), TerminalEnd::Own, Keyboard::Closed).await;
        assert!(!shown.still_waits);
        assert!(shown.screen.ends_with(ASKS_FOR_ENTER), "{}", shown.screen);
    }

    #[tokio::test]
    async fn a_terminal_that_a_signal_ended_with_saved_or_no_input_does_not_wait() {
        let shown = presented(saved(), TerminalEnd::Signal, Keyboard::Untouched).await;
        assert!(!shown.still_waits);
        assert!(shown.screen.contains("/state/recovery/tui-draft-1.json"));
        assert!(shown.screen.contains("/state/recovery/tui-draft-2.json"));
        assert!(!shown.screen.contains(ASKS_FOR_ENTER), "{}", shown.screen);
        assert!(
            !shown.screen.contains(STATUS_REPORT_START),
            "{}",
            shown.screen
        );

        let shown = presented(unsaved(""), TerminalEnd::Signal, Keyboard::Untouched).await;
        assert!(!shown.still_waits);
        assert!(
            shown
                .screen
                .contains("The recovery directory is not writable")
        );
        assert!(
            !shown.screen.contains(STATUS_REPORT_START),
            "{}",
            shown.screen
        );
    }

    #[test]
    fn keys_typed_after_the_last_read_keep_only_what_a_person_typed() {
        use crate::typed_text;
        assert_eq!(
            typed_text("Check the café ✓".as_bytes()).as_deref(),
            Some("Check the café ✓")
        );
        assert_eq!(
            typed_text(b"Tag teh\x7f\x7fhe build\r").as_deref(),
            Some("Tag the build\n")
        );
        let replies_around_a_note = [
            &b"\x1b[I\x1b[O"[..],
            b"\x1b[<0;12;5M\x1b[<0;12;5m",
            b"\x1b[12;34R",
            b"\x1bOA\x1b[27u",
            b"\x1b]11;rgb:0000/0000/0000\x07",
            b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
            b"\x1bP>|terminal 1.0\x1b\\",
            b"note",
            b"\x1b[200~ pasted\x1b[201~",
            b"\x1b[?62;4c",
        ]
        .concat();
        assert_eq!(
            typed_text(&replies_around_a_note).as_deref(),
            Some("note pasted")
        );
        assert_eq!(typed_text(b""), None);
        assert_eq!(typed_text(b"\x1b[I\x1b[12;34R\x1b]11;rgb:0/0/0\x07"), None);
        assert_eq!(typed_text(b"\r \x1b[O"), None);
        assert_eq!(typed_text(b"\x1b]11;rgb:0000/00"), None, "a cut reply");
    }

    #[test]
    fn inputs_sent_after_the_last_read_are_kept_for_recovery_in_order() {
        use crate::unread_submissions;
        use agent_cli::{protocol::InputMode, tui::TuiInput};
        let (sender, mut inputs) = tokio::sync::mpsc::unbounded_channel();
        sender
            .send(TuiInput::Submit("Check the release notes".into()))
            .unwrap();
        sender.send(TuiInput::Interrupt).unwrap();
        sender
            .send(TuiInput::Queue("Then tag the build".into()))
            .unwrap();
        let kept: Vec<_> = unread_submissions(&mut inputs)
            .into_iter()
            .map(|queued| (queued.input.text, queued.mode))
            .collect();
        assert_eq!(
            kept,
            [
                ("Check the release notes".to_owned(), InputMode::Steer),
                ("Then tag the build".to_owned(), InputMode::FollowUp),
            ]
        );
    }

    #[tokio::test]
    async fn a_failed_flush_keeps_unsent_inputs_in_the_order_they_were_typed() {
        use crate::{QueuedInput, submit_queued, unplaced_inputs, unread_submissions};
        use agent_cli::{protocol::InputMode, tui::TuiInput};
        use std::collections::VecDeque;
        let typed = |text: &str| QueuedInput {
            id: text.to_owned(),
            input: text.into(),
            mode: InputMode::Steer,
        };
        let mut queued = VecDeque::from([typed("first"), typed("second")]);
        let mut submitted = VecDeque::new();
        let (mut coordinator, closed) = tokio::io::duplex(1);
        drop(closed);
        submit_queued(&mut queued, &mut submitted, &mut coordinator)
            .await
            .expect_err("The coordinator's connection is closed");
        let (sender, mut inputs) = tokio::sync::mpsc::unbounded_channel();
        sender.send(TuiInput::Submit("third".into())).unwrap();
        let orphaned = [typed("zeroth")];
        let kept: Vec<_> = unplaced_inputs(
            &orphaned,
            &submitted,
            &queued,
            unread_submissions(&mut inputs),
        )
        .into_iter()
        .map(|queued| queued.input.text)
        .collect();
        assert_eq!(kept, ["zeroth", "first", "second", "third"]);
    }

    #[test]
    fn feedback_sent_after_the_last_read_is_kept_with_its_attachments_and_shown_if_the_save_fails()
    {
        let screenshot = AttachmentRef {
            id: "attachment-1".into(),
            name: "frozen-pane.png".into(),
            media_type: "image/png".into(),
            size_bytes: 12,
            sha256: "0".repeat(64),
        };
        let (sender, mut inputs) = tokio::sync::mpsc::unbounded_channel();
        sender.send(TuiInput::Submit("first".into())).unwrap();
        sender
            .send(TuiInput::Feedback(ComposerInput {
                text: "The pane froze".into(),
                attachments: vec![screenshot.clone()],
                ..ComposerInput::default()
            }))
            .unwrap();
        sender.send(TuiInput::Queue("third".into())).unwrap();
        let kept = unread_submissions(&mut inputs);
        let texts: Vec<_> = kept.iter().map(|input| input.input.text.as_str()).collect();
        assert_eq!(texts, ["first", "/feedback The pane froze", "third"]);
        assert_eq!(kept[1].input.attachments, [screenshot]);

        let shown = all_unsent(vec![UiRecovery {
            owner: UiRecoveryOwner::Conversation {
                conversation_id: "1".into(),
            },
            draft: ComposerInput::default(),
            queued_inputs: kept,
        }]);
        assert_eq!(shown.text, "first\n/feedback The pane froze\nthird");
        assert_eq!(shown.attachment_count(), 1);
    }

    #[tokio::test]
    async fn a_terminal_that_a_signal_ended_with_unsaved_input_shows_it_and_waits_for_a_line() {
        let note = "An unsent note";
        let shown = presented(unsaved(note), TerminalEnd::Signal, Keyboard::Untouched).await;
        assert!(shown.still_waits, "The input would leave with the pane");
        assert!(shown.screen.contains(note), "{}", shown.screen);
        assert!(shown.screen.ends_with(ASKS_FOR_ENTER), "{}", shown.screen);
        assert_blocked_on_the_user(
            &shown.screen,
            "Unsent input could not be saved. Copy it, then press Enter.",
        );

        let shown = presented(unsaved(note), TerminalEnd::Signal, Keyboard::Enter).await;
        assert!(!shown.still_waits, "Enter must close the terminal");

        let shown = presented(unsaved(note), TerminalEnd::Signal, Keyboard::Closed).await;
        assert!(!shown.still_waits, "A gone terminal must not hold the wait");
    }

    #[tokio::test]
    async fn the_active_work_watch_opens_its_stream_again_with_growing_pauses_and_tells_the_view() {
        use crate::{WorkWatchUpdate, keep_task_graph_watch};
        use agent_cli::{
            protocol::{ErrorCode, RuntimeEventKind, TaskGraphSnapshot},
            runtime::{FrameReader, Wire},
        };
        use std::collections::VecDeque;
        use tokio::io::{AsyncWriteExt, BufReader};

        enum Coordinator {
            Unreachable,
            Answers(Vec<RuntimeEventKind>),
        }
        let snapshot = |omitted| RuntimeEventKind::TaskGraph {
            graph: TaskGraphSnapshot {
                graph_version: None,
                omitted_work: None,
                nodes: vec![],
                conversations: vec![],
                omitted,
                work: vec![],
            },
        };
        let predates_the_stream = || Coordinator::Answers(Vec::new());
        let mut coordinators = VecDeque::from([
            Coordinator::Answers(vec![snapshot(1)]),
            Coordinator::Unreachable,
            Coordinator::Unreachable,
            predates_the_stream(),
            predates_the_stream(),
            predates_the_stream(),
            predates_the_stream(),
            Coordinator::Answers(vec![
                snapshot(2),
                RuntimeEventKind::Failure {
                    code: ErrorCode::InvalidRequest,
                    message: "The task graph is too large to send".into(),
                },
            ]),
            Coordinator::Answers(vec![snapshot(3)]),
        ]);
        let mut servers = Vec::new();
        let mut pauses = Vec::new();
        let mut shown = Vec::new();

        let closed = keep_task_graph_watch(
            || {
                let events = match coordinators.pop_front().unwrap() {
                    Coordinator::Unreachable => {
                        return std::future::ready(Err(anyhow::anyhow!("Connection refused")));
                    }
                    Coordinator::Answers(events) => events,
                };
                let (client, server) = tokio::io::duplex(64 * 1024);
                servers.push(tokio::spawn(async move {
                    let (reader, mut writer) = tokio::io::split(server);
                    let mut reader = FrameReader::new(BufReader::new(reader));
                    let command = reader.next_frame().await.unwrap().unwrap();
                    for event in events {
                        writer
                            .write_all(&serde_json::to_vec(&event).unwrap())
                            .await
                            .unwrap();
                        writer.write_all(b"\n").await.unwrap();
                    }
                    String::from_utf8(command).unwrap()
                }));
                let (reader, writer) = tokio::io::split(client);
                std::future::ready(Ok(Wire {
                    reader: Box::new(reader),
                    writer: Box::new(writer),
                    child: None,
                }))
            },
            |pause| {
                pauses.push(pause.as_secs());
                std::future::ready(())
            },
            |update| {
                shown.push(match update {
                    WorkWatchUpdate::Graph(graph) if graph.omitted == 3 => {
                        anyhow::bail!("The terminal interface is closed")
                    }
                    WorkWatchUpdate::Graph(graph) => format!("snapshot {}", graph.omitted),
                    WorkWatchUpdate::Stream(stream) => format!("{stream:?}"),
                    WorkWatchUpdate::Notice(text) => text,
                });
                Ok(())
            },
        )
        .await;

        assert!(closed.is_err(), "the watch must end when its view closes");
        assert_eq!(pauses, [1, 2, 4, 8, 16, 30, 30, 1]);
        assert_eq!(
            shown,
            [
                "snapshot 1",
                "Lost",
                "Lost",
                "Live active work updates unavailable: Connection refused",
                "Lost",
                "Unreported",
                "Unreported",
                "Unreported",
                "Unreported",
                "snapshot 2",
                "Lost",
                "Active work updates unavailable: The task graph is too large to send",
            ]
        );
        assert!(coordinators.is_empty());
        for server in servers {
            assert_eq!(
                server.await.unwrap(),
                "{\"type\":\"watch_task_graph\"}\n",
                "each new stream must ask for the task graph again"
            );
        }
    }

    #[tokio::test]
    async fn tool_details_read_uses_only_the_shared_request_and_closes_the_action_socket() {
        use agent_cli::{
            native::{ToolDetailContent, ToolDetails},
            protocol::{RuntimeCommand, RuntimeEventKind, ToolStatus},
            runtime::FrameReader,
            tui::activity::ToolDetailRequest,
        };
        use tokio::{
            io::{AsyncWriteExt, BufReader},
            net::UnixListener,
        };
        for (recorded, scoped) in [(true, false), (false, true)] {
            let directory = tempfile::tempdir().unwrap();
            let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = stream.into_split();
                let mut reader = FrameReader::new(BufReader::new(reader));
                let command: RuntimeCommand =
                    serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
                assert!(
                    matches!(command, RuntimeCommand::ReadToolDetails { entry_id, call_id, task_id, agent_id, .. } if entry_id == "42" && call_id == "call-example" && task_id.is_some() == scoped && agent_id.as_deref() == scoped.then_some("delegate-example"))
                );
                let details = if recorded {
                    ToolDetails::Available {
                        call_id: "call-example".into(),
                        name: "exec".into(),
                        status: ToolStatus::Failed,
                        input: ToolDetailContent::Text {
                            text: "printf 'example command'".into(),
                            truncated: false,
                        },
                        output: ToolDetailContent::Text {
                            text: "exit_code: 1\nexample failure".into(),
                            truncated: true,
                        },
                    }
                } else {
                    ToolDetails::Unavailable {
                        call_id: "call-example".into(),
                    }
                };
                for event in [
                    RuntimeEventKind::ToolDetails { details },
                    RuntimeEventKind::Done,
                ] {
                    writer
                        .write_all(&serde_json::to_vec(&event).unwrap())
                        .await
                        .unwrap();
                    writer.write_all(b"\n").await.unwrap();
                }
                assert!(
                    reader.next_frame().await.unwrap().is_none(),
                    "completed action must close its connection"
                );
            });
            let request = ToolDetailRequest {
                id: uuid::Uuid::new_v4(),
                entry_id: "42".into(),
                call_id: "call-example".into(),
            };
            let config = agent_cli::config::ClientConfig::default();
            let details = crate::read_tool_details(
                crate::ClientContext {
                    config: &config,
                    coordinator: None,
                    script: Path::new("/example/unused-runtime"),
                    directory: directory.path(),
                    rex: &personal_rex(),
                    terminal: &personal_rex(),
                },
                &request,
                scoped.then(|| {
                    (
                        "11111111-1111-4111-8111-111111111111".parse().unwrap(),
                        Some("delegate-example".into()),
                    )
                }),
            )
            .await
            .unwrap();
            if recorded {
                assert!(
                    matches!(details, ToolDetails::Available { name, status: ToolStatus::Failed, input: ToolDetailContent::Text { text: input, truncated: false }, output: ToolDetailContent::Text { text: output, truncated: true }, .. } if name == "exec" && input == "printf 'example command'" && output == "exit_code: 1\nexample failure")
                );
            } else {
                assert!(
                    matches!(details, ToolDetails::Unavailable { call_id } if call_id == request.call_id)
                );
            }
            tokio::time::timeout(TEST_HANG_LIMIT, server)
                .await
                .unwrap()
                .unwrap();
        }
    }

    #[tokio::test]
    async fn canceling_tool_details_closes_the_inflight_action_connection() {
        use agent_cli::{
            protocol::RuntimeCommand, runtime::FrameReader, tui::activity::ToolDetailRequest,
        };
        use tokio::{io::BufReader, net::UnixListener};
        let directory = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let (observed, command_received) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = FrameReader::new(BufReader::new(stream));
            let command: RuntimeCommand =
                serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
            assert!(matches!(command, RuntimeCommand::ReadToolDetails { .. }));
            observed.send(()).unwrap();
            assert!(
                reader.next_frame().await.unwrap().is_none(),
                "canceling the owner must close its action socket"
            );
        });
        let path = directory.path().to_owned();
        let mut controls = tokio::task::JoinSet::new();
        let task = controls.spawn(async move {
            let config = agent_cli::config::ClientConfig::default();
            let request = ToolDetailRequest {
                id: uuid::Uuid::new_v4(),
                entry_id: "42".into(),
                call_id: "call-example".into(),
            };
            crate::read_tool_details(
                crate::ClientContext {
                    config: &config,
                    coordinator: None,
                    script: Path::new("/example/unused-runtime"),
                    directory: &path,
                    rex: &personal_rex(),
                    terminal: &personal_rex(),
                },
                &request,
                None,
            )
            .await
        });
        tokio::time::timeout(TEST_HANG_LIMIT, command_received)
            .await
            .unwrap()
            .unwrap();
        task.abort();
        assert!(
            controls
                .join_next()
                .await
                .unwrap()
                .unwrap_err()
                .is_cancelled()
        );
        tokio::time::timeout(TEST_HANG_LIMIT, server)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn tasks_graph_is_one_typed_snapshot_request() {
        use crate::TasksAction;
        use agent_cli::{protocol::RuntimeCommand, runtime::lifecycle::RequestLifecycle};
        let parsed = Arguments::try_parse_from(["agent", "--json", "tasks", "graph"]).unwrap();
        assert!(parsed.json);
        assert!(matches!(
            parsed.command,
            Some(Action::Tasks {
                command: TasksAction::Graph
            })
        ));
        assert_eq!(
            serde_json::to_string(&RuntimeCommand::ReadTaskGraph {
                graph_version: None
            })
            .unwrap(),
            r#"{"type":"read_task_graph"}"#
        );
        assert_eq!(
            RequestLifecycle::for_command(&RuntimeCommand::ReadTaskGraph {
                graph_version: None
            }),
            Some(RequestLifecycle::Once)
        );
    }

    #[test]
    fn tasks_transfer_parses_typed_target_host_and_optional_cwd() {
        use crate::TasksAction;
        use agent_cli::{protocol::RuntimeCommand, runtime::lifecycle::RequestLifecycle};
        let task_id = "11111111-1111-4111-8111-111111111111";
        let parsed = Arguments::try_parse_from([
            "agent",
            "--json",
            "tasks",
            "transfer",
            task_id,
            "--host",
            "linux-vm",
            "--cwd",
            "/srv/work",
        ])
        .unwrap();
        assert!(parsed.json);
        assert!(matches!(
            parsed.command,
            Some(Action::Tasks {
                command: TasksAction::Transfer { .. }
            })
        ));
        let command = RuntimeCommand::TransferTask {
            task_id: task_id.parse().unwrap(),
            host: "linux-vm".into(),
            cwd: Some("/srv/work".into()),
        };
        assert_eq!(
            RequestLifecycle::for_command(&command),
            Some(RequestLifecycle::Once)
        );
        assert!(
            serde_json::to_string(&command)
                .unwrap()
                .contains("transfer_task")
        );
    }

    #[test]
    fn tasks_waits_and_dismiss_parse_and_reject_task_ids_with_stale() {
        use crate::TasksAction;
        let fee = "8f4bb2a1-55d3-4c56-9e0a-2b1c3d4e5f60";
        let lease = "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5";
        let parse = |arguments: &[&str]| {
            Arguments::try_parse_from(["agent", "tasks"].iter().chain(arguments))
                .map(|parsed| parsed.command)
        };
        assert!(matches!(
            parse(&["waits"]).unwrap(),
            Some(Action::Tasks {
                command: TasksAction::Waits { stale: false }
            })
        ));
        assert!(matches!(
            parse(&["waits", "--stale"]).unwrap(),
            Some(Action::Tasks {
                command: TasksAction::Waits { stale: true }
            })
        ));
        let Some(Action::Tasks {
            command:
                TasksAction::Dismiss {
                    task_ids,
                    stale,
                    reason,
                },
        }) = parse(&["dismiss", fee, lease, "--reason", "Paid by hand"]).unwrap()
        else {
            panic!("Expected a dismissal of the named tasks")
        };
        assert_eq!(task_ids, [fee.parse().unwrap(), lease.parse().unwrap()]);
        assert!(!stale);
        assert_eq!(reason.as_deref(), Some("Paid by hand"));
        assert!(matches!(
            parse(&["dismiss", "--stale"]).unwrap(),
            Some(Action::Tasks {
                command: TasksAction::Dismiss { stale: true, reason: None, ref task_ids },
            }) if task_ids.is_empty()
        ));
        for refused in [
            &["dismiss", fee, "--stale"][..],
            &["dismiss"],
            &["dismiss", fee, "--reason", ""],
            &["dismiss", "not-a-task"],
        ] {
            assert!(parse(refused).is_err(), "{refused:?} must be a usage error");
        }
    }

    #[test]
    fn feedback_cli_reads_a_typed_private_bundle_without_starting_chat() {
        use crate::FeedbackAction;
        let parsed = Arguments::try_parse_from(["agent", "--json", "feedback", "latest"]).unwrap();
        assert!(parsed.json);
        assert!(matches!(
            parsed.command,
            Some(Action::Feedback {
                command: FeedbackAction::Latest
            })
        ));
        let parsed =
            Arguments::try_parse_from(["agent", "feedback", "show", "example-id"]).unwrap();
        assert!(
            matches!(parsed.command, Some(Action::Feedback { command: FeedbackAction::Show { id } }) if id == "example-id")
        );
        assert!(Arguments::try_parse_from(["agent", "feedback", "upload"]).is_err());
    }

    #[tokio::test]
    async fn feedback_capture_keeps_bounded_text_when_rendered_export_is_too_large() {
        use std::os::unix::fs::PermissionsExt;
        const CHILD: &str = "AGENT_TEST_FEEDBACK_CAPTURE_CASE";
        const TEST: &str =
            "tests::feedback_capture_keeps_bounded_text_when_rendered_export_is_too_large";
        const SESSION: &str = "session:11111111-1111-4111-8111-111111111111";
        const BLOCK: &str = "block:33333333-3333-4333-8333-333333333333";
        if let Ok(case) = std::env::var(CHILD) {
            let directory = tempfile::tempdir().unwrap();
            let binding = agent_cli::protocol::WorkerRef {
                host_id: "44444444-4444-4444-8444-444444444444".into(),
                session_id: SESSION.into(),
                window_id: "window:22222222-2222-4222-8222-222222222222".into(),
                block_id: BLOCK.into(),
                rex_instance_id: None,
            };
            let capture =
                crate::capture_feedback_view(&personal_rex(), directory.path(), &binding).await;
            if matches!(case.as_str(), "html" | "remote_limit" | "local_limit") {
                let capture = capture.expect("feedback must retain a usable terminal attachment");
                let (name, expected) = if case == "html" {
                    ("terminal-view.html", "<pre>Current task view 🦀</pre>\n")
                } else {
                    ("terminal-view.txt", "Current task view 🦀\n")
                };
                assert_eq!(capture.path.file_name().unwrap(), name);
                assert_eq!(std::fs::read_to_string(&capture.path).unwrap(), expected);
                assert_eq!(
                    std::fs::metadata(&capture.path)
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o600
                );
                let folder = capture.path.parent().unwrap().to_owned();
                assert_eq!(
                    std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777,
                    0o700
                );
                drop(capture);
                assert!(
                    !folder.exists(),
                    "temporary attachment must be removed after use"
                );
            } else {
                assert!(capture.is_err());
                assert!(!directory.path().join("feedback-views").exists());
            }
            return;
        }
        for case in [
            "remote_limit",
            "html",
            "local_limit",
            "missing",
            "failed",
            "text_limit",
            "invalid_text",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let program = directory.path().join("rex");
            write_executable(
                &program,
                r#"#!/bin/sh
set -eu
[ -z "${REX_SESSION-}" ] && [ -z "${REX_BLOCK-}" ] && [ -z "${REX_CLIENT-}" ]
for arg do
  if [ "$arg" = "com.superlogical.terminal.format" ]; then
    printf 'Error: stream response "control-1" failed: netapi: no handler for method "com.superlogical.terminal.format" (status=404 code=method_not_found)\n' >&2
    exit 3
  fi
done
[ "$1" = --autostart=false ] && [ "$2" = --timeout ] && [ "$3" = 8s ]
[ "$4" = capture ] && [ "$5" = --session ] && [ "$6" = session:11111111-1111-4111-8111-111111111111 ]
[ "$7" = --block ] && [ "$8" = block:33333333-3333-4333-8333-333333333333 ]
[ "$9" = --format ]
shift 9
format=$1
[ "$2" = --trim ]
printf '%s\n' "$format" >> "$AGENT_TEST_FEEDBACK_CAPTURE_CALLS"
oversize() {
  block=$(printf '%01024d' 0)
  i=0
  while [ "$i" -lt 1024 ]; do printf '%s' "$block"; i=$((i + 1)); done
  printf x
}
if [ "$format" = html ]; then
  case "$AGENT_TEST_FEEDBACK_CAPTURE_CASE" in
    html) printf '<pre>Current task view 🦀</pre>\n'; exit 0 ;;
    missing) printf 'Error: no such session (status=404 code=session_not_found)\n' >&2; exit 1 ;;
    failed) printf 'Error: deadline exceeded\n' >&2; exit 1 ;;
    local_limit) oversize; exit 0 ;;
    *) printf 'Error: control response exceeds 1048576 bytes (status=413 code=too_large)\n' >&2; exit 1 ;;
  esac
fi
[ "$format" = text ]
case "$AGENT_TEST_FEEDBACK_CAPTURE_CASE" in
  text_limit) oversize ;;
  invalid_text) printf '\377' ;;
  *) printf 'Current task view 🦀\n' ;;
esac
"#,
            );
            let calls = directory.path().join("calls");
            let path = std::env::join_paths(std::iter::once(directory.path().to_owned()).chain(
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
            ))
            .unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST, "--nocapture"])
                .env(CHILD, case)
                .env("AGENT_TEST_FEEDBACK_CAPTURE_CALLS", &calls)
                .env("PATH", path)
                .env("REX_SESSION", "unrelated-session")
                .env("REX_BLOCK", "unrelated-pane")
                .env("REX_CLIENT", "unrelated-client")
                .output_serialized()
                .unwrap();
            assert!(
                output.status.success(),
                "{case}:\n{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            let actual = std::fs::read_to_string(calls).unwrap();
            let expected = if matches!(case, "html" | "missing" | "failed") {
                "html\n"
            } else {
                "html\ntext\n"
            };
            assert_eq!(actual, expected, "{case}");
        }
    }

    fn attachment_feedback_command(id: uuid::Uuid) -> agent_cli::protocol::RuntimeCommand {
        let context = agent_cli::feedback::FeedbackContext {
            origin_host_id: "11111111-1111-4111-8111-111111111111".into(),
            cwd: "/example/project".into(),
            conversation_id: Some("fixture".into()),
            task_id: None,
            agent_id: None,
            model: None,
            binding: None,
            draft: "Keep this draft".into(),
            queued_inputs: Vec::new(),
            client_errors: Vec::new(),
            truncated: None,
            attachments: Some(vec![agent_cli::attachments::AttachmentRef {
                id: "22222222-2222-4222-8222-222222222222".into(),
                name: "terminal-view.html".into(),
                media_type: "text/html".into(),
                size_bytes: 13,
                sha256: "a".repeat(64),
            }]),
        };
        let mut command = context.command("The composer is clipped".into());
        let agent_cli::protocol::RuntimeCommand::Feedback { input_id, .. } = &mut command else {
            panic!("Expected feedback")
        };
        *input_id = Some(id.to_string());
        command
    }

    #[test]
    fn feedback_retry_retains_exact_attachment_receipts_and_report_identity_privately() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4();
        let command = attachment_feedback_command(id);
        crate::write_feedback_submission(directory.path(), id, &command).unwrap();
        let restored = crate::read_feedback_submission(directory.path(), id).unwrap();
        assert_eq!(
            serde_json::to_vec(&restored).unwrap(),
            serde_json::to_vec(&command).unwrap()
        );
        let parsed =
            Arguments::try_parse_from(["agent", "feedback", "retry", &id.to_string()]).unwrap();
        assert!(
            matches!(parsed.command,Some(Action::Feedback {command:crate::FeedbackAction::Retry {id:saved}}) if saved==id)
        );
        assert!(Arguments::try_parse_from(["agent", "feedback", "retry", "../other"]).is_err());
        let path = directory
            .path()
            .join("feedback-outbox")
            .join(format!("{id}.json"));
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        crate::acknowledge_feedback_submission(directory.path(), "not-an-id");
        assert!(path.exists());
        let mut receipt = agent_cli::protocol::RuntimeEventKind::FeedbackReady {
            input_id: None,
            receipt: agent_cli::feedback::FeedbackReceipt {
                id: "fixture-report".into(),
                path: "/example/private/feedback.json".into(),
                task_id: "33333333-3333-4333-8333-333333333333".parse().unwrap(),
                agent_id: None,
            },
        };
        assert!(crate::acknowledge_feedback_event(directory.path(), &command, &receipt).is_err());
        assert!(
            path.exists(),
            "A missing input identity must not acknowledge this report"
        );
        let agent_cli::protocol::RuntimeEventKind::FeedbackReady { input_id, .. } = &mut receipt
        else {
            panic!("Expected receipt")
        };
        *input_id = Some(id.to_string());
        crate::acknowledge_feedback_event(directory.path(), &command, &receipt).unwrap();
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn a_feedback_ready_receipt_confirms_admission_even_without_a_done_frame() {
        use agent_cli::{
            protocol::{RuntimeCommand, RuntimeEventKind},
            runtime::FrameReader,
        };
        use tokio::{io::AsyncWriteExt, net::UnixListener};
        let directory = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let id = uuid::Uuid::new_v4();
        let command = attachment_feedback_command(id);
        crate::write_feedback_submission(directory.path(), id, &command).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = FrameReader::new(tokio::io::BufReader::new(reader));
            let command: RuntimeCommand =
                serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
            assert!(
                matches!(command,RuntimeCommand::Feedback {input_id:Some(saved),context,..} if saved==id.to_string() && context.attachments.as_ref().is_some_and(|attachments|attachments.len()==1))
            );
            let event = RuntimeEventKind::FeedbackReady {
                input_id: Some(id.to_string()),
                receipt: agent_cli::feedback::FeedbackReceipt {
                    id: "fixture-report".into(),
                    path: "/example/private/feedback.json".into(),
                    task_id: "33333333-3333-4333-8333-333333333333".parse().unwrap(),
                    agent_id: None,
                },
            };
            writer
                .write_all(&serde_json::to_vec(&event).unwrap())
                .await
                .unwrap();
            writer.write_all(b"\n").await.unwrap();
        });
        let events = crate::exchange(
            crate::ClientContext {
                config: &agent_cli::config::ClientConfig::default(),
                coordinator: None,
                script: Path::new("/example/unused-runtime"),
                directory: directory.path(),
                rex: &personal_rex(),
                terminal: &personal_rex(),
            },
            command,
        )
        .await
        .unwrap();
        assert!(matches!(
            events.last(),
            Some(RuntimeEventKind::FeedbackReady { .. })
        ));
        assert!(crate::read_feedback_submission(directory.path(), id).is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn attachment_upload_keeps_one_chunk_connection_and_preserves_partial_preparation() {
        use agent_cli::{
            attachments::{
                ATTACHMENT_CHUNK_BYTES, AttachmentRef, AttachmentRequest, AttachmentResponse,
            },
            protocol::{RuntimeCommand, RuntimeEventKind},
            runtime::FrameReader,
            tui::attachments::{ComposerFile, ComposerInput},
        };
        use base64::{Engine, engine::general_purpose::STANDARD};
        use sha2::{Digest, Sha256};
        use tokio::{io::AsyncWriteExt, net::UnixListener};
        let directory = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let first = directory.path().join("report.txt");
        let missing = directory.path().join("missing.txt");
        let bytes = vec![b'a'; ATTACHMENT_CHUNK_BYTES as usize + 17];
        std::fs::write(&first, &bytes).unwrap();
        std::fs::write(&missing, b"remove before preparation").unwrap();
        let mut input = ComposerInput {
            text: "Review these files".into(),
            files: vec![
                ComposerFile::read_metadata(first.clone()).unwrap(),
                ComposerFile::read_metadata(missing.clone()).unwrap(),
            ],
            attachments: Vec::new(),
        };
        std::fs::remove_file(&missing).unwrap();
        let expected = bytes.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = FrameReader::new(tokio::io::BufReader::new(reader));
            let mut uploaded = Vec::new();
            let mut identity = None;
            let mut chunks = 0;
            loop {
                let command: RuntimeCommand =
                    serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
                let RuntimeCommand::Attachment {
                    request:
                        AttachmentRequest::Upload {
                            id,
                            name,
                            media_type,
                            size_bytes,
                            offset,
                            data_base64,
                            complete,
                        },
                } = command
                else {
                    panic!("Expected only attachment transfer")
                };
                assert_eq!(offset as usize, uploaded.len());
                assert_eq!(size_bytes as usize, expected.len());
                if let Some(previous) = &identity {
                    assert_eq!(previous, &id);
                } else {
                    identity = Some(id.clone());
                }
                let data = STANDARD.decode(data_base64).unwrap();
                assert!(data.len() <= ATTACHMENT_CHUNK_BYTES as usize);
                uploaded.extend(data);
                chunks += 1;
                let receipt = complete.then(|| AttachmentRef {
                    id,
                    name,
                    media_type,
                    size_bytes,
                    sha256: hex::encode(Sha256::digest(&uploaded)),
                });
                let event = RuntimeEventKind::Attachment {
                    response: AttachmentResponse::Uploaded {
                        next_offset: uploaded.len() as u32,
                        attachment: receipt.clone(),
                    },
                };
                for event in [event, RuntimeEventKind::Done] {
                    writer
                        .write_all(&serde_json::to_vec(&event).unwrap())
                        .await
                        .unwrap();
                    writer.write_all(b"\n").await.unwrap();
                }
                if let Some(receipt) = receipt {
                    assert_eq!(uploaded, expected);
                    assert_eq!(chunks, 2);
                    return receipt;
                }
            }
        });
        let config = agent_cli::config::ClientConfig::default();
        let client = crate::ClientContext {
            config: &config,
            coordinator: None,
            script: Path::new("/example/unused-runtime"),
            directory: directory.path(),
            rex: &personal_rex(),
            terminal: &personal_rex(),
        };
        assert!(
            crate::prepare_attachments(client, &mut input)
                .await
                .is_err()
        );
        let receipt = server.await.unwrap();
        assert_eq!(input.attachments, vec![receipt.clone()]);
        assert_eq!(input.files.len(), 1);
        assert_eq!(input.files[0].path, missing);
        assert_eq!(input.text, "Review these files");
        std::fs::write(first, b"changed after immutable upload").unwrap();
        input.files.clear();
        crate::prepare_attachments(client, &mut input)
            .await
            .unwrap();
        assert_eq!(input.attachments, vec![receipt]);
        let admission = crate::chat_admission::Admission::new(
            "fixture".into(),
            input.clone(),
            agent_cli::protocol::InputMode::Steer,
        );
        let id = admission.id.clone();
        assert!(admission.sending().unwrap());
        assert_eq!(admission.input().unwrap(), input);
        assert_eq!(admission.id, id);
    }

    #[test]
    fn import_chatgpt_parses_paths_and_check() {
        let parsed =
            Arguments::try_parse_from(["agent", "import", "chatgpt", "a.zip", "b.zip", "--check"])
                .unwrap();
        assert!(matches!(parsed.command, Some(Action::Import {
            command: crate::ImportAction::ChatGpt { paths, check: true }
        }) if paths == [PathBuf::from("a.zip"), PathBuf::from("b.zip")]));
        let parsed = Arguments::try_parse_from(["agent", "import", "chatgpt", "export/"]).unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::Import {
                command: crate::ImportAction::ChatGpt { check: false, .. }
            })
        ));
        assert!(Arguments::try_parse_from(["agent", "import", "chatgpt"]).is_err());
        assert!(Arguments::try_parse_from(["agent", "import", "chatgpt", "--check"]).is_err());
    }

    #[test]
    fn progress_lines_name_their_source() {
        let progress = |source| ImportProgress {
            source,
            phase: ImportPhase::Complete,
            host_id: None,
            threads_seen: 3,
            threads_imported: 2,
            threads_unchanged: 1,
            items_added: 9,
            items_unchanged: 0,
            assets_saved: 1,
            gap_count: 0,
            gaps: Vec::new(),
        };
        assert_eq!(
            crate::import_progress_line(&progress(agent_cli::protocol::HistoryProvider::ChatGpt)),
            "ChatGPT complete: 2 imported, 1 unchanged, 3 seen; 9 items added, 1 assets, 0 gaps"
        );
        assert_eq!(
            crate::import_progress_line(&progress(agent_cli::protocol::HistoryProvider::Codex)),
            "Codex complete: 2 imported, 1 unchanged, 3 seen; 9 items added, 1 assets, 0 gaps"
        );
    }

    #[test]
    fn history_import_and_terminal_flags_parse_into_typed_commands() {
        let parsed = Arguments::try_parse_from([
            "agent", "--no-tui", "import", "codex", "--host", "desktop", "--host", "laptop",
        ])
        .unwrap();
        assert!(parsed.no_tui);
        assert!(
            matches!(parsed.command, Some(Action::Import { command: crate::ImportAction::Codex { hosts, embedding_host: None } }) if hosts == ["desktop", "laptop"])
        );
        let parsed = Arguments::try_parse_from([
            "agent",
            "import",
            "codex",
            "--host",
            "archive",
            "--embedding-host",
            "workstation",
        ])
        .unwrap();
        assert!(matches!(parsed.command, Some(Action::Import {
            command: crate::ImportAction::Codex { hosts, embedding_host: Some(host) }
        }) if hosts == ["archive"] && host == "workstation"));
        assert!(
            Arguments::try_parse_from(["agent", "import", "codex", "--embedding-host", ""])
                .is_err()
        );
        let parsed = Arguments::try_parse_from([
            "agent",
            "history",
            "search",
            "a different phrase",
            "--limit",
            "5",
        ])
        .unwrap();
        assert!(
            matches!(parsed.command, Some(Action::History { command: crate::HistoryAction::Search { query, limit: 5, mode: SearchMode::Semantic } }) if query == "a different phrase")
        );
        let parsed = Arguments::try_parse_from([
            "agent",
            "history",
            "search",
            "ERR_FIXTURE",
            "--mode",
            "keyword",
        ])
        .unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::History {
                command: crate::HistoryAction::Search {
                    mode: SearchMode::Keyword,
                    ..
                }
            })
        ));
        assert!(
            Arguments::try_parse_from(
                ["agent", "history", "search", "query", "--mode", "unknown",]
            )
            .is_err()
        );
        assert!(
            Arguments::try_parse_from(["agent", "history", "search", "query", "--limit", "0"])
                .is_err()
        );
        let parsed = Arguments::try_parse_from([
            "agent",
            "history",
            "read",
            "stored-conversation",
            "--cursor",
            "opaque-cursor",
        ])
        .unwrap();
        assert!(
            matches!(parsed.command, Some(Action::History { command: crate::HistoryAction::Read { conversation_id, cursor: Some(cursor) } }) if conversation_id == "stored-conversation" && cursor == "opaque-cursor")
        );
        let parsed = Arguments::try_parse_from([
            "agent",
            "history",
            "open",
            "stored-conversation",
            "--host",
            "desktop",
        ])
        .unwrap();
        assert!(
            matches!(parsed.command, Some(Action::History { command: crate::HistoryAction::Open { conversation_id, host: Some(host) } }) if conversation_id == "stored-conversation" && host == "desktop")
        );
    }

    #[test]
    fn terminal_recovery_keeps_exact_unsent_data_in_a_private_atomic_file() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let task: agent_cli::protocol::TaskId =
            "11111111-1111-4111-8111-111111111111".parse().unwrap();
        let recovery = crate::UiRecovery {
            owner: crate::UiRecoveryOwner::Task {
                task_id: task.clone(),
                agent_id: Some("review".into()),
                allocation_id: "22222222-2222-4222-8222-222222222222".into(),
            },
            draft: "Unsubmitted correction\nwith Unicode 🦀".into(),
            queued_inputs: vec![crate::QueuedInput {
                id: "33333333-3333-4333-8333-333333333333".into(),
                input: "Queued but not submitted".into(),
                mode: agent_cli::protocol::InputMode::Steer,
            }],
        };
        let path = crate::write_ui_recovery(directory.path(), &recovery).unwrap();
        let saved: crate::UiRecovery =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(
            matches!(saved.owner, crate::UiRecoveryOwner::Task { task_id, agent_id: Some(agent_id), allocation_id }
            if task_id == task && agent_id == "review" && allocation_id == "22222222-2222-4222-8222-222222222222")
        );
        assert_eq!(saved.draft, recovery.draft);
        assert_eq!(saved.queued_inputs, recovery.queued_inputs);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[tokio::test]
    async fn machine_command_reads_native_inventory_without_model_or_conversation_requests() {
        use agent_cli::{
            config,
            machines::MachineSnapshot,
            protocol::{
                AgentNode, CoordinatorSettings, RuntimeCommand, RuntimeEventKind, WorkerLaunch,
            },
            runtime::FrameReader,
        };
        use tokio::{io::AsyncWriteExt, net::UnixListener};
        let directory = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let snapshot = MachineSnapshot::native().unwrap();
        let expected = snapshot.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = FrameReader::new(tokio::io::BufReader::new(reader));
            let command: RuntimeCommand =
                serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
            assert!(matches!(
                command,
                RuntimeCommand::Environment { telemetry: true }
            ));
            let node = AgentNode {
                host_id: "11111111-1111-4111-8111-111111111111".into(),
                name: "desktop".into(),
                rex_server: None,
                agent_program: "/example/agent".into(),
                home_directory: "/example".into(),
                coordinator: None,
                launch: WorkerLaunch {
                    state_dir: None,
                    runtime: None,
                    config: None,
                    instructions: None,
                    model: None,
                },
                machine: Some(snapshot),
                capabilities: Default::default(),
            };
            let event = RuntimeEventKind::Environment {
                settings: CoordinatorSettings {
                    pr_review_policy: Default::default(),
                    model: ModelSelection::default(),
                    instructions: String::new(),
                    context_repositories: vec![],
                    sources: vec![],
                },
                online_host_ids: vec![node.host_id.clone()],
                nodes: vec![node],
                unavailable_host_ids: None,
            };
            let mut frame = serde_json::to_vec(&event).unwrap();
            frame.push(b'\n');
            writer.write_all(&frame).await.unwrap();
            writer.write_all(b"{\"type\":\"done\"}\n").await.unwrap();
        });
        let config = config::ClientConfig::default();
        let result = crate::machine_inventory(crate::ClientContext {
            config: &config,
            coordinator: None,
            script: Path::new("/unused-runtime"),
            directory: directory.path(),
            rex: &personal_rex(),
            terminal: &personal_rex(),
        })
        .await
        .unwrap();
        assert_eq!(result.nodes.len(), 1);
        assert_eq!(result.nodes[0].machine.as_ref(), Some(&expected));
        assert_eq!(result.online_host_ids, [result.nodes[0].host_id.clone()]);
        assert!(result.unavailable_host_ids.is_empty());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn plain_chat_uses_server_defaults_and_partial_overrides_fetch_the_selected_coordinator()
    {
        use agent_cli::{
            config::ClientConfig,
            protocol::{CoordinatorSettings, RuntimeCommand, RuntimeEventKind},
            runtime::FrameReader,
        };
        use tokio::{
            io::{AsyncWriteExt, BufReader},
            net::UnixListener,
        };
        let directory = tempfile::tempdir().unwrap();
        let config = ClientConfig {
            model: ModelSelection {
                provider: ModelProvider::Google,
                model_id: "client-stale".into(),
                ..ModelSelection::default()
            },
            ..ClientConfig::default()
        };
        assert!(
            crate::selected_model(
                ModelArgs::default(),
                crate::ClientContext {
                    config: &config,
                    coordinator: None,
                    script: Path::new("/unused-runtime"),
                    directory: directory.path(),
                    rex: &personal_rex(),
                    terminal: &personal_rex(),
                },
            )
            .await
            .unwrap()
            .is_none()
        );
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = FrameReader::new(BufReader::new(reader));
            let command: RuntimeCommand =
                serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
            assert!(matches!(
                command,
                RuntimeCommand::Environment { telemetry: false }
            ));
            let event = RuntimeEventKind::Environment {
                settings: CoordinatorSettings {
                    pr_review_policy: Default::default(),
                    model: ModelSelection {
                        provider: ModelProvider::Anthropic,
                        model_id: "server-model".into(),
                        reasoning: Some(Reasoning::High),
                        fast: false,
                    },
                    instructions: String::new(),
                    context_repositories: vec![],
                    sources: vec![],
                },
                nodes: vec![],
                online_host_ids: vec![],
                unavailable_host_ids: None,
            };
            let mut frame = serde_json::to_vec(&event).unwrap();
            frame.push(b'\n');
            writer.write_all(&frame).await.unwrap();
            writer.write_all(b"{\"type\":\"done\"}\n").await.unwrap();
        });
        let selection = ModelArgs {
            model: Some("override-model".into()),
            fast: true,
            ..ModelArgs::default()
        };
        let actual = crate::selected_model(
            selection,
            crate::ClientContext {
                config: &config,
                coordinator: None,
                script: Path::new("/unused-runtime"),
                directory: directory.path(),
                rex: &personal_rex(),
                terminal: &personal_rex(),
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(actual.provider, ModelProvider::Anthropic);
        assert_eq!(actual.reasoning, Some(Reasoning::High));
        assert_eq!(actual.model_id, "override-model");
        assert!(actual.fast);
        server.await.unwrap();
    }

    #[test]
    fn serve_defaults_to_the_tailnet_port_and_rejects_invalid_or_conflicting_overrides() {
        let parsed = Arguments::try_parse_from(["agent", "serve"]).unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::Serve {
                tailnet_port: 43_187,
                local_only: false,
                ..
            })
        ));
        let parsed =
            Arguments::try_parse_from(["agent", "serve", "--tailnet-port", "50000"]).unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::Serve {
                tailnet_port: 50_000,
                local_only: false,
                ..
            })
        ));
        let parsed = Arguments::try_parse_from(["agent", "serve", "--local-only"]).unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::Serve {
                local_only: true,
                ..
            })
        ));
        for arguments in [
            vec!["agent", "serve", "--tailnet-port", "0"],
            vec!["agent", "serve", "--tailnet-port", "65536"],
            vec!["agent", "serve", "--local-only", "--tailnet-port", "43187"],
        ] {
            assert!(Arguments::try_parse_from(arguments).is_err());
        }
    }

    #[test]
    fn implicit_local_startup_preserves_paths_and_selects_only_the_unix_transport() {
        const PRIVATE: &str = "unix:///run/user/1000/rex agent/server.sock";
        let program = Path::new("/example/agent");
        let script = Path::new("/example/runtime with spaces/bridge.js");
        let state = Path::new("/example/private state");
        let config = Path::new("/example/private config.toml");
        for server in [None, Some(PRIVATE)] {
            let rex = RexClient::for_process(server).unwrap();
            for selected in [None, Some(config)] {
                let command = local_service_command(&rex, program, script, state, selected);
                let native = command.as_std();
                let argv: Vec<_> = native.get_args().map(|arg| arg.to_str().unwrap()).collect();
                let mut expected = Vec::new();
                if selected.is_some() {
                    expected.extend(["--config", "/example/private config.toml"]);
                }
                expected.extend([
                    "--state-dir",
                    "/example/private state",
                    "--runtime",
                    "/example/runtime with spaces/bridge.js",
                ]);
                if let Some(server) = server {
                    expected.extend(["--rex-server", server]);
                }
                expected.extend(["serve", "--local-only"]);
                assert_eq!(argv, expected);
                let parsed = Arguments::try_parse_from(
                    std::iter::once(native.get_program()).chain(native.get_args()),
                )
                .unwrap();
                assert_eq!(parsed.runtime.as_deref(), Some(script));
                assert_eq!(parsed.state_dir.as_deref(), Some(state));
                assert_eq!(parsed.config.as_deref(), selected);
                assert_eq!(parsed.rex_server.as_deref(), server);
                assert!(matches!(
                    parsed.command,
                    Some(Action::Serve {
                        local_only: true,
                        no_sources: false,
                        ..
                    })
                ));
            }
        }
    }

    #[tokio::test]
    async fn every_worker_a_private_node_starts_selects_the_same_rex_server() {
        use agent_cli::{
            host::Executor,
            protocol::{HostCommand, HostResult, TaskId, WorkerHost},
        };
        const TEST: &str = "tests::every_worker_a_private_node_starts_selects_the_same_rex_server";
        const PRIVATE: &str = "unix:///run/user/1000/rex-agent/server.sock";
        let Some(case) = fake_rex::case() else {
            for case in ["private", "personal"] {
                fake_rex::run(TEST, case, &[]);
            }
            return;
        };
        let server = (case == "private").then_some(PRIVATE);
        let directory = tempfile::tempdir().unwrap();
        let executor = Executor::new(directory.path(), RexClient::for_process(server).unwrap());
        let host = WorkerHost {
            host_id: Some(fake_rex::HOST.into()),
            name: "fixture".into(),
            rex_server: None,
            coordinator: Some("coordinator.example.ts.net".into()),
            cwd: "/tmp".into(),
            agent_program: "/example/agent".into(),
            launch: None,
        };
        let task_id: TaskId = "77777777-7777-4777-8777-777777777777".parse().unwrap();
        let HostResult::Spawned { binding: root } = executor
            .execute(HostCommand::SpawnWorker {
                host: host.clone(),
                parent: None,
                task_id: task_id.clone(),
                allocation_id: "allocation-root".into(),
                title: "Synthetic task".into(),
            })
            .await
        else {
            panic!("The root worker must start");
        };
        for command in [
            HostCommand::SpawnSubagent {
                host: host.clone(),
                parent: root.clone(),
                task_id: task_id.clone(),
                agent_id: "review".into(),
                allocation_id: "allocation-child".into(),
                title: "Review".into(),
            },
            HostCommand::ResumeWorker {
                host,
                binding: root,
                task_id,
                allocation_id: "allocation-root".into(),
            },
        ] {
            let result = executor.execute(command).await;
            assert!(matches!(result, HostResult::Spawned { .. }), "{result:?}");
        }
        let launches: Vec<Vec<String>> = fake_rex::calls()
            .iter()
            .filter_map(|call| match call.method() {
                "session.create" => Some(call.payload()["initial_windows"][0]["layout"].clone()),
                "session.new_window" => Some(call.payload()["layout"].clone()),
                _ => None,
            })
            .map(|layout| {
                serde_json::from_value(layout["block"]["options"]["command"].clone()).unwrap()
            })
            .collect();
        assert_eq!(launches.len(), 3, "root, child and resumed root");
        for argv in launches {
            let parsed = Arguments::try_parse_from(&argv).unwrap();
            assert!(
                matches!(parsed.command, Some(Action::RunTask { .. })),
                "{argv:?}"
            );
            assert_eq!(parsed.rex_server.as_deref(), server, "{argv:?}");
            let run_task = argv.iter().position(|arg| arg == "run-task").unwrap();
            match server {
                Some(server) => assert_eq!(argv[run_task - 2..run_task], ["--rex-server", server]),
                None => assert!(!argv.iter().any(|arg| arg == "--rex-server"), "{argv:?}"),
            }
        }
    }

    #[tokio::test]
    async fn selected_model_retains_explicit_saved_xhigh_across_model_override() {
        use agent_cli::{
            config::{ClientConfig, load},
            protocol::{CoordinatorSettings, RuntimeCommand, RuntimeEventKind},
            runtime::FrameReader,
        };
        use tokio::{
            io::{AsyncWriteExt, BufReader},
            net::UnixListener,
        };
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("coordinator.toml");
        let saved_config = ClientConfig {
            model: ModelSelection {
                reasoning: Some(Reasoning::Xhigh),
                ..ModelSelection::default()
            },
            ..ClientConfig::default()
        };
        std::fs::write(&path, toml::to_string(&saved_config).unwrap()).unwrap();
        let saved = load(Some(&path)).unwrap().model;
        let expected = ModelSelection {
            model_id: "gpt-5.5".into(),
            ..saved.clone()
        };
        let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = FrameReader::new(BufReader::new(reader));
            let command: RuntimeCommand =
                serde_json::from_slice(&reader.next_frame().await.unwrap().unwrap()).unwrap();
            assert!(matches!(
                command,
                RuntimeCommand::Environment { telemetry: false }
            ));
            let event = RuntimeEventKind::Environment {
                settings: CoordinatorSettings {
                    pr_review_policy: Default::default(),
                    model: saved,
                    instructions: String::new(),
                    context_repositories: vec![],
                    sources: vec![],
                },
                nodes: vec![],
                online_host_ids: vec![],
                unavailable_host_ids: None,
            };
            let mut frame = serde_json::to_vec(&event).unwrap();
            frame.push(b'\n');
            writer.write_all(&frame).await.unwrap();
            writer.write_all(b"{\"type\":\"done\"}\n").await.unwrap();
        });
        let client = ClientConfig {
            model: ModelSelection {
                reasoning: Some(Reasoning::Low),
                ..ModelSelection::default()
            },
            ..ClientConfig::default()
        };
        let parsed = Arguments::try_parse_from(["agent", "chat", "--model", "gpt-5.5"]).unwrap();
        let Some(Action::Chat { selection, .. }) = parsed.command else {
            panic!("Expected parsed chat")
        };
        let actual = crate::selected_model(
            selection,
            crate::ClientContext {
                config: &client,
                coordinator: None,
                script: Path::new("/unused-runtime"),
                directory: directory.path(),
                rex: &personal_rex(),
                terminal: &personal_rex(),
            },
        )
        .await
        .unwrap()
        .unwrap();
        server.await.unwrap();
        assert_eq!(
            actual, expected,
            "A model-only override must preserve the coordinator's explicitly saved xhigh, not infer implicit provenance from equality"
        );
    }

    #[test]
    fn clap_model_overrides_preserve_saved_effort_and_validate_the_real_catalog() {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        #[derive(serde::Serialize)]
        struct Case {
            selection: ModelSelection,
            valid: bool,
        }
        let mut cases = Vec::new();
        for (flags, expected, valid) in [
            (vec![], Some(Reasoning::Xhigh), true),
            (vec!["--model", "gpt-6.1-sol"], Some(Reasoning::Xhigh), true),
            (vec!["--model", "gpt-5.5"], Some(Reasoning::Xhigh), true),
            (vec!["--model", "gpt-4.1"], Some(Reasoning::Xhigh), false),
            (vec!["--model", "gpt-5"], Some(Reasoning::Xhigh), false),
            (
                vec!["--model", "gpt-5", "--reasoning", "low"],
                Some(Reasoning::Low),
                true,
            ),
            (
                vec!["--model", "gpt-5", "--reasoning", "high"],
                Some(Reasoning::High),
                true,
            ),
            (
                vec!["--model", "gpt-5", "--reasoning", "xhigh"],
                Some(Reasoning::Xhigh),
                false,
            ),
            (
                vec!["--model", "gpt-4.1", "--reasoning", "high"],
                Some(Reasoning::High),
                false,
            ),
            (
                vec!["--model", "gpt-4.1", "--reasoning", "off"],
                Some(Reasoning::Off),
                true,
            ),
            (
                vec!["--model", "gpt-4.1", "--default-reasoning"],
                None,
                true,
            ),
            (vec!["--default-reasoning"], None, true),
        ] {
            let parsed = Arguments::try_parse_from(
                ["agent", "chat"].into_iter().chain(flags.iter().copied()),
            )
            .unwrap();
            let Some(Action::Chat { selection, .. }) = parsed.command else {
                panic!("Expected parsed chat");
            };
            let selection = selection.resolve(&ModelSelection::default()).unwrap();
            assert_eq!(
                selection.reasoning, expected,
                "A model-only override must preserve effort rather than infer implicit provenance: {flags:?}"
            );
            cases.push(Case { selection, valid });
        }
        for effort in [
            None,
            Some(Reasoning::Low),
            Some(Reasoning::High),
            Some(Reasoning::Xhigh),
        ] {
            let defaults = ModelSelection {
                reasoning: effort,
                ..ModelSelection::default()
            };
            let parsed =
                Arguments::try_parse_from(["agent", "chat", "--model", "gpt-5.5"]).unwrap();
            let Some(Action::Chat { selection, .. }) = parsed.command else {
                panic!("Expected parsed chat");
            };
            let selection = selection.resolve(&defaults).unwrap();
            assert_eq!(selection.reasoning, effort);
            cases.push(Case {
                selection,
                valid: true,
            });
        }
        // Exercise the actual runtime catalog validator, not a Rust copy of its
        // capabilities. No auth, provider request, config write or inference.
        let models = crate::runtime_script(None)
            .with_file_name("models.js")
            .canonicalize()
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let mut child = Command::new("node").current_dir(directory.path())
            .args(["--input-type=module", "-e", r#"
                import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs';
                import {pathToFileURL} from 'node:url';
                const {ConversationModels} = await import(pathToFileURL(process.argv[1]));
                globalThis.fetch = async () => { throw new Error('Catalog validation must not perform network requests'); };
                const models = new ConversationModels();
                for (const item of JSON.parse(readFileSync(0, 'utf8'))) {
                    if (item.valid) models.validate(item.selection);
                    else await assert.rejects(models.preflight(item.selection), /Reasoning .* unavailable/);
                }
            "#]).arg(models).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn_serialized().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&cases).unwrap())
            .unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[test]
    fn model_flags_override_only_selected_defaults_and_keep_provider_values_typed() {
        let defaults = ModelSelection {
            provider: ModelProvider::Anthropic,
            model_id: "example-model".into(),
            reasoning: Some(Reasoning::High),
            fast: true,
        };
        assert_eq!(ModelArgs::default().resolve(&defaults).unwrap(), defaults);
        let parsed =
            Arguments::try_parse_from(["agent", "chat", "--model", "new-model", "--no-fast"])
                .unwrap();
        let Some(Action::Chat { selection, .. }) = parsed.command else {
            panic!("Expected chat");
        };
        assert_eq!(
            selection.resolve(&defaults).unwrap(),
            ModelSelection {
                model_id: "new-model".into(),
                fast: false,
                ..defaults.clone()
            }
        );
        for flags in [
            vec!["--provider", "unknown"],
            vec!["--reasoning", "extreme"],
            vec!["--model", ""],
            vec!["--fast", "--no-fast"],
        ] {
            assert!(Arguments::try_parse_from(["agent", "chat"].into_iter().chain(flags)).is_err());
        }
    }

    #[test]
    fn worker_model_arguments_roundtrip_without_remote_defaults_changing_the_selection() {
        let remote = ModelSelection {
            provider: ModelProvider::Anthropic,
            model_id: "remote-model".into(),
            reasoning: Some(Reasoning::High),
            fast: true,
        };
        for reasoning in [None, Some(Reasoning::Off), Some(Reasoning::Max)] {
            for fast in [false, true] {
                let expected = ModelSelection {
                    provider: ModelProvider::OpenAiCodex,
                    model_id: "future-model".into(),
                    reasoning,
                    fast,
                };
                let argv = expected.cli_args();
                let parsed = Arguments::try_parse_from(
                    [
                        "agent",
                        "run-task",
                        "11111111-1111-4111-8111-111111111111",
                        "--allocation-id",
                        "fixture",
                    ]
                    .into_iter()
                    .map(str::to_owned)
                    .chain(argv),
                )
                .unwrap();
                let Some(Action::RunTask { selection, .. }) = parsed.command else {
                    panic!("Expected worker");
                };
                assert_eq!(selection.resolve(&remote).unwrap(), expected);
            }
        }
    }
    #[test]
    fn cli_parses_sidechats_subcommands_and_chat_sidechat_flag() {
        use crate::SidechatsAction;
        use agent_cli::protocol::SidechatNotificationPreference;
        let parsed = Arguments::try_parse_from([
            "beep-boop",
            "sidechats",
            "create",
            "Morning Brief",
            "--slug",
            "morning-brief",
            "--charter",
            "Daily summary",
            "--isolated",
            "--notifications",
            "on",
            "--handoff",
            "Initial context",
        ])
        .unwrap();
        assert!(matches!(
            parsed.command,
            Some(Action::Sidechats {
                command: SidechatsAction::Create {
                    title,
                    slug: Some(slug),
                    charter: Some(charter),
                    isolated: true,
                    notifications: Some(SidechatNotificationPreference::On),
                    handoff: Some(handoff),
                }
            }) if title == "Morning Brief" && slug == "morning-brief" && charter == "Daily summary" && handoff == "Initial context"
        ));

        let updated = Arguments::try_parse_from([
            "beep-boop",
            "sidechats",
            "update",
            "morning-brief",
            "--pin",
            "--archive",
            "--clear-charter",
            "--shared",
            "--notifications",
            "off",
        ])
        .unwrap();
        assert!(matches!(
            updated.command,
            Some(Action::Sidechats {
                command: SidechatsAction::Update {
                    sidechat,
                    pin: true,
                    unpin: false,
                    archive: true,
                    unarchive: false,
                    clear_charter: true,
                    isolated: false,
                    shared: true,
                    notifications: Some(SidechatNotificationPreference::Off),
                    ..
                }
            }) if sidechat == "morning-brief"
        ));

        let chat = Arguments::try_parse_from([
            "beep-boop",
            "chat",
            "--sidechat",
            "morning-brief",
            "What changed overnight?",
        ])
        .unwrap();
        assert!(matches!(
            chat.command,
            Some(Action::Chat {
                prompt: Some(prompt),
                sidechat: Some(sidechat),
                conversation: None,
                ..
            }) if prompt == "What changed overnight?" && sidechat == "morning-brief"
        ));

        let conv =
            Arguments::try_parse_from(["beep-boop", "chat", "--conversation", "42"]).unwrap();
        assert!(matches!(
            conv.command,
            Some(Action::Chat {
                prompt: None,
                sidechat: None,
                conversation: Some(id),
                ..
            }) if id == "42"
        ));

        assert!(
            Arguments::try_parse_from([
                "beep-boop",
                "chat",
                "--sidechat",
                "morning-brief",
                "--conversation",
                "42",
            ])
            .is_err(),
            "--sidechat and --conversation must conflict"
        );
    }

    #[test]
    fn program_resume_scope_preserves_flags_as_typed_and_excludes_transient_flags() {
        let argv = |items: &[&str]| {
            items
                .iter()
                .map(std::ffi::OsString::from)
                .collect::<Vec<_>>()
        };
        let cwd = Path::new("/tmp/resume-launch-dir");

        // Preserves original flag order, `--flag=value` spelling, and raw relative paths
        // (resolved against the preserved launch cwd) so Rex's `resume.trust.*.flags`
        // verifier matches `/proc/<pid>/cmdline`.
        let raw = argv(&[
            "beep-boop",
            "--state-dir=rel-state",
            "--config",
            "rel-config.toml",
            "--coordinator",
            "devbox",
            "chat",
            "--sidechat",
            "--config",
            "--model",
            "gpt-5.4",
            "--fast",
            "--",
            "--runtime",
            "/ignored/after/dash-dash",
        ]);
        let scope =
            crate::build_program_resume_scope(&raw, cwd, Some("env-ignored".into())).unwrap();
        assert_eq!(scope.cwd.as_deref(), Some("/tmp/resume-launch-dir"));
        assert_eq!(
            scope.scope_args,
            vec![
                "--state-dir=rel-state",
                "--config",
                "rel-config.toml",
                "--coordinator",
                "devbox",
            ]
        );

        // `AGENT_COORDINATOR` is appended only when `--coordinator` was not on the CLI,
        // and an empty env var is ignored.
        let bare = argv(&["beep-boop", "chat"]);
        let env_scope =
            crate::build_program_resume_scope(&bare, cwd, Some("remote-box".into())).unwrap();
        assert_eq!(env_scope.scope_args, vec!["--coordinator", "remote-box"]);
        let empty_env_scope =
            crate::build_program_resume_scope(&bare, cwd, Some(String::new())).unwrap();
        assert!(empty_env_scope.scope_args.is_empty());

        // `--coordinator=box` syntax suppresses `AGENT_COORDINATOR` too.
        let eq_coord = argv(&["beep-boop", "--coordinator=cli-box", "chat"]);
        let eq_scope =
            crate::build_program_resume_scope(&eq_coord, cwd, Some("env-box".into())).unwrap();
        assert_eq!(eq_scope.scope_args, vec!["--coordinator=cli-box"]);

        // Non-UTF-8 cwd or kept scope flag disables OSC 7577 cleanly instead of panicking.
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            let bad_cwd = std::ffi::OsString::from_vec(vec![b'/', b't', b'm', b'p', b'/', 0xff]);
            assert!(crate::build_program_resume_scope(&bare, Path::new(&bad_cwd), None).is_none());

            let bad_flag = vec![
                std::ffi::OsString::from("beep-boop"),
                std::ffi::OsString::from("--config"),
                std::ffi::OsString::from_vec(vec![b'b', b'a', b'd', 0xff]),
                std::ffi::OsString::from("chat"),
            ];
            assert!(crate::build_program_resume_scope(&bad_flag, cwd, None).is_none());
        }
    }

    #[tokio::test]
    async fn native_usage_failure_preserves_its_code_without_provider_content() {
        use agent_cli::protocol::{ErrorCode, RuntimeCommand, RuntimeEventKind};
        use tokio::{io::AsyncWriteExt, net::UnixListener};
        for rejected in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let listener = UnixListener::bind(directory.path().join("agent.sock")).unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = stream.into_split();
                let mut reader =
                    agent_cli::runtime::FrameReader::new(tokio::io::BufReader::new(reader));
                let bytes = reader.next_frame().await.unwrap().unwrap();
                let command: RuntimeCommand = serde_json::from_slice(&bytes).unwrap();
                assert!(
                    matches!(command, RuntimeCommand::ConversationUsage { conversation_id } if conversation_id == "saved-conversation")
                );
                if rejected {
                    let event = RuntimeEventKind::Failure {
                        code: ErrorCode::StorageUnavailable,
                        message: "PRIVATE_PROVIDER_BODY_MUST_NOT_BE_LOGGED".into(),
                    };
                    writer
                        .write_all(&serde_json::to_vec(&event).unwrap())
                        .await
                        .unwrap();
                    writer.write_all(b"\n").await.unwrap();
                } else {
                    writer
                        .write_all(&serde_json::to_vec(&RuntimeEventKind::Done).unwrap())
                        .await
                        .unwrap();
                    writer.write_all(b"\n").await.unwrap();
                }
            });
            let config = agent_cli::config::ClientConfig::default();
            let result = crate::native_conversation_usage(
                crate::ClientContext {
                    config: &config,
                    coordinator: None,
                    script: std::path::Path::new("unused-runtime"),
                    directory: directory.path(),
                    rex: &personal_rex(),
                    terminal: &personal_rex(),
                },
                "saved-conversation",
            )
            .await;
            server.await.unwrap();
            let visible = crate::native_usage_text(&result);
            assert!(!visible.contains("PRIVATE_PROVIDER_BODY_MUST_NOT_BE_LOGGED"));
            assert!(visible.contains(if rejected {
                "StorageUnavailable"
            } else {
                "no usage record"
            }));
            assert!(if rejected {
                matches!(
                    result,
                    Err(crate::NativeUsageFailure::Coordinator {
                        code: ErrorCode::StorageUnavailable
                    })
                )
            } else {
                matches!(result, Err(crate::NativeUsageFailure::MissingResponse))
            });
        }
    }
}
