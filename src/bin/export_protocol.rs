#[path = "export_protocol/swift.rs"]
mod swift;
#[path = "../../tests/fixtures/tool_merge.rs"]
mod tool_merge;
use std::{
    fs,
    path::{Path, PathBuf},
};

use agent_cli::protocol;
use agent_cli::protocol::{
    AllocationDecision, DelegationDecision, HistoryImportBatch, HistoryImportReceipt, RuntimeEvent,
    RuntimeRequest, TaskOutcome,
};
use agent_cli::store_reader::{
    BACKUP_FORMAT, FIRST_STAMPED_READER, LEGACY_APPLICATION_VERSION, LEGACY_BACKUP_FORMAT,
    LEGACY_READER, MINIMUM_READER_PREFIX, READER_VERSION,
};
use anyhow::{Context, Result, ensure};
use schemars::schema_for;
use ts_rs::{Config, TS};

fn main() -> Result<()> {
    let output = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime/src/generated");
    fs::create_dir_all(&output)?;
    let config = Config::from_env()
        .with_out_dir(&output)
        .with_import_extension(Some("js"));
    RuntimeRequest::export_all(&config)?;
    RuntimeEvent::export_all(&config)?;
    agent_cli::native::NativeCommand::export_all(&config)?;
    agent_cli::native::NativeEvent::export_all(&config)?;
    agent_cli::notifications::ApnsConfig::export_all(&config)?;
    agent_cli::notifications::NotificationTarget::export_all(&config)?;
    fs::write(
        output.join("apns.schema.json"),
        serde_json::to_string_pretty(&schema_for!(agent_cli::notifications::ApnsConfig))?,
    )?;
    agent_cli::background::BackgroundTaskInput::export_all(&config)?;
    agent_cli::background::BackgroundCheckpoint::export_all(&config)?;
    TaskOutcome::export_all(&config)?;
    protocol::GoalVerification::export_all(&config)?;
    protocol::coding_storage::CodingStorage::export_all(&config)?;
    fs::write(
        output.join("coding-storage.schema.json"),
        serde_json::to_string_pretty(&schema_for!(protocol::coding_storage::CodingStorage))?,
    )?;
    protocol::coding_trust::CodingTrustInputs::export_all(&config)?;
    fs::write(
        output.join("coding-trust.schema.json"),
        serde_json::to_string_pretty(&schema_for!(protocol::coding_trust::CodingTrustInputs))?,
    )?;
    DelegationDecision::export_all(&config)?;
    AllocationDecision::export_all(&config)?;
    HistoryImportBatch::export_all(&config)?;
    HistoryImportReceipt::export_all(&config)?;
    agent_cli::history::chatgpt::ChatGptEnvelope::export_all(&config)?;
    agent_cli::browser::BrowserRequest::export_all(&config)?;
    agent_cli::browser::BrowserReply::export_all(&config)?;
    agent_cli::browser::BrowserHelperInput::export_all(&config)?;
    agent_cli::browser::BrowserNativeControlRequest::export_all(&config)?;
    agent_cli::browser::BrowserConfig::export_all(&config)?;
    agent_cli::browser::BrowserBinding::export_all(&config)?;
    agent_cli::backup::DatabaseRequest::export_all(&config)?;
    agent_cli::backup::DatabaseReport::export_all(&config)?;
    agent_cli::failover::AuthorityCommand::export_all(&config)?;
    agent_cli::failover::AuthorityReply::export_all(&config)?;
    agent_cli::failover::LogPage::export_all(&config)?;
    agent_cli::failover::FailoverSession::export_all(&config)?;
    agent_cli::failover::FailoverRequest::export_all(&config)?;
    agent_cli::failover::FailoverReport::export_all(&config)?;
    agent_cli::failover::OperatorRequest::export_all(&config)?;
    agent_cli::failover::OperatorReport::export_all(&config)?;
    agent_cli::failover::InspectionReport::export_all(&config)?;
    agent_cli::failover::CheckpointManifest::export_all(&config)?;
    fs::write(
        output.join("browser.schema.json"),
        serde_json::to_string_pretty(&schema_for!(agent_cli::browser::BrowserHelperInput))?,
    )?;
    fs::write(
        output.join("request.schema.json"),
        serde_json::to_string_pretty(&schema_for!(RuntimeRequest))?,
    )?;
    fs::write(
        output.join("event.schema.json"),
        serde_json::to_string_pretty(&schema_for!(RuntimeEvent))?,
    )?;
    let commands = swift::native_schema::<agent_cli::native::NativeCommand>(
        "/$defs/NativeRequest/oneOf",
        "coding",
    )?;
    let events = swift::native_schema::<agent_cli::native::NativeEvent>("/oneOf", "coding_result")?;
    let native =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ios/Sources/AgentCore/Generated.swift");
    fs::create_dir_all(
        native
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Missing native directory"))?,
    )?;
    fs::write(
        native,
        swift::generate(&[
            commands.clone(),
            events.clone(),
            serde_json::to_value(schema_for!(agent_cli::notifications::NotificationTarget))?,
            serde_json::to_value(schema_for!(agent_cli::protocol::TaskRecord))?,
        ])? + &format!(
            "public enum AttachmentLimits {{\n    public static let maximumBytes = {}\n    public static let chunkBytes = {}\n    public static let maximumCount = {}\n    public static let maximumNameBytes = {}\n}}\n",
            agent_cli::attachments::MAX_ATTACHMENT_BYTES,
            agent_cli::attachments::ATTACHMENT_CHUNK_BYTES,
            agent_cli::attachments::MAX_ATTACHMENTS,
            agent_cli::attachments::MAX_ATTACHMENT_NAME_BYTES
        ),
    )?;
    fs::write(
        output.join("default-model.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nimport type {{ ModelSelection }} from \"./ModelSelection.js\";\n\nexport const DEFAULT_MODEL: ModelSelection = {};\n",
            serde_json::to_string(&agent_cli::models::ModelSelection::default())?
        ),
    )?;
    fs::write(
        output.join("attachment-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const MAX_ATTACHMENT_BYTES = {};\nexport const ATTACHMENT_CHUNK_BYTES = {};\nexport const MAX_ATTACHMENTS = {};\nexport const MAX_ATTACHMENT_NAME_BYTES = {};\nexport const ATTACHMENT_STAGING_MILLIS = {};\n",
            agent_cli::attachments::MAX_ATTACHMENT_BYTES,
            agent_cli::attachments::ATTACHMENT_CHUNK_BYTES,
            agent_cli::attachments::MAX_ATTACHMENTS,
            agent_cli::attachments::MAX_ATTACHMENT_NAME_BYTES,
            agent_cli::attachments::ATTACHMENT_STAGING_MILLIS
        ),
    )?;
    fs::write(
        output.join("dreams-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const DREAMS_JOB_ID = {:?};\nexport const DREAMS_MAX_WINDOW_MS = {};\nexport const DREAMS_MAX_SUMMARIES = {};\nexport const DREAMS_MAX_SUMMARY_BYTES = {};\nexport const DREAMS_HOST_TIMEOUT_MS = {};\nexport const DREAMS_MAX_EDITS = {};\nexport const DREAMS_MAX_EDIT_BYTES = {};\nexport const DREAMS_MAX_PATH_BYTES = {};\nexport const DREAMS_MAX_RATIONALE_CHARS = {};\nexport const DREAMS_MAX_NOTE_CHARS = {};\nexport const DREAMS_MAX_EVIDENCE_CITATIONS = {};\nexport const DREAMS_MAX_EVIDENCE_ID_CHARS = {};\nexport const DREAMS_MAX_REVIEW_PAGE = {};\nexport const DREAMS_ABSTAIN_REASONS = {{ {} }} as const;\n",
            agent_cli::dreams::DREAMS_JOB_ID,
            u64::from(agent_cli::dreams::MAX_WINDOW_HOURS) * 60 * 60 * 1000,
            agent_cli::dreams::MAX_SUMMARIES,
            agent_cli::dreams::MAX_SUMMARY_BYTES,
            agent_cli::dreams::HOST_TIMEOUT_MS,
            agent_cli::dreams::MAX_EDITS,
            agent_cli::dreams::MAX_EDIT_BYTES,
            agent_cli::dreams::MAX_PATH_BYTES,
            agent_cli::dreams::MAX_RATIONALE_CHARS,
            agent_cli::dreams::MAX_NOTE_CHARS,
            agent_cli::dreams::MAX_EVIDENCE_CITATIONS,
            agent_cli::dreams::MAX_EVIDENCE_ID_CHARS,
            agent_cli::dreams::MAX_REVIEW_PAGE,
            agent_cli::dreams::DreamsAbstainReason::ALL
                .map(|reason| format!("{0}: {0:?}", reason.wire_name()))
                .join(", ")
        ),
    )?;
    fs::write(
        output.join("task-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const TASK_SUMMARY_MAX_UTF16_UNITS = {};\n",
            agent_cli::protocol::TASK_SUMMARY_MAX_UTF16_UNITS
        ),
    )?;
    fs::write(
        output.join("replicated-file-roots.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const REPLICATED_FILE_ROOTS = {:?} as const;\n",
            agent_cli::failover::REPLICATED_FILE_ROOTS
        ),
    )?;
    fs::write(
        output.join("image-read-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const IMAGE_CHUNK_BYTES = {};\nexport const MAX_IMAGE_READ_BYTES = {};\n",
            agent_cli::protocol::IMAGE_CHUNK_BYTES,
            agent_cli::protocol::MAX_IMAGE_READ_BYTES
        ),
    )?;
    fs::write(
        output.join("owner-fenced-exit.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const OWNER_FENCED_EXIT = {};\n",
            agent_cli::failover::OWNER_FENCED_EXIT
        ),
    )?;
    fs::write(
        output.join("authority-unreachable-exit.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const AUTHORITY_UNREACHABLE_EXIT = {};\n",
            agent_cli::failover::AUTHORITY_UNREACHABLE_EXIT
        ),
    )?;
    fs::write(
        output.join("failover-operator.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\n\
             export const CHECKPOINT_PART_BYTES = {};\n\
             export const CHECKPOINT_FORMAT = {};\n\
             export const LEGACY_READER = {LEGACY_READER};\n\
             export const FIRST_STAMPED_READER = {FIRST_STAMPED_READER};\n\
             export const READER_VERSION = {READER_VERSION};\n\
             export const MINIMUM_READER_PREFIX = {MINIMUM_READER_PREFIX:?};\n\
             export const LEGACY_APPLICATION_VERSION = {LEGACY_APPLICATION_VERSION:?};\n\
             export const APPLICATION_VERSION = {:?};\n\
             export const LEGACY_BACKUP_FORMAT = {LEGACY_BACKUP_FORMAT};\n\
             export const BACKUP_FORMAT = {BACKUP_FORMAT};\n",
            agent_cli::failover::CHECKPOINT_PART_BYTES,
            agent_cli::failover::CHECKPOINT_FORMAT,
            env!("CARGO_PKG_VERSION")
        ),
    )?;
    fs::write(
        output.join("screenshot-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const MAX_SCREENSHOT_BYTES = {};\n",
            agent_cli::browser::MAX_SCREENSHOT_BYTES
        ),
    )?;
    fs::write(
        output.join("sidechat-limits.ts"),
        format!(
            "// Generated by make bindings. Do not edit.\nexport const SIDECHAT_TITLE_MAX_BYTES = {};\nexport const SIDECHAT_SLUG_MAX_BYTES = {};\nexport const SIDECHAT_CHARTER_MAX_BYTES = {};\nexport const SIDECHAT_HANDOFF_MAX_BYTES = {};\nexport const SIDECHAT_SEED_EXCERPT_MAX_BYTES = {};\n",
            agent_cli::sidechats::SIDECHAT_TITLE_MAX_BYTES,
            agent_cli::sidechats::SIDECHAT_SLUG_MAX_BYTES,
            agent_cli::sidechats::SIDECHAT_CHARTER_MAX_BYTES,
            agent_cli::sidechats::SIDECHAT_HANDOFF_MAX_BYTES,
            agent_cli::sidechats::SIDECHAT_SEED_EXCERPT_MAX_BYTES
        ),
    )?;
    let fixtures =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ios/Tests/AgentCoreTests/Fixtures");
    fs::create_dir_all(&fixtures)?;
    validate_tool_merge_traces(&fixtures)?;
    fs::write(
        fixtures.join("source-providers.json"),
        serde_json::to_string_pretty(&agent_cli::sources::SourceConfig::providers()?)? + "\n",
    )?;
    let events = swift::samples(&events, &events)?
        .into_iter()
        .map(|value| {
            let event: agent_cli::native::NativeEvent = serde_json::from_value(value)?;
            serde_json::to_string(&event)
        })
        .collect::<std::result::Result<Vec<_>, serde_json::Error>>()?;
    fs::write(fixtures.join("events.ndjson"), events.join("\n") + "\n")?;
    let commands = swift::samples(&commands, &commands)?
        .into_iter()
        .map(|value| {
            let command: agent_cli::native::NativeCommand = serde_json::from_value(value)?;
            serde_json::to_string(&command)
        })
        .collect::<std::result::Result<Vec<_>, serde_json::Error>>()?;
    fs::write(fixtures.join("commands.ndjson"), commands.join("\n") + "\n")?;
    // ts-rs can leave trailing spaces before a field's generated doc comment.
    // Normalize at the producer so checked-in bindings regenerate cleanly.
    for entry in fs::read_dir(&output)? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "ts") {
            let source = fs::read_to_string(&path)?;
            let formatted = source
                .lines()
                .map(str::trim_end)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            if source != formatted {
                fs::write(path, formatted)?;
            }
        }
    }
    Ok(())
}

fn validate_tool_merge_traces(fixtures: &Path) -> Result<()> {
    let traces: tool_merge::Traces =
        serde_json::from_slice(&fs::read(fixtures.join("tool-merge-traces.json"))?)?;
    ensure!(
        traces.version == 1 && !traces.cases.is_empty(),
        "Unsupported tool merge trace contract"
    );
    for case in traces.cases {
        ensure!(!case.name.is_empty(), "A tool merge trace needs a name");
        for step in case.steps {
            ensure!(
                !step.older_page
                    || matches!(step.event, protocol::RuntimeEventKind::History { .. }),
                "Only a history frame can be an older page"
            );
            let native = agent_cli::native::project(&step.event)
                .context("A tool trace event must have a native projection")?;
            let _: agent_cli::native::NativeEvent =
                serde_json::from_slice(&serde_json::to_vec(&native)?)?;
        }
        let expected = protocol::RuntimeEventKind::Message {
            message: protocol::HistoryMessage {
                entry_id: case.expected.entry_id,
                text: case.expected.text,
                tool: Some(case.expected.tool),
                presentation: case.expected.presentation,
                role: protocol::HistoryRole::Tool,
                continuation: false,
                final_chunk: true,
                notice_details: None,
                notice_origin: None,
                attachments: None,
                reply_to: None,
            },
        };
        let native = agent_cli::native::project(&expected)
            .context("A tool trace result must have a native projection")?;
        let _: agent_cli::native::NativeEvent =
            serde_json::from_slice(&serde_json::to_vec(&native)?)?;
    }
    Ok(())
}
