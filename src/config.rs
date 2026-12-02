use std::{
    env, fs, io,
    num::NonZeroU64,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::ModelSelection;
use crate::protocol::WorkerLaunch;
use crate::sources::SourceConfig;

/// What a coordinator does with coding work. `full` keeps every upstream
/// tool. `assistant` hands coding to HumanLayer: it adds the Coding task
/// tools when a `[humanlayer]` section is present.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum Profile {
    #[default]
    Full,
    Assistant,
}

impl Profile {
    pub fn is_full(&self) -> bool {
        *self == Self::Full
    }

    /// The value the runtime reads from `AGENT_PROFILE`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Assistant => "assistant",
        }
    }
}

/// `[humanlayer]`: where this coordinator reaches its HumanLayer server.
/// Coordinator-local, like APNs; a worker never receives it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct HumanLayerConfig {
    /// Serves `/rpc/api/v1`.
    pub api_origin: String,
    /// Serves the synced shapes.
    pub sync_origin: String,
    /// Opens a task for a person, the target of deep links.
    pub app_origin: String,
    /// The public WorkOS client that signs this coordinator in.
    pub workos_client_id: String,
}

impl HumanLayerConfig {
    pub fn validate(&self) -> Result<()> {
        for (name, origin) in [
            ("api_origin", &self.api_origin),
            ("sync_origin", &self.sync_origin),
            ("app_origin", &self.app_origin),
        ] {
            let path = origin.split_once("://").map_or("", |(_, rest)| rest);
            ensure!(
                crate::failover::authority_url_allowed(origin) && !path.contains(['/', '?', '#']),
                "HumanLayer {name} must be an origin such as https://humanlayer.example.invalid: https, or http on a loopback address, with no path"
            );
        }
        ensure!(
            !self.workos_client_id.is_empty()
                && self.workos_client_id.len() <= 128
                && self
                    .workos_client_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'),
            "HumanLayer workos_client_id must be a WorkOS client ID such as client_01EXAMPLE"
        );
        Ok(())
    }
}

/// Holds this coordinator's own HumanLayer sign-in, beside its private config
/// and outside the state directory, so failover never replicates it.
pub const HUMANLAYER_SESSION_FILE: &str = "humanlayer-session.json";

/// What the runtime receives as `AGENT_HUMANLAYER_CONFIG`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct HumanLayerHandoff {
    pub section: HumanLayerConfig,
    pub session_file: PathBuf,
}

/// `[task_budget]`: bounds autonomous task work so a single PR or review loop
/// pauses for owner review instead of burning unbounded quota. A direct user
/// message to the task begins a fresh budget slice.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct TaskBudget {
    /// Maximum tool rounds inside a single worker or child-agent run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_turns_per_run: Option<u32>,
    /// Maximum autonomous coordinator or peer-task dispatches admitted to a task
    /// since its last direct user message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_autonomous_dispatches: Option<u32>,
    /// Maximum cumulative model calls across a task and its child agents since
    /// its last direct user message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_model_calls: Option<u32>,
    /// Maximum cumulative API-equivalent USD cost (when priced by the catalog)
    /// across a task and its child agents since its last direct user message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_cost_usd: Option<f64>,
}

impl TaskBudget {
    pub fn validate(&self) -> Result<()> {
        if let Some(turns) = self.max_turns_per_run {
            ensure!(
                TASK_MAX_TURNS_PER_RUN.contains(&turns),
                "Task budget max_turns_per_run must be between 1 and 500"
            );
        }
        if let Some(dispatches) = self.max_autonomous_dispatches {
            ensure!(
                TASK_MAX_AUTONOMOUS_DISPATCHES.contains(&dispatches),
                "Task budget max_autonomous_dispatches must be between 1 and 100"
            );
        }
        if let Some(calls) = self.max_model_calls {
            ensure!(
                TASK_MAX_MODEL_CALLS.contains(&calls),
                "Task budget max_model_calls must be between 1 and 5000"
            );
        }
        if let Some(cost) = self.max_cost_usd {
            ensure!(
                cost.is_finite() && cost > 0.0 && cost <= TASK_MAX_COST_USD,
                "Task budget max_cost_usd must be finite, greater than 0, and at most 10000"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ClientConfig {
    #[serde(skip)]
    pub path: Option<PathBuf>,
    #[serde(skip)]
    pub launch: Option<WorkerLaunch>,
    #[serde(default)]
    pub model: ModelSelection,
    #[serde(default)]
    pub context_repositories: Vec<PathBuf>,
    #[serde(default)]
    pub job_directories: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Profile::is_full")]
    pub profile: Profile,
    pub coordinator: Option<String>,
    pub coordinator_program: Option<String>,
    pub tailscale_socket: Option<PathBuf>,
    #[serde(default)]
    pub trusted_nodes: Vec<String>,
    #[serde(default)]
    pub trusted_user_ids: Vec<NonZeroU64>,
    pub node_name: Option<String>,
    /// Local Chrome connection settings never travel to another host.
    pub browser: Option<crate::browser::BrowserConfig>,
    /// APNs credentials are coordinator-local and never announced to workers.
    pub apns: Option<crate::notifications::ApnsConfig>,
    /// Local, like APNs.
    pub failover: Option<crate::failover::FailoverConfig>,
    /// Local, like APNs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub humanlayer: Option<HumanLayerConfig>,
    #[serde(default)]
    pub sources: Vec<SourceConfig>,
    #[serde(default = "default_poll_interval")]
    pub poll_interval_seconds: u64,
    /// How long a task terminal stays attached to finished work before the coordinator releases it.
    pub observer_release_after_seconds: Option<u32>,
    /// Local only: forwards this Mac's finished Scrawl captures as feedback.
    #[serde(default)]
    pub scrawl_feedback: bool,
    /// Coordinator-local: where Dreams may propose edits and how it checks them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dreams: Option<crate::dreams::DreamsPolicyFile>,
    /// Optional autonomous execution caps per task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_budget: Option<TaskBudget>,
}

impl ClientConfig {
    pub fn dreams_policy(&self) -> Result<Option<crate::dreams::DreamsPolicy>> {
        self.dreams
            .as_ref()
            .map(|file| {
                crate::dreams::DreamsPolicy::parse(
                    file,
                    &crate::dreams::ProtectedPaths {
                        config: self.path.as_deref(),
                        job_directories: &self.job_directories,
                    },
                )
            })
            .transpose()
    }

    /// The `[humanlayer]` section and the session file beside this config.
    /// A config read from no file has nowhere to keep a sign-in.
    pub fn humanlayer_handoff(&self) -> Option<HumanLayerHandoff> {
        let section = self.humanlayer.clone()?;
        let directory = self.path.as_deref()?.parent()?;
        Some(HumanLayerHandoff {
            section,
            session_file: directory.join(HUMANLAYER_SESSION_FILE),
        })
    }
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            path: None,
            launch: None,
            model: ModelSelection::default(),
            context_repositories: Vec::new(),
            job_directories: Vec::new(),
            profile: Profile::default(),
            coordinator: None,
            coordinator_program: None,
            tailscale_socket: None,
            trusted_nodes: Vec::new(),
            trusted_user_ids: Vec::new(),
            node_name: None,
            browser: None,
            apns: None,
            failover: None,
            humanlayer: None,
            sources: Vec::new(),
            poll_interval_seconds: default_poll_interval(),
            observer_release_after_seconds: None,
            scrawl_feedback: false,
            dreams: None,
            task_budget: None,
        }
    }
}

pub const OBSERVER_RELEASE_SECONDS: std::ops::RangeInclusive<u32> = 1..=86_400;
pub const TASK_MAX_TURNS_PER_RUN: std::ops::RangeInclusive<u32> = 1..=500;
pub const TASK_MAX_AUTONOMOUS_DISPATCHES: std::ops::RangeInclusive<u32> = 1..=100;
pub const TASK_MAX_MODEL_CALLS: std::ops::RangeInclusive<u32> = 1..=5_000;
pub const TASK_MAX_COST_USD: f64 = 10_000.0;

fn default_poll_interval() -> u64 {
    60
}

/// Declarative preferences cannot change a machine's connection or trust.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedSettings {
    pub model: Option<ModelSelection>,
    pub context_repositories: Option<Vec<PathBuf>>,
    pub job_directories: Option<Vec<PathBuf>>,
    pub sources: Option<Vec<SourceConfig>>,
    /// Apply only ownership routing, preserving account selection and other intake.
    pub github_owner_filter: Option<crate::sources::github::GitHubOwnerFilter>,
    pub poll_interval_seconds: Option<u64>,
    pub profile: Option<Profile>,
    /// Where HumanLayer lives. The sign-in stays private to the host.
    pub humanlayer: Option<HumanLayerConfig>,
    /// Declarative per-task autonomous execution limits.
    pub task_budget: Option<TaskBudget>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ApplyResult {
    pub changed: bool,
    pub path: PathBuf,
}

pub fn apply(path: &Path, settings_path: &Path) -> Result<ApplyResult> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let managed: ManagedSettings = toml::from_str(
        &fs::read_to_string(settings_path).context("Could not read managed agent settings")?,
    )
    .context("Invalid managed agent TOML")?;
    let path = std::path::absolute(path)?;
    let metadata = fs::symlink_metadata(&path)
        .context("Private agent configuration must already exist; run beep-boop init first")?;
    ensure!(
        metadata.is_file(),
        "Private agent configuration must be a regular file, not a symlink"
    );
    let original =
        fs::read_to_string(&path).context("Could not read private agent configuration")?;
    let mut config: ClientConfig =
        toml::from_str(&original).context("Invalid private agent TOML")?;
    let previous = toml::to_string(&config)?;
    if let Some(model) = managed.model {
        config.model = model;
    }
    if let Some(repositories) = managed.context_repositories {
        config.context_repositories = repositories;
    }
    if let Some(directories) = managed.job_directories {
        config.job_directories = directories;
    }
    if let Some(sources) = managed.sources {
        config.sources = sources;
    }
    if let Some(filter) = managed.github_owner_filter {
        filter.validate()?;
        let mut found = false;
        for source in &mut config.sources {
            if let SourceConfig::GitHub { owner_filter, .. } = source {
                *owner_filter = Some(filter.clone());
                found = true;
            }
        }
        ensure!(
            found,
            "GitHub ownership preferences require an existing GitHub source and account selection"
        );
    }
    if let Some(interval) = managed.poll_interval_seconds {
        config.poll_interval_seconds = interval;
    }
    if let Some(profile) = managed.profile {
        config.profile = profile;
    }
    if let Some(humanlayer) = managed.humanlayer {
        config.humanlayer = Some(humanlayer);
    }
    if let Some(budget) = managed.task_budget {
        config.task_budget = Some(budget);
    }
    // Path expansion is a runtime view; retain portable ~/ paths on disk.
    validate(&mut config.clone())?;
    let contents = toml::to_string_pretty(&config)?;
    if toml::to_string(&config)? == previous {
        return Ok(ApplyResult {
            changed: false,
            path,
        });
    }
    let directory = path
        .parent()
        .context("Configuration has no parent directory")?;
    let temporary = directory.join(format!(".agent-config-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .context("Could not prepare private agent configuration")?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        // Refuse to clobber an edit made while preparing the replacement.
        ensure!(
            fs::read_to_string(&path)? == original,
            "Beep Boop configuration changed while applying preferences; retry after reviewing it"
        );
        fs::rename(&temporary, &path).context("Could not replace private agent configuration")?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    Ok(ApplyResult {
        changed: true,
        path,
    })
}

pub fn default_path() -> Result<PathBuf> {
    Ok(env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".config")))
        .context("No configuration directory is available")?
        .join("agent/config.toml"))
}

pub fn initialize(path: &Path, coordinator: Option<&str>) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    #[derive(Serialize)]
    struct WorkerConfig<'a> {
        coordinator: &'a str,
    }
    let contents = match coordinator {
        Some(value) => {
            validate_coordinator(value)?;
            toml::to_string_pretty(&WorkerConfig { coordinator: value })?
        }
        None => include_str!("../examples/coordinator.toml").to_owned(),
    };
    // Run the same strict parser before publishing a configuration template.
    let _: ClientConfig = toml::from_str(&contents)?;
    if let Some(parent) = path.parent() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .with_context(|| {
            format!(
                "Could not create {}; existing configuration is never overwritten",
                path.display()
            )
        })?;
    use std::io::Write;
    file.write_all(contents.as_bytes())?;
    Ok(())
}

pub fn load(explicit: Option<&Path>) -> Result<ClientConfig> {
    let path = match explicit {
        Some(path) => path.to_owned(),
        None => default_path()?,
    };
    let mut config: ClientConfig = match fs::read_to_string(&path) {
        Ok(contents) => toml::from_str(&contents)
            .with_context(|| format!("Invalid agent TOML configuration at {}", path.display()))?,
        Err(error) if error.kind() == io::ErrorKind::NotFound && explicit.is_none() => {
            ClientConfig::default()
        }
        Err(error) => return Err(error).context("Could not read agent configuration"),
    };
    if path.is_file() {
        config.path =
            Some(fs::canonicalize(&path).context("Could not resolve agent configuration")?);
    }
    validate(&mut config)?;
    Ok(config)
}

fn validate(config: &mut ClientConfig) -> Result<()> {
    config.model.validate()?;
    let home = dirs::home_dir();
    if let Some(apns) = &mut config.apns {
        ensure!(
            !config
                .path
                .as_ref()
                .is_some_and(|path| path.starts_with("/nix/store")),
            "APNs configuration belongs in a private local file, outside the Nix store"
        );
        apns.key_file = context_repository_path(&apns.key_file, home.as_deref())?;
        apns.validate()?;
    }
    if let Some(failover) = &mut config.failover {
        ensure!(
            !config
                .path
                .as_ref()
                .is_some_and(|path| path.starts_with("/nix/store")),
            "Failover configuration belongs in a private local file, outside the Nix store"
        );
        failover.token_file = context_repository_path(&failover.token_file, home.as_deref())?;
        failover.validate()?;
    }
    if let Some(browser) = &mut config.browser {
        validate_browser(browser, home.as_deref())?;
    }
    if let Some(humanlayer) = &config.humanlayer {
        humanlayer.validate()?;
    }
    if let Some(budget) = &config.task_budget {
        budget.validate()?;
    }
    for repository in &mut config.context_repositories {
        *repository = context_repository_path(repository, home.as_deref())?;
    }
    for directory in &mut config.job_directories {
        *directory = context_repository_path(directory, home.as_deref())?;
    }
    if let Some(dreams) = &mut config.dreams {
        dreams.repository = context_repository_path(&dreams.repository, home.as_deref())?;
    }
    config.dreams_policy()?;
    crate::tailnet::PeerPolicy::new(&config.trusted_nodes, &config.trusted_user_ids)?;
    crate::tailnet::Daemon::new(config.tailscale_socket.as_deref())?;
    ensure!(
        (10..=3600).contains(&config.poll_interval_seconds),
        "Source polling interval must be between 10 and 3600 seconds"
    );
    if let Some(seconds) = config.observer_release_after_seconds {
        ensure!(
            OBSERVER_RELEASE_SECONDS.contains(&seconds),
            "Observer release delay must be between 1 and 86400 seconds"
        );
    }
    if let Some(name) = &config.node_name {
        ensure!(
            !name.trim().is_empty() && name.len() <= 128 && !name.chars().any(char::is_control),
            "Node name must be readable and at most 128 bytes"
        );
    }
    if let Some(coordinator) = &config.coordinator {
        validate_coordinator(coordinator)?;
    }
    for source in &config.sources {
        source.validate()?;
    }
    Ok(())
}

/// Checks the default profile and every named profile on their own. A named
/// profile must select its own Chrome profile and pairing token: inheriting
/// either from the default would silently connect to another account.
fn validate_browser(
    browser: &mut crate::browser::BrowserConfig,
    home: Option<&Path>,
) -> Result<()> {
    validate_browser_profile(
        crate::browser::DEFAULT_BROWSER_PROFILE,
        &mut browser.user_data_dir,
        browser.profile_dir_name.as_deref(),
        browser.debugging_port,
        browser.credential_command.as_deref(),
        browser.token_env.as_deref(),
        home,
    )?;
    // Each profile must reach its own Chrome profile and read its own token.
    let mut directories = vec![(
        browser.user_data_dir.clone(),
        browser.profile_dir_name.clone(),
    )];
    let mut tokens = vec![
        browser
            .token_env
            .clone()
            .unwrap_or_else(|| DEFAULT_TOKEN_ENV.to_owned()),
    ];
    let mut ports: Vec<u16> = browser.debugging_port.into_iter().collect();
    for (name, profile) in &mut browser.profiles {
        ensure!(
            !name.is_empty()
                && name.len() <= 64
                && name.chars().all(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '-' | '_')
                }),
            "Chrome profile names use letters, digits, - and _, such as personal"
        );
        ensure!(
            name != crate::browser::DEFAULT_BROWSER_PROFILE,
            "The default Chrome profile is the [browser] section itself; give other profiles other names"
        );
        validate_browser_profile(
            name,
            &mut profile.user_data_dir,
            profile.profile_dir_name.as_deref(),
            profile.debugging_port,
            profile.credential_command.as_deref(),
            profile.token_env.as_deref(),
            home,
        )?;
        if let Some(port) = profile.debugging_port {
            ensure!(
                !ports.contains(&port),
                "Chrome profile {name} reuses another profile's debugging_port"
            );
            ports.push(port);
            continue;
        }
        let (Some(directory), Some(token)) = (&profile.profile_dir_name, &profile.token_env) else {
            anyhow::bail!(
                "Chrome profile {name} needs its own profile_dir_name and token_env (or a debugging_port); each profile has its own account and pairing token"
            );
        };
        let root = profile
            .user_data_dir
            .clone()
            .or_else(|| browser.user_data_dir.clone());
        ensure!(
            !directories
                .iter()
                .any(|(other_root, other)| *other_root == root && other.as_ref() == Some(directory))
                && !tokens.contains(token),
            "Chrome profile {name} reuses another profile's profile_dir_name or token_env"
        );
        directories.push((root, Some(directory.clone())));
        tokens.push(token.clone());
    }
    Ok(())
}

use crate::browser::DEFAULT_TOKEN_ENV;

fn validate_browser_profile(
    name: &str,
    user_data_dir: &mut Option<PathBuf>,
    profile_dir_name: Option<&str>,
    debugging_port: Option<u16>,
    credential_command: Option<&[String]>,
    token_env: Option<&str>,
    home: Option<&Path>,
) -> Result<()> {
    if let Some(path) = user_data_dir {
        *path = context_repository_path(path, home)?;
    }
    if let Some(profile) = profile_dir_name {
        ensure!(
            !profile.is_empty()
                && profile != "."
                && profile != ".."
                && !profile.contains(['/', '\\'])
                && !profile.chars().any(char::is_control),
            "Chrome profile must be a directory name such as Default or Profile 1"
        );
    }
    if let Some(port) = debugging_port {
        ensure!(
            port != 0,
            "Chrome debugging port must be between 1 and 65535"
        );
        ensure!(
            user_data_dir.is_none() && profile_dir_name.is_none(),
            "Chrome native debugging selects the connected browser's current profile; omit user_data_dir and profile_dir_name"
        );
    }
    if let Some(command) = credential_command {
        ensure!(
            command.first().is_some_and(|program| !program.is_empty())
                && command.iter().all(|argument| !argument.contains('\0')),
            "Browser credential command requires an executable and valid arguments"
        );
    }
    if let Some(variable) = token_env {
        ensure!(
            !variable.is_empty()
                && variable.len() <= 128
                && !variable.starts_with(|character: char| character.is_ascii_digit())
                && variable
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '_'),
            "Chrome profile {name} token_env must be an environment variable name"
        );
    }
    Ok(())
}

fn context_repository_path(path: &Path, home: Option<&Path>) -> Result<PathBuf> {
    let expanded = match path.strip_prefix("~") {
        Ok(relative) => home
            .context("No home directory is available for a context repository")?
            .join(relative),
        Err(_) => path.to_owned(),
    };
    ensure!(
        expanded.is_absolute(),
        "Context repositories need absolute paths or ~/ paths"
    );
    Ok(expanded)
}

pub fn validate_coordinator(value: &str) -> Result<()> {
    if let Some(address) = value.strip_prefix("tailscale://") {
        tailnet_address(address)?;
        return Ok(());
    }
    ensure!(
        !value.is_empty()
            && !value.starts_with('-')
            && value
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || "-._@:".contains(ch)),
        "Coordinator must be an SSH host or user@host, without shell syntax"
    );
    Ok(())
}

pub fn tailnet_address(value: &str) -> Result<std::net::SocketAddr> {
    use std::net::{Ipv4Addr, SocketAddr};
    let address = match value.parse::<Ipv4Addr>() {
        Ok(ip) => SocketAddr::from((ip, crate::tailnet::DEFAULT_PORT)),
        Err(_) => value
            .parse::<SocketAddr>()
            .context("Use the coordinator's Tailscale IPv4 address, with an optional port")?,
    };
    ensure!(
        address.port() != 0,
        "Tailnet coordinator needs a nonzero port"
    );
    let std::net::IpAddr::V4(ip) = address.ip() else {
        anyhow::bail!("Use the coordinator's Tailscale IPv4 address");
    };
    let octets = ip.octets();
    ensure!(
        octets[0] == 100 && (64..=127).contains(&octets[1]),
        "Coordinator address must be a Tailscale IP"
    );
    Ok(address)
}

pub fn program() -> Result<PathBuf> {
    let executable = env::current_exe()?;
    // Nix starts the unwrapped binary; children must retain its runtime wrapper.
    let wrapper = executable.with_file_name("beep-boop");
    Ok(if wrapper.is_file() {
        wrapper
    } else {
        executable
    })
}

#[cfg(test)]
mod tests {
    use crate::config::{context_repository_path, load, tailnet_address, validate_coordinator};

    #[test]
    fn provider_default_model_roundtrips_without_changing_the_application_default() {
        use crate::{
            config::ClientConfig,
            models::{ModelSelection, Reasoning},
        };
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        // Only absence of the entire application model preference selects xhigh.
        std::fs::write(&path, "").unwrap();
        assert_eq!(load(Some(&path)).unwrap().model, ModelSelection::default());
        assert_eq!(
            load(Some(&path)).unwrap().model.reasoning,
            Some(Reasoning::Xhigh)
        );
        let expected = ModelSelection {
            reasoning: None,
            ..ModelSelection::default()
        };
        let mut config = ClientConfig {
            model: expected.clone(),
            ..ClientConfig::default()
        };
        for _ in 0..2 {
            std::fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
            config = load(Some(&path)).unwrap();
            assert_eq!(
                config.model, expected,
                "An explicitly present model must retain provider-default effort through TOML"
            );
        }
    }

    #[test]
    fn unrelated_managed_apply_preserves_provider_default_model() {
        use crate::{config::ClientConfig, models::ModelSelection};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let expected = ModelSelection {
            reasoning: None,
            ..ModelSelection::default()
        };
        let config = ClientConfig {
            model: expected.clone(),
            ..ClientConfig::default()
        };
        std::fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
        let settings = directory.path().join("managed.toml");
        std::fs::write(&settings, "poll_interval_seconds = 120\n").unwrap();
        assert!(crate::config::apply(&path, &settings).unwrap().changed);
        let saved = load(Some(&path)).unwrap();
        assert_eq!(
            saved.model, expected,
            "Applying an unrelated preference must not change effort"
        );
        assert_eq!(saved.poll_interval_seconds, 120);
        assert!(!crate::config::apply(&path, &settings).unwrap().changed);
    }

    #[test]
    fn managed_apply_can_select_provider_default_model() {
        use crate::{config::ClientConfig, models::ModelSelection};
        #[derive(serde::Serialize)]
        struct ManagedModel {
            model: ModelSelection,
        }
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, toml::to_string(&ClientConfig::default()).unwrap()).unwrap();
        let expected = ModelSelection {
            reasoning: None,
            ..ModelSelection::default()
        };
        let settings = directory.path().join("managed.toml");
        std::fs::write(
            &settings,
            toml::to_string(&ManagedModel {
                model: expected.clone(),
            })
            .unwrap(),
        )
        .unwrap();
        assert!(crate::config::apply(&path, &settings).unwrap().changed);
        assert_eq!(load(Some(&path)).unwrap().model, expected);
        assert!(!crate::config::apply(&path, &settings).unwrap().changed);
    }

    #[test]
    fn apns_is_private_preserved_configuration_not_a_managed_preference() {
        use crate::notifications::{ApnsConfig, ApnsEnvironment};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let key_file = directory.path().join("AuthKey.p8");
        let mut config = crate::config::ClientConfig {
            apns: Some(ApnsConfig {
                team_id: "TEAM000001".into(),
                key_id: "KEY0000001".into(),
                topic: "dev.example.Agent".into(),
                key_file: key_file.clone(),
                environment: ApnsEnvironment::Production,
            }),
            ..Default::default()
        };
        std::fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
        let settings = directory.path().join("managed.toml");
        std::fs::write(&settings, "poll_interval_seconds = 120\n").unwrap();
        assert!(crate::config::apply(&path, &settings).unwrap().changed);
        let saved = load(Some(&path)).unwrap();
        assert_eq!(saved.apns.unwrap().key_file, key_file);
        #[derive(serde::Serialize)]
        struct Attempt<'a> {
            apns: &'a Option<ApnsConfig>,
        }
        let managed = toml::to_string(&Attempt { apns: &config.apns }).unwrap();
        assert!(toml::from_str::<crate::config::ManagedSettings>(&managed).is_err());
        config.path = Some("/nix/store/example/config.toml".into());
        assert!(crate::config::validate(&mut config).is_err());
    }

    #[test]
    fn failover_is_a_private_section_with_a_checked_authority_and_token_file() {
        use std::{os::unix::fs::PermissionsExt, path::Path};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let private = directory.path().join("private-token");
        let shared = directory.path().join("shared-token");
        for (file, mode) in [(&private, 0o600), (&shared, 0o640)] {
            std::fs::write(file, "invented-token").unwrap();
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let holder = "holder = '22222222-2222-4222-8222-222222222222'\n";
        let section = |url: &str, holder: &str, token: &Path| {
            format!(
                "[failover]\nurl = '{url}'\n{holder}token_file = '{}'\n",
                token.display()
            )
        };
        let authority = "https://authority.example.invalid/coordinators/one";
        for (url, holder) in [
            (authority, holder),
            ("https://authority.example.invalid:8443", holder),
            ("http://127.0.0.1:8787", holder),
            ("http://127.0.0.2:8787/coordinators/one", holder),
            ("http://localhost:8787", holder),
            ("http://[::1]:8787", holder),
            (authority, ""),
        ] {
            let config = section(url, holder, &private);
            std::fs::write(&path, &config).unwrap();
            let failover = load(Some(&path)).unwrap().failover.unwrap();
            assert_eq!(failover.url.as_str(), url);
            assert_eq!(failover.holder.is_some(), !holder.is_empty(), "{config}");
            assert_eq!(failover.token_file, private);
        }
        for config in [
            section("http://authority.example.invalid", holder, &private),
            section("http://127.0.0.1.example.invalid:8787", holder, &private),
            section("http://192.0.2.1:8787", holder, &private),
            section("http://[2001:db8::1]:8787", holder, &private),
            section("ftp://authority.example.invalid", holder, &private),
            section("https://", holder, &private),
            section(
                "https://user:secret@authority.example.invalid",
                holder,
                &private,
            ),
            section(
                "http://authority.example.invalid\\@127.0.0.1",
                holder,
                &private,
            ),
            section("http://127.0.0.1%2eexample.invalid", holder, &private),
            section("https://authority.example.invalid:0", holder, &private),
            section("https://authority.example.invalid:+443", holder, &private),
            section("https://authority.example.invalid :443", holder, &private),
            section(authority, "holder = 'not-a-holder'\n", &private),
            section(authority, holder, &shared),
            section(authority, holder, &directory.path().join("missing-token")),
            section(authority, holder, Path::new("/nix/store/invented-token")),
            section(authority, holder, Path::new("relative/token")),
            section(authority, holder, &private) + "holder_id = 'invented'\n",
        ] {
            std::fs::write(&path, &config).unwrap();
            assert!(load(Some(&path)).is_err(), "{config}");
        }
        let config = section(authority, holder, &private);
        std::fs::write(&path, &config).unwrap();
        let mut loaded = load(Some(&path)).unwrap();
        loaded.path = Some("/nix/store/example/config.toml".into());
        assert!(crate::config::validate(&mut loaded).is_err());
        let settings = directory.path().join("managed.toml");
        std::fs::write(&settings, "poll_interval_seconds = 120\n").unwrap();
        assert!(crate::config::apply(&path, &settings).unwrap().changed);
        let failover = load(Some(&path)).unwrap().failover.unwrap();
        assert_eq!(failover.url.as_str(), authority);
        let retained = std::fs::read(&path).unwrap();
        std::fs::write(&settings, section(authority, holder, &private)).unwrap();
        assert!(crate::config::apply(&path, &settings).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), retained);
    }

    #[test]
    fn the_owner_watch_interval_defaults_to_30_seconds_and_stays_between_1_and_3600() {
        use std::{os::unix::fs::PermissionsExt, time::Duration};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let token = directory.path().join("token");
        std::fs::write(&token, "invented-token").unwrap();
        std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o600)).unwrap();
        let section = |extra: &str| {
            format!(
                "[failover]\nurl = 'https://authority.example.invalid'\ntoken_file = '{}'\n{extra}",
                token.display()
            )
        };
        for (extra, interval) in [
            ("", 30),
            ("watch_interval_seconds = 1\n", 1),
            ("watch_interval_seconds = 3600\n", 3600),
        ] {
            std::fs::write(&path, section(extra)).unwrap();
            let failover = load(Some(&path)).unwrap().failover.unwrap();
            assert_eq!(failover.watch_interval(), Duration::from_secs(interval));
        }
        for extra in [
            "watch_interval_seconds = 0\n",
            "watch_interval_seconds = 3601\n",
        ] {
            std::fs::write(&path, section(extra)).unwrap();
            assert!(load(Some(&path)).is_err(), "{extra}");
        }
    }

    #[test]
    fn initialization_publishes_real_private_settings_and_never_overwrites() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        for coordinator in [None, Some("tailscale://100.64.0.10")] {
            let path = directory.path().join(if coordinator.is_some() {
                "worker/config.toml"
            } else {
                "coordinator/config.toml"
            });
            crate::config::initialize(&path, coordinator).unwrap();
            let config = load(Some(&path)).unwrap();
            assert_eq!(config.coordinator.as_deref(), coordinator);
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            let original = std::fs::read(&path).unwrap();
            assert!(crate::config::initialize(&path, Some("tailscale://100.64.0.11")).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
        assert!(
            crate::config::initialize(&directory.path().join("bad.toml"), Some("127.0.0.1;bad"))
                .is_err()
        );
        assert!(!directory.path().join("bad.toml").exists());
    }

    #[test]
    fn checked_in_examples_use_the_real_configuration_contract() {
        use crate::models::ModelProvider;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("examples");
        let coordinator = load(Some(&root.join("coordinator.toml"))).unwrap();
        assert!(coordinator.coordinator.is_none());
        assert_eq!(coordinator.model.provider, ModelProvider::OpenAi);
        assert!(coordinator.sources.iter().any(|source| source.enabled()));
        let client = load(Some(&root.join("client.toml"))).unwrap();
        assert_eq!(
            client.coordinator.as_deref(),
            Some("tailscale://100.64.0.10")
        );
        assert!(client.sources.is_empty());
        assert_eq!(tailnet_address("100.64.0.10").unwrap().port(), 43187);
        assert_eq!(tailnet_address("100.64.0.10:50000").unwrap().port(), 50000);
        for invalid in [
            "0.0.0.0",
            "127.0.0.1",
            "192.168.1.2",
            "100.64.0.10:0",
            "[::1]:43187",
        ] {
            assert!(tailnet_address(invalid).is_err());
        }
    }
    #[test]
    fn rejects_shell_syntax_and_obsolete_manual_host_bindings() {
        assert!(validate_coordinator("owner@desktop").is_ok());
        for value in [
            "-oProxyCommand=bad",
            "host; touch file",
            "$(command)",
            "host name",
        ] {
            assert!(validate_coordinator(value).is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        std::fs::write(&path, "[[hosts]]\nname='Desktop'\ncwd='/workspace'\nagent_program='agent'\n[[hosts]]\nname='desktop'\ncwd='/workspace'\nagent_program='agent'\n").unwrap();
        assert!(load(Some(&path)).is_err());
    }

    #[test]
    fn managed_github_partition_preserves_accounts_and_unrelated_intake() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let settings = directory.path().join("settings.toml");
        std::fs::write(&path, "[[sources]]\nprovider='google'\nenabled=false\nnamespaces=['google.fixture']\n[[sources]]\nprovider='github'\nenabled=true\nnamespaces=['github.fixture']\n").unwrap();
        std::fs::write(
            &settings,
            "[github_owner_filter]\nmode='exclude'\nowners=['Example-Collective']\n",
        )
        .unwrap();
        let before = load(Some(&path)).unwrap();
        assert!(super::apply(&path, &settings).unwrap().changed);
        let after = load(Some(&path)).unwrap();
        assert_eq!(
            serde_json::to_value(&before.sources[0]).unwrap(),
            serde_json::to_value(&after.sources[0]).unwrap()
        );
        let github = serde_json::to_value(&after.sources[1]).unwrap();
        assert_eq!(github["namespaces"], serde_json::json!(["github.fixture"]));
        assert_eq!(github["enabled"], true);
        assert_eq!(github["owner_filter"]["mode"], "exclude");
        assert!(!super::apply(&path, &settings).unwrap().changed);
        let retained = std::fs::read(&path).unwrap();
        std::fs::write(
            &settings,
            "[github_owner_filter]\nmode='exclude'\nowners=['Example/NotOwner']\n",
        )
        .unwrap();
        assert!(super::apply(&path, &settings).is_err());
        assert_eq!(retained, std::fs::read(&path).unwrap());
    }

    #[test]
    fn toml_settings_preserve_model_defaults_and_source_switches() {
        use crate::models::{ModelProvider, Reasoning};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(
            &path,
            r#"
          [model]
          provider = 'anthropic'
          model_id = 'example-model'
          reasoning = 'high'
          fast = true
          [[sources]]
          provider = 'github'
          enabled = false
          [[sources]]
          provider = 'messages'
        "#,
        )
        .unwrap();
        let config = load(Some(&path)).unwrap();
        assert_eq!(config.model.provider, ModelProvider::Anthropic);
        assert_eq!(config.model.reasoning, Some(Reasoning::High));
        assert!(config.model.fast);
        assert!(!config.sources[0].enabled());
        assert!(config.sources[1].enabled());
        assert_eq!(
            config.path.as_ref().unwrap(),
            &std::fs::canonicalize(&path).unwrap()
        );
    }

    #[test]
    fn browser_profiles_extend_the_unchanged_default_section_and_need_their_own_identity() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let section = r#"[browser]
profile_dir_name = "Profile 1"
credential_command = ["/example/with-credentials"]
"#;
        std::fs::write(&path, section).unwrap();
        let single = load(Some(&path)).unwrap().browser.unwrap();
        assert_eq!(single.profile_dir_name.as_deref(), Some("Profile 1"));
        assert!(single.profiles.is_empty() && single.token_env.is_none());
        std::fs::write(
            &path,
            format!(
                "{section}\n[browser.profiles.personal]\nprofile_dir_name = \"Profile 2\"\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n"
            ),
        )
        .unwrap();
        let named = load(Some(&path)).unwrap().browser.unwrap();
        assert_eq!(named.profile_dir_name.as_deref(), Some("Profile 1"));
        let personal = &named.profiles["personal"];
        assert_eq!(personal.profile_dir_name.as_deref(), Some("Profile 2"));
        assert_eq!(
            personal.token_env.as_deref(),
            Some("EXAMPLE_TOKEN_PERSONAL")
        );
        std::fs::write(
            &path,
            format!(
                "{section}\n[browser.profiles.other-root]\nuser_data_dir = \"/example/other-chrome\"\nprofile_dir_name = \"Profile 1\"\ntoken_env = \"EXAMPLE_TOKEN_OTHER\"\n"
            ),
        )
        .unwrap();
        assert!(
            load(Some(&path)).is_ok(),
            "The same directory name under another data root is another profile"
        );
        for (profile, expected) in [
            (
                "[browser.profiles.personal]\nprofile_dir_name = \"Profile 2\"\n",
                "own profile_dir_name and token_env",
            ),
            (
                "[browser.profiles.personal]\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n",
                "own profile_dir_name and token_env",
            ),
            (
                "[browser.profiles.personal]\nprofile_dir_name = \"Profile 1\"\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n",
                "reuses another profile",
            ),
            (
                "[browser.profiles.personal]\nprofile_dir_name = \"Profile 2\"\ntoken_env = \"PLAYWRIGHT_MCP_EXTENSION_TOKEN\"\n",
                "reuses another profile",
            ),
            (
                "[browser.profiles.default]\nprofile_dir_name = \"Profile 2\"\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n",
                "[browser] section itself",
            ),
            (
                "[browser.profiles.\"two words\"]\nprofile_dir_name = \"Profile 2\"\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n",
                "letters, digits",
            ),
            (
                "[browser.profiles.personal]\nprofile_dir_name = \"../Profile 2\"\ntoken_env = \"EXAMPLE_TOKEN_PERSONAL\"\n",
                "directory name",
            ),
            (
                "[browser.profiles.personal]\nprofile_dir_name = \"Profile 2\"\ntoken_env = \"NOT-A-NAME\"\n",
                "environment variable name",
            ),
            (
                "[browser.profiles.personal]\ndebugging_port = 9222\nprofile_dir_name = \"Profile 2\"\n",
                "omit user_data_dir and profile_dir_name",
            ),
            (
                "[browser.profiles.one]\ndebugging_port = 9222\n[browser.profiles.two]\ndebugging_port = 9222\n",
                "reuses another profile's debugging_port",
            ),
        ] {
            std::fs::write(&path, format!("{section}\n{profile}")).unwrap();
            let error = format!("{:#}", load(Some(&path)).err().expect(profile));
            assert!(error.contains(expected), "{profile}: {error}");
        }
        std::fs::write(
            &path,
            "[browser]\ndebugging_port = 9222\n[browser.profiles.personal]\ndebugging_port = 9222\n",
        )
        .unwrap();
        let error = format!("{:#}", load(Some(&path)).err().unwrap());
        assert!(
            error.contains("reuses another profile's debugging_port"),
            "{error}"
        );
    }

    #[test]
    fn trusted_human_ids_are_numeric_nonzero_unique_private_settings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, "trusted_user_ids = [42, 43]\n").unwrap();
        let config = load(Some(&path)).unwrap();
        assert_eq!(
            config
                .trusted_user_ids
                .iter()
                .map(|id| id.get())
                .collect::<Vec<_>>(),
            vec![42, 43]
        );
        let serialized = toml::to_string(&config).unwrap();
        let decoded: crate::config::ClientConfig = toml::from_str(&serialized).unwrap();
        assert_eq!(decoded.trusted_user_ids, config.trusted_user_ids);
        let settings = directory.path().join("managed.toml");
        std::fs::write(&settings, "poll_interval_seconds = 120\n").unwrap();
        assert!(crate::config::apply(&path, &settings).unwrap().changed);
        assert_eq!(
            load(Some(&path)).unwrap().trusted_user_ids,
            config.trusted_user_ids
        );
        std::fs::write(&settings, "trusted_user_ids = [44]\n").unwrap();
        assert!(crate::config::apply(&path, &settings).is_err());
        assert_eq!(
            load(Some(&path)).unwrap().trusted_user_ids,
            config.trusted_user_ids
        );
        for invalid in [
            "[0]",
            "[-1]",
            "[42, 42]",
            "['42']",
            "[42.0]",
            "[18446744073709551616]",
        ] {
            std::fs::write(&path, format!("trusted_user_ids = {invalid}\n")).unwrap();
            assert!(load(Some(&path)).is_err(), "{invalid}");
        }
        std::fs::write(&path, "").unwrap();
        assert!(load(Some(&path)).unwrap().trusted_user_ids.is_empty());
    }

    #[test]
    fn humanlayer_origins_are_https_origins_and_the_sign_in_sits_beside_the_config() {
        use crate::config::{HUMANLAYER_SESSION_FILE, HumanLayerConfig, Profile};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        let section = |api: &str, client: &str| {
            format!(
                "profile = 'assistant'\n[humanlayer]\napi_origin = '{api}'\nsync_origin = 'https://humanlayer-sync.example.invalid'\napp_origin = 'https://humanlayer.example.invalid'\nworkos_client_id = '{client}'\n"
            )
        };
        for api in [
            "https://humanlayer-api.example.invalid",
            "https://humanlayer-api.example.invalid:8443",
            "http://127.0.0.1:8700",
            "http://localhost:8700",
        ] {
            std::fs::write(&path, section(api, "client_01EXAMPLE")).unwrap();
            let config = load(Some(&path)).unwrap();
            assert_eq!(config.profile, Profile::Assistant);
            assert_eq!(
                config
                    .humanlayer
                    .as_ref()
                    .map(|section| section.api_origin.as_str()),
                Some(api)
            );
            let handoff = config.humanlayer_handoff().unwrap();
            assert_eq!(
                handoff.session_file,
                std::fs::canonicalize(directory.path())
                    .unwrap()
                    .join(HUMANLAYER_SESSION_FILE)
            );
        }
        for (api, client) in [
            ("http://humanlayer-api.example.invalid", "client_01EXAMPLE"),
            (
                "https://humanlayer-api.example.invalid/rpc",
                "client_01EXAMPLE",
            ),
            (
                "https://humanlayer-api.example.invalid?x=1",
                "client_01EXAMPLE",
            ),
            (
                "https://user:secret@humanlayer-api.example.invalid",
                "client_01EXAMPLE",
            ),
            ("humanlayer-api.example.invalid", "client_01EXAMPLE"),
            ("https://humanlayer-api.example.invalid", ""),
            ("https://humanlayer-api.example.invalid", "client 01"),
        ] {
            std::fs::write(&path, section(api, client)).unwrap();
            assert!(load(Some(&path)).is_err(), "{api} {client}");
        }
        std::fs::write(
            &path,
            section("https://humanlayer-api.example.invalid", "client_01EXAMPLE")
                + "token = 'invented'\n",
        )
        .unwrap();
        assert!(
            load(Some(&path)).is_err(),
            "[humanlayer] refuses unknown keys"
        );
        std::fs::write(&path, "profile = 'coding'\n").unwrap();
        assert!(load(Some(&path)).is_err());
        std::fs::write(&path, "").unwrap();
        let default = load(Some(&path)).unwrap();
        assert_eq!(default.profile, Profile::Full);
        assert!(default.humanlayer.is_none() && default.humanlayer_handoff().is_none());
        let serialized = toml::to_string(&default).unwrap();
        assert!(
            !serialized.contains("profile") && !serialized.contains("humanlayer"),
            "{serialized}"
        );
        let unsaved = super::ClientConfig {
            humanlayer: Some(HumanLayerConfig {
                api_origin: "https://humanlayer-api.example.invalid".into(),
                sync_origin: "https://humanlayer-sync.example.invalid".into(),
                app_origin: "https://humanlayer.example.invalid".into(),
                workos_client_id: "client_01EXAMPLE".into(),
            }),
            ..super::ClientConfig::default()
        };
        assert!(
            unsaved.humanlayer_handoff().is_none(),
            "A config read from no file has nowhere to keep a sign-in"
        );
    }

    #[test]
    fn scrawl_feedback_is_an_opt_in_setting_that_managed_preferences_cannot_set() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, "").unwrap();
        assert!(!load(Some(&path)).unwrap().scrawl_feedback);
        std::fs::write(&path, "scrawl_feedback = true\n").unwrap();
        assert!(load(Some(&path)).unwrap().scrawl_feedback);
        let settings = directory.path().join("managed.toml");
        std::fs::write(&settings, "scrawl_feedback = false\n").unwrap();
        assert!(crate::config::apply(&path, &settings).is_err());
        assert!(load(Some(&path)).unwrap().scrawl_feedback);
    }

    #[test]
    fn observer_release_is_an_optional_grace_of_at_most_a_day() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, "").unwrap();
        assert_eq!(
            load(Some(&path)).unwrap().observer_release_after_seconds,
            None
        );
        std::fs::write(&path, "observer_release_after_seconds = 30\n").unwrap();
        assert_eq!(
            load(Some(&path)).unwrap().observer_release_after_seconds,
            Some(30)
        );
        for invalid in ["0", "86401", "-1", "1.5", "'900'"] {
            std::fs::write(
                &path,
                format!("observer_release_after_seconds = {invalid}\n"),
            )
            .unwrap();
            assert!(load(Some(&path)).is_err(), "{invalid}");
        }
    }

    #[test]
    fn explicit_malformed_or_unknown_toml_is_rejected_without_a_format_fallback() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        for invalid in [
            "{\"model\": {\"model_id\": \"old-json\"}}",
            "[model\n",
            "[model]\nprovider='misspelled'",
            "[model]\nmodel_id=' '",
            "[[sources]]\nprovider='github'\nenabeld=false",
            "unknown_setting=true",
        ] {
            std::fs::write(&path, invalid).unwrap();
            let error = load(Some(&path)).err().unwrap();
            assert!(
                error
                    .to_string()
                    .contains("Invalid agent TOML configuration")
            );
        }
        assert!(load(Some(&directory.path().join("missing.toml"))).is_err());
    }

    #[test]
    fn task_budget_validates_bounds_and_applies_via_managed_settings() {
        let directory = tempfile::tempdir().unwrap();
        let config_path = directory.path().join("config.toml");
        let managed_path = directory.path().join("managed.toml");
        std::fs::write(&config_path, "").unwrap();
        std::fs::write(
            &managed_path,
            "[task_budget]\nmax_turns_per_run = 30\nmax_autonomous_dispatches = 3\nmax_model_calls = 80\nmax_cost_usd = 15.0\n",
        )
        .unwrap();

        let applied = super::apply(&config_path, &managed_path).unwrap();
        assert!(applied.changed);
        let loaded = load(Some(&config_path)).unwrap();
        assert_eq!(
            loaded.task_budget,
            Some(super::TaskBudget {
                max_turns_per_run: Some(30),
                max_autonomous_dispatches: Some(3),
                max_model_calls: Some(80),
                max_cost_usd: Some(15.0),
            })
        );

        for invalid in [
            "[task_budget]\nmax_turns_per_run = 0\n",
            "[task_budget]\nmax_turns_per_run = 501\n",
            "[task_budget]\nmax_autonomous_dispatches = 0\n",
            "[task_budget]\nmax_autonomous_dispatches = 101\n",
            "[task_budget]\nmax_model_calls = 0\n",
            "[task_budget]\nmax_model_calls = 5001\n",
            "[task_budget]\nmax_cost_usd = 0.0\n",
            "[task_budget]\nmax_cost_usd = -1.0\n",
            "[task_budget]\nmax_cost_usd = nan\n",
            "[task_budget]\nmax_cost_usd = inf\n",
            "[task_budget]\nmax_cost_usd = -inf\n",
            "[task_budget]\nmax_cost_usd = 10001.0\n",
            "[task_budget]\nunknown_cap = 1\n",
        ] {
            std::fs::write(&config_path, invalid).unwrap();
            assert!(load(Some(&config_path)).is_err(), "{invalid}");
        }
    }

    #[test]
    fn context_repository_paths_expand_the_current_host_home_and_reject_relative_paths() {
        use std::path::Path;
        assert_eq!(
            context_repository_path(Path::new("~/context"), Some(Path::new("/example/user")))
                .unwrap(),
            Path::new("/example/user/context")
        );
        assert_eq!(
            context_repository_path(Path::new("/workspace/context"), None).unwrap(),
            Path::new("/workspace/context")
        );
        assert!(context_repository_path(Path::new("~/context"), None).is_err());
        assert!(
            context_repository_path(
                Path::new("relative/context"),
                Some(Path::new("/example/user"))
            )
            .is_err()
        );
    }
}
