//! Private session data. None of these types are part of a client task response.
use super::coding::EffectTarget;
use crate::jobs::UtcMillis;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Entry points for the generated storage validators, separate from the wire schemas.
#[derive(JsonSchema, TS)]
pub struct CodingStorage {
    pub request: CodingRequest,
    pub parent: CodingParent,
    pub assignment: CodingAssignment,
    pub open: CodingOpen,
    pub claim: CodingClaim,
    pub operation: CodingOperation,
    pub outside: CodingOutside,
    pub fact: CodingFact,
    pub input: CodingSupervisorInput,
    pub checkpoint: CodingCheckpoint,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingCause {
    pub coordinator: String,
    pub origin: String,
    pub principal: String,
    pub request_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingMode {
    CodingOnly,
    Mixed,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingRequest {
    pub cause: CodingCause,
    pub mode: CodingMode,
    pub isolation: String,
    pub destination: String,
    pub title: String,
    pub outcome: String,
    pub grant_ref: String,
    pub budget_ref: String,
    pub attachment_refs: Vec<String>,
    #[schemars(length(min = 1, max = 16))]
    pub assignments: Vec<CodingSpec>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub struct CodingParent {
    pub version: u32,
    pub objective_id: String,
    pub cause: CodingCause,
    pub fingerprint: String,
    pub mode: CodingMode,
    pub isolation: String,
    pub destination: String,
    pub grant_ref: String,
    pub budget_ref: String,
    pub revision: u32,
    pub activation: u32,
    pub stopped: bool,
    #[schemars(length(min = 1, max = 16))]
    pub assignments: Vec<CodingMember>,
    /// Prefix with committed assignments and Pi tasks. Equal to length once sealed.
    pub seeded: u32,
    pub accepted_evidence: Vec<String>,
    pub continuation_refs: Vec<String>,
    pub cleanup_refs: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingOpen {
    #[schemars(length(max = 64))]
    pub assignments: Vec<String>,
    #[schemars(length(max = 128))]
    pub outside: Vec<CodingProtection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProtection {
    pub id: String,
    pub fingerprint: String,
    #[schemars(length(min = 1, max = 16))]
    pub claim_keys: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingMember {
    pub id: String,
    pub spec: CodingSpec,
    pub claim_keys: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingRole {
    Writer,
    Review,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingSpec {
    pub slot: String,
    pub role: CodingRole,
    pub brief_ref: String,
    pub subject: String,
    pub predicate: String,
    #[schemars(length(max = 16))]
    pub prerequisites: Vec<CodingEdge>,
    #[schemars(length(min = 1, max = 16))]
    pub scopes: Vec<CodingScope>,
    #[schemars(length(min = 1, max = 16))]
    pub producers: Vec<CodingProducer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub deadline: Option<UtcMillis>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingEdge {
    pub producer: String,
    pub revision: u32,
    pub predicate: String,
    pub subject: String,
}

/// A resolved permission boundary, never a user-supplied filesystem glob.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingScope {
    #[serde(rename_all = "camelCase")]
    Repository {
        forge: String,
        repository_id: String,
        branch: String,
        #[schemars(length(max = 16))]
        pulls: Vec<u32>,
        /// No proven paths means the whole repository.
        #[schemars(length(max = 128))]
        paths: Vec<String>,
    },
    Checkout {
        key: String,
    },
    Device {
        key: String,
    },
    Port {
        key: String,
    },
    Stack {
        key: String,
    },
    Release {
        key: String,
    },
    Pool {
        key: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingOutside {
    pub principal: String,
    pub provenance: String,
    #[schemars(length(min = 1, max = 16))]
    pub scopes: Vec<CodingScope>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingHolder {
    #[serde(rename_all = "camelCase")]
    Assignment {
        parent_id: String,
        assignment_id: String,
        writer_generation: u32,
        role: CodingRole,
    },
    Outside {
        principal: String,
        provenance: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingReservation {
    pub holder: CodingHolder,
    pub scope: CodingScope,
    pub operation_keys: Vec<String>,
    pub release_evidence: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingClaim {
    pub version: u32,
    pub key: String,
    pub revision: u32,
    #[schemars(length(max = 128))]
    pub reservations: Vec<CodingReservation>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProducer {
    pub id: String,
    pub attempt: String,
    pub incarnation: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingCursor {
    pub producer: CodingProducer,
    pub through: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingFact {
    pub assignment_id: String,
    pub writer_generation: u32,
    pub producer: CodingProducer,
    pub sequence: u32,
    pub evidence_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub deadline: Option<UtcMillis>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingSupervisorRoute {
    #[serde(rename_all = "camelCase")]
    Current {
        #[ts(type = "number")]
        task_id: u64,
        ordinal: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        arm: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Aborted {
        #[ts(type = "number")]
        previous_task_id: u64,
    },
    #[serde(rename_all = "camelCase")]
    Orphaned {
        #[ts(type = "number")]
        previous_task_id: u64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingIntent {
    Inspect,
    Drain,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingAssignment {
    pub version: u32,
    pub id: String,
    pub parent_id: String,
    pub revision: u32,
    pub writer_generation: u32,
    pub supervisor_generation: u32,
    pub route: CodingSupervisorRoute,
    pub desired: CodingIntent,
    pub claim_keys: Vec<String>,
    pub operation_keys: Vec<String>,
    pub active_attempt_refs: Vec<String>,
    pub draining_attempt_refs: Vec<String>,
    pub prior_attempt_refs: Vec<String>,
    pub decision_refs: Vec<String>,
    pub proof_refs: Vec<String>,
    pub fact_rev: u32,
    pub processed_rev: u32,
    #[schemars(length(max = 16))]
    pub cursors: Vec<CodingCursor>,
    #[schemars(length(max = 128))]
    pub facts: Vec<CodingFact>,
    pub incomplete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_complete_inspection: Option<UtcMillis>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingOperation {
    pub version: u32,
    pub key: String,
    pub coordinator: String,
    pub assignment_id: String,
    pub cause: String,
    pub slot: String,
    pub target: String,
    pub payload_digest: String,
    pub preconditions_digest: String,
    #[schemars(length(max = 128))]
    pub ordinals: Vec<CodingDispatch>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingDisposition {
    Prepared,
    Withdrawn,
    Attempting,
    Unknown,
    Accepted,
    Observed,
    NotSent,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingDispatch {
    pub ordinal: u32,
    pub dispatch_id: String,
    pub epoch: String,
    pub writer_generation: u32,
    pub challenge_digest: String,
    pub attempt: String,
    pub disposition: CodingDisposition,
    pub created_at: UtcMillis,
    pub updated_at: UtcMillis,
    pub receipt_refs: Vec<String>,
    pub verification_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub counter: Option<CodingCounterBinding>,
}

/// The original receipt subject, including the issuing route. Never store a redeemable nonce.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingCounterBinding {
    pub target: EffectTarget,
    pub activation: u32,
    pub receiver_boot: uuid::Uuid,
    pub expires_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingSupervisorInput {
    pub assignment_id: String,
    pub supervisor_generation: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "phase", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingCheckpoint {
    Inspect { seeded: u32 },
    Act { key: String, observed: String },
    Park { observed: String },
    Retire,
}
