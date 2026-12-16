use crate::{
    failover::Sha256Hex,
    jobs::UtcMillis,
    protocol::coding_storage::{
        CodingChangeIntent, CodingChoice, CodingControlAction, CodingControlCommand,
        CodingDecisionAction, CodingDecisionReply, CodingMatch,
    },
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingCommand {
    Inspect {},
    Operate {
        coordinator: String,
        lane: String,
        epoch: String,
        action: CodingOperatorAction,
    },
    #[serde(rename_all = "camelCase")]
    Request {
        coordinator: String,
        lane: String,
        epoch: String,
        request_id: String,
        project: String,
        head: String,
        effect: CodingChangeIntent,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        digest: Sha256Hex,
    },
    Control {
        input: CodingControlCommand,
    },
    RespondDecision {
        input: CodingDecisionReply,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingScopeInventory {
    pub token: uuid::Uuid,
    pub since: UtcMillis,
    pub observed_at: UtcMillis,
    pub inventory_ref: String,
    pub quiescent: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingOperatorAction {
    Disable {},
    Enable {},
    BeginDrain {
        #[schemars(length(min = 1, max = 64))]
        request_ids: Vec<String>,
    },
    CompleteDrain {
        #[schemars(length(min = 1, max = 64))]
        request_ids: Vec<String>,
        inventory: CodingScopeInventory,
    },
    Release {
        #[schemars(length(min = 1, max = 64))]
        request_ids: Vec<String>,
        inventory: CodingScopeInventory,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingOperatorOutcome {
    Disabled {},
    Enabled {},
    Draining { token: uuid::Uuid, since: UtcMillis },
    Managed {},
    Legacy {},
    Blocked { reason: String },
}

pub use crate::protocol::coding_storage::CodingIdentity;

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingCaller {
    pub coordinator: String,
    pub lane: String,
    pub epoch: String,
    pub identity: CodingIdentity,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingResult {
    Operate {
        outcome: CodingOperatorOutcome,
    },
    Inspect {
        coordinator: String,
        lane: String,
        epoch: String,
        work: Vec<CodingWork>,
    },
    Request {
        #[serde(rename = "match")]
        disposition: CodingMatch,
    },
    #[serde(rename_all = "camelCase")]
    Control {
        control_version: u32,
    },
    #[serde(rename_all = "camelCase")]
    RespondDecision {
        receipt_id: String,
        status: CodingReceiptStatus,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingReceiptStatus {
    Pending,
    Unknown,
    Resolved,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingWork {
    pub parent_id: String,
    pub assignment_id: String,
    pub conversation_id: String,
    pub revision: u32,
    pub activation: u32,
    pub control_version: u32,
    pub controls: Vec<CodingControlAction>,
    pub pending_answers: u32,
    pub unknown_answers: u32,
    pub state: CodingWorkState,
    pub questions: Vec<CodingQuestion>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingWorkState {
    Decision,
    Paused,
    Stopping,
    Unavailable,
    AnswerUnknown,
    AnswerPending,
    Inspecting,
    Waiting,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuestion {
    pub decision_id: String,
    pub version: u32,
    pub action: CodingDecisionAction,
    pub choices: Vec<CodingChoice>,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub digest: Sha256Hex,
    pub expires_at: UtcMillis,
}
