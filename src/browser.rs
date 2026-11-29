//! Browser handles belong to one conversation, host and live connection.

use crate::serialized_spawn::SerializedTokioSpawn;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{Mutex, mpsc, watch},
    task::JoinHandle,
    time::timeout,
};
use ts_rs::TS;
use uuid::Uuid;

use crate::runtime::FrameReader;

/// Selects an existing Chrome connection. Pairing credentials arrive through the
/// helper environment and never enter these serialized helper arguments.
///
/// The section's own fields describe the host's default profile. `profiles`
/// names further profiles, which a browser request selects by name.
#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserConfig {
    pub user_data_dir: Option<PathBuf>,
    pub profile_dir_name: Option<String>,
    // Native CDP connects to an existing browser on an explicitly configured
    // loopback port; it never creates a browser profile.
    pub debugging_port: Option<u16>,
    // Optional credential launcher prefix, e.g. ["with-credentials", "browser", "--"].
    // It wraps only the browser helper, so unavailable browser credentials do
    // not prevent the rest of Agent from starting.
    pub credential_command: Option<Vec<String>>,
    /// The environment variable that holds this profile's extension pairing
    /// token. Only its name is configured; the value stays in the credential
    /// environment. Defaults to `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub token_env: Option<String>,
    /// Further Chrome profiles on this host, selected by name.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(as = "Option<BTreeMap<String, BrowserProfile>>", optional)]
    pub profiles: BTreeMap<String, BrowserProfile>,
}

/// A named Chrome profile. It must name its own profile (or native debugging
/// port) and pairing token, because each profile belongs to its own account.
/// Only `credential_command`, and `user_data_dir` for an extension profile,
/// fall back to the section's.
#[derive(Clone, Debug, Default, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserProfile {
    pub user_data_dir: Option<PathBuf>,
    pub profile_dir_name: Option<String>,
    pub debugging_port: Option<u16>,
    pub credential_command: Option<Vec<String>>,
    pub token_env: Option<String>,
}

/// The name that always selects the `[browser]` section's own profile.
pub const DEFAULT_BROWSER_PROFILE: &str = "default";

/// The token variable a profile reads when it names none.
pub const DEFAULT_TOKEN_ENV: &str = "PLAYWRIGHT_MCP_EXTENSION_TOKEN";

/// Names (never values) of every profile's token variable, for the helper to
/// remove from its environment and redact even when another profile's
/// credential command exported them.
const TOKEN_ENVS_ENV: &str = "BEEP_BOOP_BROWSER_TOKEN_ENVS";

impl BrowserConfig {
    /// Every configured token variable name, including the default one.
    fn token_envs(&self) -> Vec<&str> {
        let mut names = vec![self.token_env.as_deref().unwrap_or(DEFAULT_TOKEN_ENV)];
        names.extend(
            self.profiles
                .values()
                .filter_map(|profile| profile.token_env.as_deref()),
        );
        names.sort_unstable();
        names.dedup();
        names
    }

    /// The connection settings for one profile. `None` and `"default"` select
    /// the section's own profile. An unknown name is an error: another profile
    /// belongs to another account, so nothing is substituted for it.
    pub fn select(&self, profile: Option<&str>) -> std::result::Result<Self, String> {
        let Some(name) = profile.filter(|name| *name != DEFAULT_BROWSER_PROFILE) else {
            return Ok(Self {
                profiles: BTreeMap::new(),
                ..self.clone()
            });
        };
        let Some(selected) = self.profiles.get(name) else {
            let mut known = vec![DEFAULT_BROWSER_PROFILE];
            known.extend(self.profiles.keys().map(String::as_str));
            return Err(format!(
                "Chrome profile \"{name}\" is not configured on this host. Configured profiles: {}. Beep Boop does not substitute another profile, because each belongs to its own account.",
                known.join(", ")
            ));
        };
        // Native debugging selects the connected browser's current profile, so
        // a CDP profile never inherits the section's data root.
        let user_data_dir = if selected.debugging_port.is_some() {
            selected.user_data_dir.clone()
        } else {
            selected
                .user_data_dir
                .clone()
                .or_else(|| self.user_data_dir.clone())
        };
        Ok(Self {
            user_data_dir,
            profile_dir_name: selected.profile_dir_name.clone(),
            debugging_port: selected.debugging_port,
            credential_command: selected
                .credential_command
                .clone()
                .or_else(|| self.credential_command.clone()),
            token_env: selected.token_env.clone(),
            profiles: BTreeMap::new(),
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserRequest {
    pub owner_id: String,
    pub session_id: Uuid,
    pub operation_id: String,
    pub action: BrowserAction,
    /// The named Chrome profile of this request's connection. Omitted selects
    /// the host's default profile. Every call of a connection carries the
    /// profile it opened with, and a mismatch is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserAction {
    Status,
    ListUserTabs,
    ClaimUserTab {
        tab: BrowserUserTab,
    },
    Open {
        url: String,
    },
    NewTab {
        url: String,
    },
    Snapshot {
        tab_id: u32,
    },
    Navigate {
        tab_id: u32,
        url: String,
    },
    Click {
        tab_id: u32,
        element_ref: String,
    },
    Fill {
        tab_id: u32,
        element_ref: String,
        value: String,
    },
    PressKey {
        tab_id: u32,
        key: String,
    },
    RunCode {
        tab_id: u32,
        code: String,
    },
    WaitFor {
        tab_id: u32,
        text: String,
    },
    Screenshot {
        tab_id: u32,
        full_page: bool,
    },
    HandleDialog {
        tab_id: u32,
        accept: bool,
        prompt_text: Option<String>,
    },
    CloseTab {
        tab_id: u32,
    },
    RetainTab {
        tab_id: u32,
    },
    Release,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserTab {
    pub id: u32,
    pub url: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserUserTab {
    pub target_id: String,
    pub url: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserResponse {
    UserTabs {
        session_id: Uuid,
        tabs: Vec<BrowserUserTab>,
    },
    Ready {
        session_id: Uuid,
        tabs: Vec<BrowserTab>,
        output: String,
        is_error: bool,
    },
    Closed {
        session_id: Uuid,
        tabs: Vec<BrowserTab>,
        output: String,
    },
    Screenshot {
        session_id: Uuid,
        tabs: Vec<BrowserTab>,
        capture: BrowserCapture,
    },
    Disconnected {
        session_id: Uuid,
        message: String,
    },
    Failed {
        session_id: Uuid,
        message: String,
    },
    Uncertain {
        session_id: Uuid,
        message: String,
    },
}

impl BrowserResponse {
    pub fn session_id(&self) -> Uuid {
        match self {
            Self::UserTabs { session_id, .. }
            | Self::Ready { session_id, .. }
            | Self::Closed { session_id, .. }
            | Self::Screenshot { session_id, .. }
            | Self::Disconnected { session_id, .. }
            | Self::Failed { session_id, .. }
            | Self::Uncertain { session_id, .. } => *session_id,
        }
    }
}

/// The most PNG bytes one screenshot may carry. Its base64 form and the
/// reply around it must fit one 4 MiB host frame.
pub const MAX_SCREENSHOT_BYTES: u32 = 2 * 1024 * 1024;

/// One PNG capture of an owned tab, with the SHA-256 of its decoded bytes.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserCapture {
    pub data_base64: String,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserReply {
    pub operation_id: String,
    pub response: BrowserResponse,
}

/// Private helper protocol. Native control must be acknowledged before a page
/// enters the helper's usable tab inventory, including asynchronous popups.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum BrowserNativeControlAction {
    Acquire,
    Release,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserNativeControlRequest {
    pub native_control_id: Uuid,
    pub target_id: String,
    pub action: BrowserNativeControlAction,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BrowserNativeControlReply {
    pub native_control_id: Uuid,
    pub granted: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(untagged)]
pub enum BrowserHelperInput {
    Operation(BrowserRequest),
    NativeControl(BrowserNativeControlReply),
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BrowserHelperOutput {
    Operation(BrowserReply),
    NativeControl(BrowserNativeControlRequest),
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum BrowserConnectionState {
    Opening,
    Connected,
    Uncertain,
    Disconnected,
    Released,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
pub struct BrowserBinding {
    pub owner_id: String,
    pub host_id: String,
    /// The named Chrome profile of this connection; absent for the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile: Option<String>,
    pub session_id: Uuid,
    pub state: BrowserConnectionState,
    pub pending_operation: Option<String>,
    pub response: Option<BrowserResponse>,
}

enum HelperShutdown {
    Terminate,
    Kill,
}

struct Process {
    session_id: Uuid,
    /// The named profile this helper connected to; `None` for the default.
    profile: Option<String>,
    input: Arc<Mutex<Option<ChildStdin>>>,
    replies: mpsc::UnboundedReceiver<Result<BrowserReply>>,
    reader: Option<JoinHandle<()>>,
    shutdown: mpsc::UnboundedSender<HelperShutdown>,
    exited: watch::Receiver<bool>,
    monitor: Option<JoinHandle<()>>,
}

impl Process {
    fn start(
        runtime: &Path,
        config: &BrowserConfig,
        session_id: Uuid,
        profile: Option<String>,
        token_envs: &[&str],
        claims: Arc<Mutex<HashMap<String, Uuid>>>,
        owner_id: &str,
    ) -> Result<Self> {
        let helper = runtime.with_file_name("browser-host.js");
        ensure!(
            helper.is_file(),
            "Browser runtime is missing; update Beep Boop on this host"
        );
        let mut command = if let Some((program, arguments)) = config
            .credential_command
            .as_deref()
            .and_then(|command| command.split_first())
        {
            let mut command = Command::new(program);
            command.args(arguments).arg("node");
            command
        } else {
            Command::new("node")
        };
        let mut child = command
            .env(crate::host::ACTOR_CONVERSATION_ENV, owner_id)
            .env(TOKEN_ENVS_ENV, token_envs.join(","))
            .arg(helper)
            .arg(serde_json::to_string(config)?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // Closing stdin asks the helper to disconnect its MCP child. Chrome
            // is externally owned and must outlive this process.
            .kill_on_drop(false)
            .spawn_serialized()
            .context("Could not start the browser runtime")?;
        let input = Arc::new(Mutex::new(Some(
            child.stdin.take().context("Browser runtime has no input")?,
        )));
        let output = child
            .stdout
            .take()
            .context("Browser runtime has no output")?;
        let (sender, replies) = mpsc::unbounded_channel();
        let (shutdown, mut signals) = mpsc::unbounded_channel();
        let (exit, exited) = watch::channel(false);
        let reader_exited = exited.clone();
        let monitor_claims = claims.clone();
        // This task owns Child through wait(), even when the connection is
        // idle or its Process is dropped. EOF alone cannot prove control ended.
        let monitor = tokio::spawn(async move {
            let status = loop {
                tokio::select! {
                    status = child.wait() => break status,
                    Some(signal) = signals.recv() => match signal {
                        HelperShutdown::Terminate => {
                            if let Some(pid) = child.id().and_then(|id| i32::try_from(id).ok()) {
                                unsafe { libc::kill(pid, libc::SIGTERM); }
                            }
                        }
                        HelperShutdown::Kill => { let _ = child.start_kill(); }
                    }
                }
            };
            if status.is_ok() {
                let mut claims = monitor_claims.lock().await;
                // Publish under the ledger lock: a queued pipe frame cannot
                // register another claim after this dead session is cleared.
                let _ = exit.send(true);
                claims.retain(|_, owner| *owner != session_id);
            }
        });
        let writer = input.clone();
        // Read while the helper is idle too. A popup must acquire the same
        // ledger entry as an explicit claim before its first helper effect.
        let reader = tokio::spawn(async move {
            let mut output = FrameReader::new(BufReader::new(output));
            let result: Result<()> = async {
                while let Some(frame) = output.next_frame().await? {
                    match serde_json::from_slice::<BrowserHelperOutput>(&frame)
                        .context("Invalid browser helper frame")?
                    {
                        BrowserHelperOutput::Operation(reply) => {
                            ensure!(
                                reply.response.session_id() == session_id,
                                "Browser helper session changed"
                            );
                            if sender.send(Ok(reply)).is_err() {
                                break;
                            }
                        }
                        BrowserHelperOutput::NativeControl(request) => {
                            let granted = {
                                let mut claims = claims.lock().await;
                                if *reader_exited.borrow() {
                                    false
                                } else {
                                    match request.action {
                                        BrowserNativeControlAction::Acquire => {
                                            if claims
                                                .get(&request.target_id)
                                                .is_none_or(|owner| *owner == session_id)
                                            {
                                                claims.insert(request.target_id, session_id);
                                                true
                                            } else {
                                                false
                                            }
                                        }
                                        BrowserNativeControlAction::Release => {
                                            if claims
                                                .get(&request.target_id)
                                                .is_some_and(|owner| *owner != session_id)
                                            {
                                                false
                                            } else {
                                                claims.remove(&request.target_id);
                                                true
                                            }
                                        }
                                    }
                                }
                            };
                            let mut line = serde_json::to_vec(&BrowserNativeControlReply {
                                native_control_id: request.native_control_id,
                                granted,
                            })?;
                            line.push(b'\n');
                            let mut input = writer.lock().await;
                            let input = input.as_mut().context("Browser connection is closed")?;
                            input.write_all(&line).await?;
                            input.flush().await?;
                        }
                    }
                }
                Ok(())
            }
            .await;
            if let Err(error) = result {
                let _ = sender.send(Err(error));
            }
        });
        Ok(Self {
            session_id,
            profile,
            input,
            replies,
            reader: Some(reader),
            shutdown,
            exited,
            monitor: Some(monitor),
        })
    }

    async fn exchange(&mut self, request: &BrowserRequest) -> Result<BrowserReply> {
        {
            let mut input = self.input.lock().await;
            let input = input.as_mut().context("Browser connection is closed")?;
            let mut line = serde_json::to_vec(request)?;
            line.push(b'\n');
            input.write_all(&line).await?;
            input.flush().await?;
        }
        let reply = self
            .replies
            .recv()
            .await
            .context("Browser runtime disconnected")??;
        ensure!(
            reply.operation_id == request.operation_id
                && reply.response.session_id() == request.session_id,
            "Browser reply belongs to another operation or connection"
        );
        Ok(reply)
    }

    async fn wait_for_exit(&mut self) -> bool {
        loop {
            if *self.exited.borrow() {
                return true;
            }
            if self.exited.changed().await.is_err() {
                return false;
            }
        }
    }

    async fn close(&mut self) {
        self.input.lock().await.take();
        if !matches!(
            timeout(Duration::from_secs(5), self.wait_for_exit()).await,
            Ok(true)
        ) {
            let _ = self.shutdown.send(HelperShutdown::Terminate);
            if !matches!(
                timeout(Duration::from_secs(5), self.wait_for_exit()).await,
                Ok(true)
            ) {
                let _ = self.shutdown.send(HelperShutdown::Kill);
                let _ = self.wait_for_exit().await;
            }
        }
        if let Some(reader) = self.reader.take() {
            reader.abort();
            let _ = reader.await;
        }
        if let Some(monitor) = self.monitor.take() {
            let _ = monitor.await;
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // The reader owns a writer clone for claim acknowledgements. Abort it
        // so dropping the host still closes stdin and gives the helper EOF.
        if let Some(reader) = &self.reader {
            reader.abort();
        }
        // Keep the monitor alive to reap Child and release its session's claims.
    }
}

/// The host service owns connections across chat turns and client detachment.
pub struct BrowserHost {
    runtime: Option<PathBuf>,
    config: Option<BrowserConfig>,
    sessions: Mutex<HashMap<String, Arc<Mutex<Process>>>>,
    native_input: Mutex<()>,
    tab_claims: Arc<Mutex<HashMap<String, Uuid>>>,
}

impl Default for BrowserHost {
    fn default() -> Self {
        Self {
            runtime: None,
            config: None,
            sessions: Mutex::new(HashMap::new()),
            native_input: Mutex::new(()),
            tab_claims: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl BrowserHost {
    pub fn new(runtime: &Path, config: Option<BrowserConfig>) -> Self {
        Self {
            runtime: Some(runtime.to_owned()),
            config,
            sessions: Mutex::new(HashMap::new()),
            native_input: Mutex::new(()),
            tab_claims: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn execute(
        &self,
        request: BrowserRequest,
        cancelled: tokio::sync::watch::Receiver<bool>,
    ) -> BrowserResponse {
        match self.request(&request, &cancelled).await {
            Ok(response) => response,
            Err(_) => BrowserResponse::Uncertain { session_id: request.session_id,
                message: "The browser did not confirm this operation. Inspect its outcome before repeating it; browser effects are never replayed automatically.".into() },
        }
    }

    async fn request(
        &self,
        request: &BrowserRequest,
        cancelled: &tokio::sync::watch::Receiver<bool>,
    ) -> Result<BrowserResponse> {
        let mut sessions = self.sessions.lock().await;
        if *cancelled.borrow() {
            return Ok(BrowserResponse::Failed {
                session_id: request.session_id,
                message: "Browser operation was interrupted before it started.".into(),
            });
        }
        let profile = request
            .profile
            .as_deref()
            .filter(|name| *name != DEFAULT_BROWSER_PROFILE);
        let opens = matches!(request.action, BrowserAction::Open { .. });
        let discovers = matches!(request.action, BrowserAction::ListUserTabs);
        let starts = opens || discovers && !sessions.contains_key(&request.owner_id);
        if starts {
            if sessions.contains_key(&request.owner_id) {
                return Ok(BrowserResponse::Failed { session_id: request.session_id,
                    message: "This conversation already owns a browser connection; inspect or release it before opening another.".into() });
            }
            let Some(config) = &self.config else {
                return Ok(BrowserResponse::Failed { session_id: request.session_id,
                    message: "Chrome is not configured on this host. Add a [browser] section to its private Beep Boop configuration and configure extension pairing or a native debugging port for its existing Chrome.".into() });
            };
            let token_envs = config.token_envs();
            let selected = match config.select(profile) {
                Ok(config) => config,
                Err(message) => {
                    return Ok(BrowserResponse::Failed {
                        session_id: request.session_id,
                        message,
                    });
                }
            };
            let runtime = self
                .runtime
                .as_deref()
                .context("Browser runtime is unavailable")?;
            let process = match Process::start(runtime, &selected, request.session_id, profile.map(str::to_owned), &token_envs, self.tab_claims.clone(), &request.owner_id) {
                Ok(process) => process,
                Err(_) => return Ok(BrowserResponse::Failed {
                    session_id: request.session_id,
                    message: "The browser runtime could not start. Build or update Beep Boop on this host before connecting Chrome.".into(),
                }),
            };
            sessions.insert(request.owner_id.clone(), Arc::new(Mutex::new(process)));
        }
        let Some(process) = sessions.get(&request.owner_id).cloned() else {
            return Ok(BrowserResponse::Disconnected { session_id: request.session_id,
                message: "This host has no live browser connection for this conversation. Native tabs that an earlier connection did not confirm closed may still be open, and their cleanup was not verified. Previous tab handles are stale; inspect Chrome or open a new connection to continue.".into() });
        };
        drop(sessions);
        let mut live = process.lock().await;
        if live.session_id != request.session_id {
            return Ok(BrowserResponse::Disconnected { session_id: request.session_id,
                message: "This browser handle belongs to an older connection; inspect the current conversation's browser state.".into() });
        }
        if live.profile.as_deref() != profile {
            return Ok(BrowserResponse::Failed {
                session_id: request.session_id,
                message: format!(
                    "This conversation's browser connection uses the {} Chrome profile. Release it before choosing another profile.",
                    live.profile.as_deref().unwrap_or(DEFAULT_BROWSER_PROFILE)
                ),
            });
        }
        // Helpers share Chrome's native focus. Keep activation and its effect
        // together, including tab creation/navigation and active-tab cleanup.
        // Reads and dialog answers must still unblock another owner's renderer.
        let _native_input = if matches!(
            request.action,
            BrowserAction::Status
                | BrowserAction::ListUserTabs
                | BrowserAction::Snapshot { .. }
                | BrowserAction::WaitFor { .. }
                | BrowserAction::RetainTab { .. }
                | BrowserAction::HandleDialog { .. }
        ) {
            None
        } else {
            let mut interrupted = cancelled.clone();
            tokio::select! {
                guard = self.native_input.lock() => Some(guard),
                () = async {
                    loop {
                        if *interrupted.borrow() { break; }
                        if interrupted.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => None,
            }
        };
        if *cancelled.borrow() {
            if starts {
                // Allocation can finish while an interrupt arrives. No browser
                // action has started, so release the newly allocated helper.
                live.close().await;
                let mut sessions = self.sessions.lock().await;
                if sessions
                    .get(&request.owner_id)
                    .is_some_and(|saved| Arc::ptr_eq(saved, &process))
                {
                    sessions.remove(&request.owner_id);
                }
            }
            return Ok(BrowserResponse::Failed {
                session_id: request.session_id,
                message: "Browser operation was interrupted before it started.".into(),
            });
        }
        if let BrowserAction::ClaimUserTab { tab } = &request.action {
            let claims = self.tab_claims.lock().await;
            if claims
                .get(&tab.target_id)
                .is_some_and(|session| *session != request.session_id)
            {
                return Ok(BrowserResponse::Failed {
                    session_id: request.session_id,
                    message: "This tab is controlled by another conversation.".into(),
                });
            }
        }
        let result = timeout(Duration::from_secs(150), live.exchange(request)).await;
        let result = match result {
            Ok(Ok(mut reply)) => {
                if let BrowserResponse::UserTabs { tabs, .. } = &mut reply.response {
                    let claims = self.tab_claims.lock().await;
                    tabs.retain(|tab| !claims.contains_key(&tab.target_id));
                }
                Ok(reply.response)
            }
            Ok(Err(error)) => Err(error),
            Err(error) => Err(error.into()),
        };
        let release = match &result {
            Ok(BrowserResponse::Closed { .. } | BrowserResponse::Disconnected { .. }) | Err(_) => {
                true
            }
            Ok(BrowserResponse::Failed { .. }) => starts,
            _ => false,
        };
        if release {
            live.close().await;
            let mut sessions = self.sessions.lock().await;
            if sessions
                .get(&request.owner_id)
                .is_some_and(|saved| Arc::ptr_eq(saved, &process))
            {
                sessions.remove(&request.owner_id);
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::time::Duration;

    use tokio::{
        fs,
        sync::watch,
        time::{sleep, timeout},
    };
    use uuid::Uuid;

    use crate::TEST_HANG_LIMIT;
    use crate::browser::{
        BrowserAction, BrowserCapture, BrowserConfig, BrowserHost, BrowserRequest, BrowserResponse,
        BrowserTab, MAX_SCREENSHOT_BYTES,
    };

    #[test]
    fn the_largest_screenshot_reply_fits_one_host_frame() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let reply = crate::protocol::RuntimeCommand::HostReply {
            call_id: Uuid::new_v4().to_string(),
            result: crate::protocol::HostResult::Browser {
                response: BrowserResponse::Screenshot {
                    session_id: Uuid::new_v4(),
                    tabs: (0..32)
                        .map(|id| BrowserTab {
                            id,
                            url: format!("https://example.com/{}", "a".repeat(8192)),
                            title: "Invented title ".repeat(64),
                        })
                        .collect(),
                    capture: BrowserCapture {
                        data_base64: STANDARD.encode(vec![0xa5; MAX_SCREENSHOT_BYTES as usize]),
                        sha256: "0".repeat(64),
                    },
                },
            },
        };
        assert!(serde_json::to_vec(&reply).unwrap().len() < crate::runtime::MAX_FRAME_BYTES);
    }

    const FIXTURE: &str = r#"
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const {user_data_dir: directory} = JSON.parse(process.argv[2]);
writeFileSync(join(directory, 'pid'), String(process.pid));
writeFileSync(join(directory, 'config'), process.argv[2]);
writeFileSync(join(directory, 'token-envs'), process.env.BEEP_BOOP_BROWSER_TOKEN_ENVS ?? '');
writeFileSync(join(directory, 'wrapper'), process.env.AGENT_BROWSER_FIXTURE_WRAPPER ?? '');
writeFileSync(join(directory, 'actor'), process.env.BEEP_BOOP_ACTOR_CONVERSATION ?? '');
const input = createInterface({input:process.stdin});
input.on('line', async line => {
  const request = JSON.parse(line);
  appendFileSync(join(directory, 'effects'), request.operation_id + '\n');
  if (request.operation_id === 'leased') {
    writeFileSync(join(directory, 'leased'), 'leased');
    while (!existsSync(join(directory, 'continue'))) await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (request.operation_id === 'held') await new Promise(resolve => setTimeout(resolve, 200));
  if (request.operation_id === 'wrong-receipt') {
    process.stdout.write(JSON.stringify({operation_id:'other-operation',response:{type:'ready',session_id:request.session_id,tabs:[],output:'PRIVATE_FIXTURE_SENTINEL',is_error:false}})+'\n');
    return;
  }
  process.stdout.write(JSON.stringify({operation_id:request.operation_id,response:request.action.type==='release'
    ? {type:'closed',session_id:request.session_id,tabs:[],output:'released'}
    : {type:'ready',session_id:request.session_id,tabs:[],output:request.operation_id,is_error:false}})+'\n');
});
input.on('close', () => { writeFileSync(join(directory, 'closed'), 'closed'); });
"#;

    async fn host(directory: &Path) -> BrowserHost {
        fs::write(directory.join("browser-host.js"), FIXTURE)
            .await
            .unwrap();
        BrowserHost::new(
            &directory.join("bridge.js"),
            Some(BrowserConfig {
                user_data_dir: Some(directory.to_owned()),
                ..BrowserConfig::default()
            }),
        )
    }

    fn request(
        owner: impl ToString,
        session: Uuid,
        operation: &str,
        action: BrowserAction,
    ) -> BrowserRequest {
        BrowserRequest {
            owner_id: owner.to_string(),
            session_id: session,
            operation_id: operation.into(),
            action,
            profile: None,
        }
    }

    async fn wait_for(path: &Path) {
        timeout(TEST_HANG_LIMIT, async {
            while !path.exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn queued_input_cancels_while_other_owners_read_and_handle_dialogs() {
        let directory = tempfile::tempdir().unwrap();
        let host = std::sync::Arc::new(host(directory.path()).await);
        let reader = "1";
        let reader_session = Uuid::new_v4();
        let (_stop, cancelled) = watch::channel(false);
        assert!(matches!(
            host.execute(
                request(
                    reader,
                    reader_session,
                    "reader-open",
                    BrowserAction::Open {
                        url: "about:blank".into()
                    }
                ),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Ready { .. }
        ));
        let active_host = host.clone();
        let active_cancelled = cancelled.clone();
        let active = tokio::spawn(async move {
            active_host
                .execute(
                    request(
                        Uuid::new_v4(),
                        Uuid::new_v4(),
                        "leased",
                        BrowserAction::Open {
                            url: "about:blank".into(),
                        },
                    ),
                    active_cancelled,
                )
                .await
        });
        wait_for(&directory.path().join("leased")).await;
        let queued_owner = Uuid::new_v4();
        let queued_host = host.clone();
        let (stop_queued, queued_cancelled) = watch::channel(false);
        let mut queued = tokio::spawn(async move {
            queued_host
                .execute(
                    request(
                        queued_owner,
                        Uuid::new_v4(),
                        "queued",
                        BrowserAction::Open {
                            url: "about:blank".into(),
                        },
                    ),
                    queued_cancelled,
                )
                .await
        });
        timeout(TEST_HANG_LIMIT, async {
            while !host
                .sessions
                .lock()
                .await
                .contains_key(&queued_owner.to_string())
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let reads = timeout(TEST_HANG_LIMIT, async {
            let status = host
                .execute(
                    request(
                        reader,
                        reader_session,
                        "reader-status",
                        BrowserAction::Status,
                    ),
                    cancelled.clone(),
                )
                .await;
            let dialog = host
                .execute(
                    request(
                        reader,
                        reader_session,
                        "reader-dialog",
                        BrowserAction::HandleDialog {
                            tab_id: 1,
                            accept: true,
                            prompt_text: None,
                        },
                    ),
                    cancelled,
                )
                .await;
            (status, dialog)
        })
        .await;
        stop_queued.send(true).unwrap();
        let cancelled_reply = timeout(TEST_HANG_LIMIT, &mut queued).await;
        fs::write(directory.path().join("continue"), "continue")
            .await
            .unwrap();
        let active_reply = active.await.unwrap();
        // Drain held input before assertions, including a failed queue test.
        if cancelled_reply.is_err() {
            let _ = queued.await;
        }
        assert!(matches!(active_reply, BrowserResponse::Ready { .. }));
        let (status, dialog) = reads.unwrap();
        assert!(matches!(status, BrowserResponse::Ready { .. }));
        assert!(matches!(dialog, BrowserResponse::Ready { .. }));
        assert!(matches!(
            cancelled_reply.unwrap().unwrap(),
            BrowserResponse::Failed { .. }
        ));
        assert!(
            !host
                .sessions
                .lock()
                .await
                .contains_key(&queued_owner.to_string())
        );
        let effects = fs::read_to_string(directory.path().join("effects"))
            .await
            .unwrap();
        assert!(effects.contains("reader-status\n") && effects.contains("reader-dialog\n"));
        assert!(!effects.contains("queued\n"));
    }

    #[test]
    fn profile_selection_keeps_the_default_and_never_substitutes_an_unknown_name() {
        use crate::browser::BrowserProfile;
        let config = BrowserConfig {
            user_data_dir: Some("/example/chrome".into()),
            profile_dir_name: Some("Profile 1".into()),
            credential_command: Some(vec!["/example/with-credentials".into()]),
            profiles: [(
                "personal".to_owned(),
                BrowserProfile {
                    profile_dir_name: Some("Profile 2".into()),
                    token_env: Some("EXAMPLE_TOKEN_PERSONAL".into()),
                    ..BrowserProfile::default()
                },
            )]
            .into(),
            ..BrowserConfig::default()
        };
        for default in [None, Some("default")] {
            let selected = config.select(default).unwrap();
            assert_eq!(selected.profile_dir_name.as_deref(), Some("Profile 1"));
            assert_eq!(selected.token_env, None);
            assert!(
                selected.profiles.is_empty(),
                "The helper receives one profile"
            );
        }
        let personal = config.select(Some("personal")).unwrap();
        assert_eq!(personal.profile_dir_name.as_deref(), Some("Profile 2"));
        assert_eq!(
            personal.token_env.as_deref(),
            Some("EXAMPLE_TOKEN_PERSONAL")
        );
        assert_eq!(personal.user_data_dir, config.user_data_dir);
        assert_eq!(personal.credential_command, config.credential_command);
        let mut native = config.clone();
        native.profiles.insert(
            "native".into(),
            BrowserProfile {
                debugging_port: Some(9333),
                ..BrowserProfile::default()
            },
        );
        let native = native.select(Some("native")).unwrap();
        assert_eq!(native.debugging_port, Some(9333));
        assert_eq!(
            native.user_data_dir, None,
            "Native debugging never inherits the section's data root"
        );
        assert_eq!(native.profile_dir_name, None);
        let error = config.select(Some("work")).unwrap_err();
        assert!(
            error.contains("\"work\" is not configured")
                && error.contains("default, personal")
                && error.contains("does not substitute"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn a_named_profile_reaches_only_its_helper_and_an_unknown_one_starts_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let mut host = host(directory.path()).await;
        host.config.as_mut().unwrap().profiles.insert(
            "personal".into(),
            crate::browser::BrowserProfile {
                profile_dir_name: Some("Profile 2".into()),
                token_env: Some("EXAMPLE_TOKEN_PERSONAL".into()),
                ..Default::default()
            },
        );
        let (_stop, cancelled) = watch::channel(false);
        let named = |owner: Uuid, session, operation: &str, profile: &str| BrowserRequest {
            profile: Some(profile.into()),
            ..request(
                owner,
                session,
                operation,
                BrowserAction::Open {
                    url: "about:blank".into(),
                },
            )
        };
        let unknown = host
            .execute(
                named(Uuid::new_v4(), Uuid::new_v4(), "unknown", "work"),
                cancelled.clone(),
            )
            .await;
        assert!(
            matches!(&unknown, BrowserResponse::Failed { message, .. } if message.contains("\"work\" is not configured")),
            "{unknown:?}"
        );
        assert!(
            !directory.path().join("pid").exists(),
            "An unknown profile must not start a helper for any other profile"
        );
        let owner = Uuid::new_v4();
        let session = Uuid::new_v4();
        assert!(matches!(
            host.execute(named(owner, session, "open", "personal"), cancelled.clone())
                .await,
            BrowserResponse::Ready { .. }
        ));
        let config: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(directory.path().join("config"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(config["profile_dir_name"], "Profile 2");
        assert_eq!(config["token_env"], "EXAMPLE_TOKEN_PERSONAL");
        assert_eq!(config["user_data_dir"], directory.path().to_str().unwrap());
        assert!(config.get("profiles").is_none());
        assert_eq!(
            fs::read_to_string(directory.path().join("token-envs"))
                .await
                .unwrap(),
            "EXAMPLE_TOKEN_PERSONAL,PLAYWRIGHT_MCP_EXTENSION_TOKEN",
            "The helper learns every token variable's name so it can remove and redact them"
        );
        let switched = host
            .execute(
                BrowserRequest {
                    profile: Some("default".into()),
                    ..request(owner, session, "switch", BrowserAction::Status)
                },
                cancelled.clone(),
            )
            .await;
        assert!(
            matches!(&switched, BrowserResponse::Failed { message, .. } if message.contains("uses the personal Chrome profile")),
            "{switched:?}"
        );
        let unnamed = host
            .execute(
                request(owner, session, "unnamed", BrowserAction::Status),
                cancelled.clone(),
            )
            .await;
        assert!(
            matches!(&unnamed, BrowserResponse::Failed { message, .. } if message.contains("uses the personal Chrome profile")),
            "An omitted profile means the default, never the live named one: {unnamed:?}"
        );
        let default_owner = Uuid::new_v4();
        let default_session = Uuid::new_v4();
        let default_directory = tempfile::tempdir().unwrap();
        let default_host = self::host(default_directory.path()).await;
        assert!(matches!(
            default_host
                .execute(
                    request(
                        default_owner,
                        default_session,
                        "default-open",
                        BrowserAction::Open {
                            url: "about:blank".into()
                        }
                    ),
                    cancelled.clone()
                )
                .await,
            BrowserResponse::Ready { .. }
        ));
        let named_on_default = default_host
            .execute(
                BrowserRequest {
                    profile: Some("personal".into()),
                    ..request(
                        default_owner,
                        default_session,
                        "named-on-default",
                        BrowserAction::Status,
                    )
                },
                cancelled.clone(),
            )
            .await;
        assert!(
            matches!(&named_on_default, BrowserResponse::Failed { message, .. } if message.contains("uses the default Chrome profile")),
            "{named_on_default:?}"
        );
        drop(default_host);
        let in_profile = |operation: &str, action| BrowserRequest {
            profile: Some("personal".into()),
            ..request(owner, session, operation, action)
        };
        assert!(matches!(
            host.execute(
                in_profile("status", BrowserAction::Status),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Ready { .. }
        ));
        assert!(matches!(
            host.execute(in_profile("release", BrowserAction::Release), cancelled)
                .await,
            BrowserResponse::Closed { .. }
        ));
        wait_for(&directory.path().join("closed")).await;
    }

    #[tokio::test]
    async fn browser_credentials_wrap_only_the_owned_helper() {
        let directory = tempfile::tempdir().unwrap();
        let mut host = host(directory.path()).await;
        host.config.as_mut().unwrap().credential_command = Some(vec![
            "env".into(),
            "AGENT_BROWSER_FIXTURE_WRAPPER=wrapped".into(),
        ]);
        let owner = Uuid::new_v4();
        let session = Uuid::new_v4();
        let (_stop, cancelled) = watch::channel(false);
        assert!(matches!(
            host.execute(
                request(
                    owner,
                    session,
                    "open",
                    BrowserAction::Open {
                        url: "about:blank".into()
                    }
                ),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Ready { .. }
        ));
        assert_eq!(
            fs::read_to_string(directory.path().join("wrapper"))
                .await
                .unwrap(),
            "wrapped"
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("actor"))
                .await
                .unwrap(),
            owner.to_string()
        );
        assert!(matches!(
            host.execute(
                request(owner, session, "release", BrowserAction::Release),
                cancelled
            )
            .await,
            BrowserResponse::Closed { .. }
        ));
        wait_for(&directory.path().join("closed")).await;
    }

    #[tokio::test]
    async fn host_retains_connection_and_rejects_stale_handles_without_retargeting() {
        let directory = tempfile::tempdir().unwrap();
        let host = host(directory.path()).await;
        let owner = Uuid::new_v4();
        let session = Uuid::new_v4();
        let (_stop, cancelled) = watch::channel(false);
        assert!(matches!(
            host.execute(
                request(
                    owner,
                    session,
                    "open",
                    BrowserAction::Open {
                        url: "https://example.com".into()
                    }
                ),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Ready { .. }
        ));
        let stale = Uuid::new_v4();
        assert!(
            matches!(host.execute(request(owner, stale, "stale", BrowserAction::Status), cancelled.clone()).await, BrowserResponse::Disconnected { session_id, .. } if session_id == stale)
        );
        assert!(matches!(
            host.execute(
                request(owner, session, "status", BrowserAction::Status),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Ready { .. }
        ));
        assert!(matches!(
            host.execute(
                request(owner, session, "release", BrowserAction::Release),
                cancelled.clone()
            )
            .await,
            BrowserResponse::Closed { .. }
        ));
        assert_eq!(
            fs::read_to_string(directory.path().join("effects"))
                .await
                .unwrap(),
            "open\nstatus\nrelease\n"
        );
        wait_for(&directory.path().join("closed")).await;
        assert!(matches!(
            host.execute(
                request(owner, session, "after-close", BrowserAction::Status),
                cancelled
            )
            .await,
            BrowserResponse::Disconnected { .. }
        ));
    }

    #[tokio::test]
    async fn cancellation_keeps_issued_effect_but_fences_a_call_waiting_for_its_connection() {
        let directory = tempfile::tempdir().unwrap();
        let host = host(directory.path()).await;
        let owner = Uuid::new_v4();
        let session = Uuid::new_v4();
        let (_stop, cancelled) = watch::channel(false);
        let (stop_queued, queued_cancelled) = watch::channel(false);
        let opened = host.execute(
            request(
                owner,
                session,
                "held",
                BrowserAction::Open {
                    url: "https://example.com".into(),
                },
            ),
            cancelled.clone(),
        );
        let queued = async {
            wait_for(&directory.path().join("effects")).await;
            let operation = host.execute(
                request(
                    owner,
                    session,
                    "must-not-start",
                    BrowserAction::NewTab {
                        url: "https://example.com/another".into(),
                    },
                ),
                queued_cancelled,
            );
            let stop = async {
                sleep(Duration::from_millis(20)).await;
                stop_queued.send(true).unwrap();
            };
            let (result, ()) = tokio::join!(operation, stop);
            result
        };
        let (first, second) = tokio::join!(opened, queued);
        assert!(matches!(first, BrowserResponse::Ready { .. }));
        assert!(matches!(second, BrowserResponse::Failed { .. }));
        assert_eq!(
            fs::read_to_string(directory.path().join("effects"))
                .await
                .unwrap(),
            "held\n"
        );
        host.execute(
            request(owner, session, "release", BrowserAction::Release),
            cancelled,
        )
        .await;
    }

    #[tokio::test]
    async fn a_mismatched_receipt_is_uncertain_and_closes_only_its_owned_helper() {
        let directory = tempfile::tempdir().unwrap();
        let host = host(directory.path()).await;
        let owner = Uuid::new_v4();
        let session = Uuid::new_v4();
        let (_stop, cancelled) = watch::channel(false);
        let result = host
            .execute(
                request(
                    owner,
                    session,
                    "wrong-receipt",
                    BrowserAction::Open {
                        url: "https://example.com".into(),
                    },
                ),
                cancelled.clone(),
            )
            .await;
        let BrowserResponse::Uncertain {
            session_id,
            message,
        } = result
        else {
            panic!("An unrelated receipt must not confirm an effect");
        };
        assert_eq!(session_id, session);
        assert!(!message.contains("PRIVATE_FIXTURE_SENTINEL"));
        wait_for(&directory.path().join("closed")).await;
        let inspected = host
            .execute(
                request(owner, session, "inspect", BrowserAction::Status),
                cancelled,
            )
            .await;
        assert!(
            matches!(&inspected, BrowserResponse::Disconnected { message, .. } if message.contains("cleanup was not verified")),
            "The tab the lost helper opened may still be open: {inspected:?}"
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("effects"))
                .await
                .unwrap(),
            "wrong-receipt\n"
        );
    }

    #[tokio::test]
    async fn a_host_that_lost_a_conversations_connection_reports_unverified_tab_cleanup() {
        let directory = tempfile::tempdir().unwrap();
        let restarted = host(directory.path()).await;
        let (_stop, cancelled) = watch::channel(false);
        let session = Uuid::new_v4();
        for action in [BrowserAction::Status, BrowserAction::Release] {
            let reply = restarted
                .execute(
                    request(Uuid::new_v4(), session, "after-restart", action),
                    cancelled.clone(),
                )
                .await;
            assert!(
                matches!(&reply, BrowserResponse::Disconnected { session_id, message } if *session_id == session && message.contains("cleanup was not verified")),
                "A restarted host cannot know whether an earlier helper's tabs closed: {reply:?}"
            );
        }
    }

    #[tokio::test]
    async fn dropping_the_host_disconnects_its_helper_through_eof() {
        let directory = tempfile::tempdir().unwrap();
        let host = host(directory.path()).await;
        let (_stop, cancelled) = watch::channel(false);
        let result = host
            .execute(
                request(
                    Uuid::new_v4(),
                    Uuid::new_v4(),
                    "open",
                    BrowserAction::Open {
                        url: "https://example.com".into(),
                    },
                ),
                cancelled,
            )
            .await;
        assert!(matches!(result, BrowserResponse::Ready { .. }));
        let pid: i32 = fs::read_to_string(directory.path().join("pid"))
            .await
            .unwrap()
            .parse()
            .unwrap();
        drop(host);
        wait_for(&directory.path().join("closed")).await;
        timeout(TEST_HANG_LIMIT, async {
            while unsafe { libc::kill(pid, 0) } == 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
}
