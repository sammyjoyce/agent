//! Read-only provider adapters. Checkpoints are candidates: the caller commits
//! them only after admitting every returned event into its durable inbox.

pub mod calendar;
pub(crate) mod feed;
pub mod github;
pub mod google;
pub mod home_assistant;
pub(crate) mod http;
pub mod messages;
pub mod messages_read;
pub mod slack;
pub mod up;

use std::{
    fmt::Debug,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{host, protocol::SourceRef};

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
pub struct SourceKey {
    pub provider: String,
    pub account: String,
}

/// Stands in for a provider's accounts while discovery cannot list them.
pub const DISCOVERY_ACCOUNT: &str = "discovery";

/// Opaque to the caller and meaningful only to the matching provider/account.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
pub struct SourceCheckpoint {
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
pub struct SourceEvent {
    pub id: String,
    pub version: String,
    /// An earlier producer identity that may deduplicate identical normalized
    /// content. The consumer must retain the earlier original and its decision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "string")]
    pub legacy_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub github: Option<github::GitHubSubject>,
    pub source: SourceRef,
    pub title: String,
    pub text: String,
    /// Provider message time in Unix milliseconds. Missing times retain admission order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub occurred_at: Option<u64>,
}

/// Coverage concerns the adapter's documented polling window, not an archive of
/// everything visible to the account. Excerpts retain a source for deeper reads.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SourceCoverage {
    Complete,
    More,
    Partial { message: String },
    Unavailable { message: String },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SourceScanPhase {
    Discovering,
    Reading,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SourceScanUnit {
    Calendars,
    Chats,
    Messages,
}

/// Safe progress for the frozen provider window, without calendar/chat IDs or
/// opaque cursors. Window bounds are Unix seconds; unknown counts stay unknown.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS, PartialEq, Eq)]
pub struct SourceScanProgress {
    #[ts(type = "number")]
    pub window_start: u64,
    #[ts(type = "number")]
    pub window_end: u64,
    pub phase: SourceScanPhase,
    pub unit: SourceScanUnit,
    #[ts(type = "number | null")]
    pub completed: Option<u64>,
    #[ts(type = "number | null")]
    pub total: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
pub struct SourceBatch {
    pub source: SourceKey,
    pub events: Vec<SourceEvent>,
    pub checkpoint: Option<SourceCheckpoint>,
    pub coverage: SourceCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub progress: Option<SourceScanProgress>,
}

impl SourceBatch {
    fn unavailable(source: SourceKey, message: impl Into<String>) -> Self {
        Self {
            source,
            events: Vec::new(),
            checkpoint: None,
            progress: None,
            coverage: SourceCoverage::Unavailable {
                message: message.into(),
            },
        }
    }

    fn with_helper_failure(mut self, failure: Option<HelperFailure>) -> Self {
        if let Some(failure) = failure {
            self.checkpoint = None;
            let message = failure.to_string();
            self.coverage = if self.events.is_empty() {
                SourceCoverage::Unavailable { message }
            } else {
                SourceCoverage::Partial { message }
            };
        }
        self
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum FailureCode {
    Storage,
    Configuration,
    Authentication,
    WrongAccount,
    AuthenticationTimeout,
    BrowserConsentRequired,
    RecoveryExhausted,
    InvalidArguments,
    PolicyDenied,
    Unsupported,
    ProviderFailed,
    Timeout,
    OutcomeUnknown,
    Internal,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum FailurePhase {
    Validation,
    Authentication,
    Execution,
    Persistence,
    Verification,
    #[serde(other)]
    Unknown,
}

/// Read only closed metadata. Helper messages may contain SQL, paths, secrets
/// or provider bodies and must never become source-status text.
#[derive(Clone, Copy, Debug, Deserialize)]
struct HelperFailure {
    code: FailureCode,
    phase: FailurePhase,
}

impl std::fmt::Display for HelperFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (kind, action) = match self.code {
            FailureCode::Storage => ("storage", "inspect its local database before retrying"),
            FailureCode::Configuration => {
                ("configuration", "check the scoped helper configuration")
            }
            FailureCode::Authentication
            | FailureCode::AuthenticationTimeout
            | FailureCode::BrowserConsentRequired
            | FailureCode::RecoveryExhausted => {
                ("authentication", "check authentication for this account")
            }
            FailureCode::WrongAccount => (
                "account mismatch",
                "check the configured account before retrying",
            ),
            FailureCode::InvalidArguments => ("arguments", "check the source command arguments"),
            FailureCode::PolicyDenied => {
                ("authorization", "check the helper's configured read access")
            }
            FailureCode::Unsupported => (
                "unsupported operation",
                "check the installed helper version",
            ),
            FailureCode::ProviderFailed => ("provider", "inspect the provider before retrying"),
            FailureCode::Timeout => ("timeout", "check provider availability before retrying"),
            FailureCode::OutcomeUnknown => (
                "unconfirmed outcome",
                "verify the prior operation before retrying",
            ),
            FailureCode::Internal | FailureCode::Unknown => (
                "internal",
                "inspect the helper's diagnostics before retrying",
            ),
        };
        let phase = match self.phase {
            FailurePhase::Validation => "validation",
            FailurePhase::Authentication => "authentication",
            FailurePhase::Execution => "execution",
            FailurePhase::Persistence => "persistence",
            FailurePhase::Verification => "verification",
            FailurePhase::Unknown => "an unknown phase",
        };
        write!(
            formatter,
            "Source helper {kind} failure during {phase}; {action}. Checkpoint retained."
        )
    }
}

impl std::error::Error for HelperFailure {}

fn discovery_failure(error: &anyhow::Error, fallback: &str) -> String {
    error
        .downcast_ref::<HelperFailure>()
        .map_or_else(|| fallback.into(), ToString::to_string)
}

#[async_trait::async_trait]
pub trait Source: Debug + Send + Sync {
    fn key(&self) -> SourceKey;
    async fn poll(&self, checkpoint: Option<&SourceCheckpoint>) -> Result<SourceBatch>;

    async fn poll_with_reviews(
        &self,
        checkpoint: Option<&SourceCheckpoint>,
        _policy: github::PrReviewPolicy,
    ) -> Result<(SourceBatch, github::ReviewRead)> {
        Ok((self.poll(checkpoint).await?, github::ReviewRead::default()))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "provider", rename_all = "snake_case", deny_unknown_fields)]
pub enum SourceConfig {
    /// Omitted namespaces discovers every configured Google account.
    Google {
        #[serde(default = "source_enabled")]
        enabled: bool,
        namespaces: Option<Vec<String>>,
    },
    #[serde(rename = "github")]
    GitHub {
        #[serde(default = "source_enabled")]
        enabled: bool,
        namespaces: Option<Vec<String>>,
        /// Exact repository owner partition; omitted preserves unfiltered intake.
        owner_filter: Option<github::GitHubOwnerFilter>,
    },
    GoogleCalendar {
        #[serde(default = "source_enabled")]
        enabled: bool,
        namespaces: Option<Vec<String>>,
    },
    Messages {
        #[serde(default = "source_enabled")]
        enabled: bool,
        namespaces: Option<Vec<String>>,
    },
    /// An authenticated Slack API CLI prefix, optionally through a read-only wrapper.
    Slack {
        #[serde(default = "source_enabled")]
        enabled: bool,
        command: Vec<String>,
        account: String,
    },
    /// Home Assistant REST `/api/states` intake using an explicit allowlist and credential helper.
    HomeAssistant {
        #[serde(default = "source_enabled")]
        enabled: bool,
        account: String,
        url: String,
        credential_command: Vec<String>,
        entities: Vec<String>,
    },
    /// Up bank transactions from the Up API, with a personal access token
    /// from `credential_command`. Read-only: the source sends GET requests only.
    Up {
        #[serde(default = "source_enabled")]
        enabled: bool,
        /// A label the owner chooses. Clients show it, so it must not be an account number.
        account: String,
        credential_command: Vec<String>,
        /// API base address. Omitted means `https://api.up.com.au/api/v1`.
        /// Must be https, or http on a loopback host.
        url: Option<String>,
    },
}

fn source_enabled() -> bool {
    true
}

impl SourceConfig {
    /// The `provider` value of every variant. It comes from the JSON schema,
    /// so a new variant is listed without an edit here.
    pub fn providers() -> Result<Vec<String>> {
        let schema = serde_json::to_value(schemars::schema_for!(Self))?;
        schema["oneOf"]
            .as_array()
            .context("The source schema lists no variants")?
            .iter()
            .map(|variant| {
                variant
                    .pointer("/properties/provider/const")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .context("A source variant has no provider value")
            })
            .collect()
    }

    pub fn enabled(&self) -> bool {
        match self {
            Self::Google { enabled, .. }
            | Self::GitHub { enabled, .. }
            | Self::GoogleCalendar { enabled, .. }
            | Self::Messages { enabled, .. }
            | Self::Slack { enabled, .. }
            | Self::HomeAssistant { enabled, .. }
            | Self::Up { enabled, .. } => *enabled,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if let Self::GitHub {
            owner_filter: Some(filter),
            ..
        } = self
        {
            filter.validate()?;
        }
        if !self.enabled() {
            return Ok(());
        }
        match self {
            Self::Google { .. }
            | Self::GitHub { .. }
            | Self::GoogleCalendar { .. }
            | Self::Messages { .. } => Ok(()),
            Self::Slack {
                command, account, ..
            } => {
                slack::SlackSource::new(command.clone(), account.clone())?;
                Ok(())
            }
            Self::HomeAssistant {
                account,
                url,
                credential_command,
                entities,
                ..
            } => {
                home_assistant::HomeAssistantSource::new(
                    account.clone(),
                    url.clone(),
                    credential_command.clone(),
                    entities.clone(),
                )?;
                Ok(())
            }
            Self::Up {
                account,
                credential_command,
                url,
                ..
            } => {
                up::UpSource::new(account.clone(), url.clone(), credential_command.clone())?;
                Ok(())
            }
        }
    }
}

pub struct SourceCatalog {
    pub sources: Vec<Box<dyn Source>>,
    pub failures: Vec<SourceBatch>,
}

pub async fn configured(config: &[SourceConfig]) -> SourceCatalog {
    let mut sources: Vec<Box<dyn Source>> = Vec::new();
    let mut failures = Vec::new();
    for entry in config {
        if !entry.enabled() {
            continue;
        }
        match entry {
            SourceConfig::Google { namespaces, .. } => {
                match google::GoogleSource::discover(namespaces.as_deref()).await {
                    Ok(discovered) => {
                        for source in discovered {
                            sources.push(Box::new(source));
                        }
                    }
                    Err(error) => {
                        let accounts = namespaces
                            .clone()
                            .unwrap_or_else(|| vec![DISCOVERY_ACCOUNT.into()]);
                        for account in accounts {
                            failures.push(SourceBatch::unavailable(
                                SourceKey {
                                    provider: "google".into(),
                                    account,
                                },
                                discovery_failure(
                                    &error,
                                    "Google account discovery failed; coverage is unknown",
                                ),
                            ));
                        }
                    }
                }
            }
            SourceConfig::Slack {
                command, account, ..
            } => match slack::SlackSource::new(command.clone(), account.clone()) {
                Ok(source) => sources.push(Box::new(source)),
                Err(_) => failures.push(SourceBatch::unavailable(
                    SourceKey {
                        provider: "slack".into(),
                        account: account.clone(),
                    },
                    "Slack source configuration is invalid; coverage is unknown",
                )),
            },
            SourceConfig::GitHub {
                namespaces,
                owner_filter,
                ..
            } => {
                match github::GitHubSource::discover_filtered(
                    namespaces.as_deref(),
                    owner_filter.clone(),
                )
                .await
                {
                    Ok(discovered) => sources.extend(
                        discovered
                            .into_iter()
                            .map(|source| Box::new(source) as Box<dyn Source>),
                    ),
                    Err(error) => {
                        for account in namespaces
                            .clone()
                            .unwrap_or_else(|| vec![DISCOVERY_ACCOUNT.into()])
                        {
                            failures.push(SourceBatch::unavailable(
                                SourceKey {
                                    provider: "github".into(),
                                    account,
                                },
                                discovery_failure(
                                    &error,
                                    "GitHub account discovery failed; coverage is unknown",
                                ),
                            ));
                        }
                    }
                }
            }
            SourceConfig::Messages { namespaces, .. } => {
                match messages::MessagesSource::discover(namespaces.as_deref()).await {
                    Ok(discovered) => sources.extend(
                        discovered
                            .into_iter()
                            .map(|source| Box::new(source) as Box<dyn Source>),
                    ),
                    Err(error) => {
                        let mut message = discovery_failure(
                            &error,
                            "Messages account discovery failed; coverage is unknown",
                        );
                        if let Some(warning) = messages::full_disk_access_diagnostic().await {
                            message.push(' ');
                            message.push_str(&warning);
                        }
                        for account in namespaces
                            .clone()
                            .unwrap_or_else(|| vec![DISCOVERY_ACCOUNT.into()])
                        {
                            failures.push(SourceBatch::unavailable(
                                SourceKey {
                                    provider: "messages".into(),
                                    account,
                                },
                                message.clone(),
                            ));
                        }
                    }
                }
            }
            SourceConfig::GoogleCalendar { namespaces, .. } => {
                match calendar::CalendarSource::discover(namespaces.as_deref()).await {
                    Ok(discovered) => {
                        for source in discovered {
                            sources.push(Box::new(source));
                        }
                    }
                    Err(error) => {
                        for account in namespaces
                            .clone()
                            .unwrap_or_else(|| vec![DISCOVERY_ACCOUNT.into()])
                        {
                            failures.push(SourceBatch::unavailable(
                                SourceKey {
                                    provider: "google_calendar".into(),
                                    account,
                                },
                                discovery_failure(
                                    &error,
                                    "Calendar account discovery failed; coverage is unknown",
                                ),
                            ));
                        }
                    }
                }
            }
            SourceConfig::HomeAssistant {
                account,
                url,
                credential_command,
                entities,
                ..
            } => match home_assistant::HomeAssistantSource::new(
                account.clone(),
                url.clone(),
                credential_command.clone(),
                entities.clone(),
            ) {
                Ok(source) => sources.push(Box::new(source)),
                Err(_) => failures.push(SourceBatch::unavailable(
                    SourceKey {
                        provider: "home_assistant".into(),
                        account: account.clone(),
                    },
                    "Home Assistant source configuration is invalid; coverage is unknown",
                )),
            },
            SourceConfig::Up {
                account,
                credential_command,
                url,
                ..
            } => {
                match up::UpSource::new(account.clone(), url.clone(), credential_command.clone()) {
                    Ok(source) => sources.push(Box::new(source)),
                    Err(_) => failures.push(SourceBatch::unavailable(
                        SourceKey {
                            provider: "up".into(),
                            account: account.clone(),
                        },
                        "Up source configuration is invalid; coverage is unknown",
                    )),
                }
            }
        }
    }
    SourceCatalog { sources, failures }
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ReadOutput {
    pub(crate) exit_code: i32,
    pub(crate) stdout: String,
    pub(crate) truncated: bool,
}

impl ReadOutput {
    fn helper_failure(&self) -> Option<HelperFailure> {
        #[derive(Deserialize)]
        #[serde(rename_all = "snake_case")]
        enum Status {
            Error,
            Partial,
            #[serde(other)]
            Other,
        }
        #[derive(Deserialize)]
        struct Envelope {
            status: Status,
            failure: Option<HelperFailure>,
        }
        let envelope: Envelope = serde_json::from_str(&self.stdout).ok()?;
        match envelope.status {
            Status::Error | Status::Partial => envelope.failure,
            Status::Other => None,
        }
    }

    fn check_discovery(&self) -> Result<()> {
        if let Some(failure) = self.helper_failure() {
            return Err(failure.into());
        }
        ensure!(
            self.exit_code == 0 && !self.truncated,
            "Source namespace discovery is unavailable"
        );
        Ok(())
    }

    fn normalize(self, normalize: impl FnOnce(Self) -> SourceBatch) -> SourceBatch {
        let failure = self.helper_failure();
        normalize(self).with_helper_failure(failure)
    }

    fn normalize_result(
        self,
        source: SourceKey,
        normalize: impl FnOnce(Self) -> Result<SourceBatch>,
    ) -> Result<SourceBatch> {
        let failure = self.helper_failure();
        match (normalize(self), failure) {
            (Ok(batch), failure) => Ok(batch.with_helper_failure(failure)),
            (Err(_), Some(failure)) => Ok(SourceBatch::unavailable(source, failure.to_string())),
            (Err(error), None) => Err(error),
        }
    }
}

pub(crate) async fn read_command(argv: &[String]) -> Result<ReadOutput> {
    read_command_inner(argv, None).await
}

pub(crate) async fn read_command_with_stdin(argv: &[String], stdin: &[u8]) -> Result<ReadOutput> {
    read_command_inner(argv, Some(stdin)).await
}

async fn read_command_inner(argv: &[String], stdin: Option<&[u8]>) -> Result<ReadOutput> {
    let (program, args) = argv
        .split_first()
        .context("Source helper command is empty")?;
    ensure!(!program.is_empty(), "Source helper program is empty");
    let mut request = host::ProcessRequest::new(
        program,
        args,
        Path::new("/"),
        Duration::from_secs(host::DEFAULT_TIMEOUT_SECONDS.into()),
        crate::runtime::MAX_FRAME_BYTES / 2,
    )?;
    if let Some(bytes) = stdin {
        request = request.with_stdin(bytes);
    }
    let output = host::run_process(request).await?;
    Ok(ReadOutput {
        exit_code: output.exit_code,
        stdout: output.stdout,
        truncated: output.truncated,
    })
}

pub(crate) fn parse_timestamp_ms(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return u64::try_from(parsed.timestamp_millis()).ok();
    }
    if let Ok(epoch) = trimmed.parse::<u64>() {
        return Some(if epoch < 10_000_000_000 {
            epoch.saturating_mul(1000)
        } else {
            epoch
        });
    }
    None
}

fn now_seconds() -> Result<u64> {
    Ok(unix_time()?.as_secs())
}

fn unix_time() -> Result<Duration> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("System clock precedes the Unix epoch")
}

#[cfg(test)]
mod tests {
    use crate::sources::{ReadOutput, SourceConfig, configured};

    pub(super) const STORAGE_FAILURE: &str = r#"{"status":"error","failure":{"code":"storage","phase":"persistence","message":"private-token /private/database SELECT private_body"}}"#;

    #[test]
    fn helper_failures_use_closed_metadata_and_unknown_codes_cannot_leak_provider_messages() {
        for (code, phase, expected) in [
            (
                "authentication",
                "authentication",
                "Source helper authentication failure during authentication; check authentication for this account. Checkpoint retained.",
            ),
            (
                "private-token-code",
                "private-token-phase",
                "Source helper internal failure during an unknown phase; inspect the helper's diagnostics before retrying. Checkpoint retained.",
            ),
        ] {
            let output = ReadOutput {
                exit_code: 1,
                truncated: false,
                stdout: format!(
                    r#"{{"status":"error","failure":{{"code":"{code}","phase":"{phase}","message":"private-token-message","details":{{"sql":"private SQL"}}}}}}"#
                ),
            };
            let error = output.check_discovery().unwrap_err();
            assert_eq!(
                crate::sources::discovery_failure(&error, "fallback"),
                expected
            );
            assert!(expected.len() < 200);
        }
        let complete = ReadOutput {
            exit_code: 0,
            stdout: r#"{"status":"executed","namespaces":[]}"#.into(),
            truncated: false,
        };
        assert!(complete.check_discovery().is_ok());
    }

    #[tokio::test]
    #[allow(clippy::disallowed_methods)]
    async fn source_commands_capture_native_pages_beyond_the_model_output_budget_and_report_their_own_limit()
     {
        use crate::{
            host,
            protocol::{HostCommand, HostResult},
            rex::RexClient,
            runtime::MAX_FRAME_BYTES,
            sources::read_command,
        };
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("native-output");
        std::fs::write(&path, vec![b'x'; 512 * 1024]).unwrap();
        let command = vec![
            "node".into(),
            "--eval".into(),
            "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))".into(),
            path.to_str().unwrap().into(),
        ];
        let source = read_command(&command).await.unwrap();
        assert_eq!(source.exit_code, 0);
        assert!(!source.truncated);
        assert_eq!(source.stdout.len(), 512 * 1024);
        let interactive =
            host::Executor::new(directory.path(), RexClient::for_process(None).unwrap())
                .execute(HostCommand::Exec {
                    sender_conversation_id: None,
                    program: command[0].clone(),
                    args: command[1..].to_vec(),
                    cwd: "/".into(),
                    timeout_seconds: 900,
                })
                .await;
        assert!(
            matches!(interactive,HostResult::Process {exit_code:0,stdout,truncated:true,..} if stdout.len()==256*1024)
        );
        std::fs::write(&path, vec![b'x'; MAX_FRAME_BYTES / 2 + 1]).unwrap();
        let source = read_command(&command).await.unwrap();
        assert!(source.truncated);
        assert_eq!(source.stdout.len(), MAX_FRAME_BYTES / 2);
    }

    #[test]
    fn every_configurable_provider_has_a_display_name() {
        let providers = SourceConfig::providers().unwrap();
        assert!(providers.contains(&"up".to_owned()));
        for provider in providers {
            assert_ne!(
                crate::tui::source_display_name(&provider),
                "Other source",
                "{provider} needs a name in tui::source_display_name"
            );
        }
    }

    #[tokio::test]
    async fn disabled_sources_skip_discovery_and_account_setup() {
        let sources = vec![
            SourceConfig::Google {
                enabled: false,
                namespaces: Some(vec!["not-configured".into()]),
            },
            SourceConfig::GoogleCalendar {
                enabled: false,
                namespaces: Some(vec!["not-configured".into()]),
            },
            SourceConfig::GitHub {
                owner_filter: None,
                enabled: false,
                namespaces: Some(vec!["not-configured".into()]),
            },
            SourceConfig::Messages {
                enabled: false,
                namespaces: Some(vec!["not-configured".into()]),
            },
            SourceConfig::Slack {
                enabled: false,
                command: Vec::new(),
                account: String::new(),
            },
            SourceConfig::HomeAssistant {
                enabled: false,
                account: String::new(),
                url: String::new(),
                credential_command: Vec::new(),
                entities: Vec::new(),
            },
            SourceConfig::Up {
                enabled: false,
                account: String::new(),
                credential_command: Vec::new(),
                url: Some("http://bank.example.test".into()),
            },
        ];
        let catalog = configured(&sources).await;
        assert!(catalog.sources.is_empty());
        assert!(catalog.failures.is_empty());
        let invalid_enabled = configured(&[SourceConfig::Slack {
            enabled: true,
            command: Vec::new(),
            account: String::new(),
        }])
        .await;
        assert_eq!(invalid_enabled.failures.len(), 1);
    }
}
