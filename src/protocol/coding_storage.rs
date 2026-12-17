//! Private session data. None of these types are part of a client task response.
mod publication;

use super::coding::{EffectProof, EffectTarget};
use crate::{failover::Sha256Hex, jobs::UtcMillis};
pub use publication::*;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Entry points for the generated storage validators, separate from the wire schemas.
#[derive(JsonSchema, TS)]
pub struct CodingStorage {
    pub startup: CodingStartup,
    pub request: CodingRequest,
    pub change: CodingChange,
    pub scope: CodingScope,
    pub parent: CodingParent,
    pub settlement: CodingSettlement,
    pub retirement: CodingRetirement,
    pub resource: crate::resources::ResourceRecord,
    pub removal: CodingRemovalProof,
    pub assignment: CodingAssignment,
    pub transfer_plan: CodingTransferPlan,
    pub quiescence: CodingQuiescence,
    pub pickup: CodingPickup,
    pub quota_report: CodingQuotaReport,
    pub quota_fence: CodingQuotaFence,
    pub open: CodingOpen,
    pub claim: CodingClaim,
    pub operation: CodingOperation,
    pub publication: CodingPublication,
    pub publication_grant: CodingPublicationGrant,
    pub publication_receipt: CodingPublicationReceipt,
    pub outside: CodingOutside,
    pub fact: CodingFact,
    pub handoff: CodingHandoff,
    pub proof: CodingProof,
    pub audience: CodingAudience,
    pub offer: CodingDecisionOffer,
    pub reply: CodingDecisionReply,
    pub control: CodingControlCommand,
    pub input: CodingSupervisorInput,
    pub checkpoint: CodingCheckpoint,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingIdentity {
    UnixOwner {},
    #[serde(rename_all = "camelCase")]
    Peer {
        peer_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingOrigin {
    Chat {
        project: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        held_task_id: Option<String>,
    },
    Job {
        job_id: String,
        schedule_id: String,
        digest: String,
    },
    Github {
        account: String,
        event_id: String,
        version: String,
        digest: String,
    },
    Feedback {
        host_id: String,
        digest: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingAdmissionPlan {
    pub origin: CodingOrigin,
    pub request: CodingRequest,
    pub change: CodingChange,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    #[schemars(length(min = 1, max = 16))]
    pub responders: Vec<CodingIdentity>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPolicy {
    pub coordinator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub local_operator: Option<bool>,
    #[schemars(length(min = 1, max = 64))]
    pub plans: Vec<CodingAdmissionPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(max = 64))]
    #[ts(optional)]
    pub native_rules: Option<Vec<CodingNativeRule>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingNativeRule {
    pub task_id: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub target_digest: Sha256Hex,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    pub permission: CodingNativePermission,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingNativePermission {
    General,
    Legacy { outside: CodingOutside },
}

#[derive(Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingStartup {
    pub lane: String,
    pub epoch: String,
    pub policy: CodingPolicy,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(max = 128))]
    pub controls: Option<Vec<CodingControlCommand>>,
    #[schemars(length(min = 1, max = 16))]
    pub assignments: Vec<CodingMember>,
    /// Prefix with committed assignments and Pi tasks. Equal to length once sealed.
    pub seeded: u32,
    pub accepted_evidence: Vec<String>,
    pub continuation_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(max = 64))]
    pub handoffs: Option<Vec<CodingHandoff>>,
    pub cleanup_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolution: Option<CodingResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(max = 128))]
    pub retirements: Option<Vec<CodingRetirement>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(min = 1, max = 128))]
    pub intake: Option<Vec<CodingLinkRef>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingSettlement {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub subject_digest: Sha256Hex,
    pub observer: String,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    pub writers_quiescent: bool,
    pub descendants_quiescent: bool,
    pub inputs_settled: bool,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub quiescence_digest: Sha256Hex,
    pub result: CodingVerifiedResult,
    pub destination: String,
    pub publication: CodingPublicationRequirement,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub delivery_digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingPublicationRequirement {
    None,
    Push,
    OpenPull,
    MergePull,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingResolution {
    pub settlement: CodingSettlement,
    pub resolved_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingResourceDisposition {
    Retained {
        resource_id: String,
        #[schemars(length(min = 1, max = 256))]
        owner: String,
    },
    CleanupPending {
        resource_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[schemars(length(min = 1, max = 256))]
        final_removal_ref: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingRetirement {
    pub disposition: CodingResourceDisposition,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub target_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attempt: Option<CodingRemovalAttempt>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingRemovalAttempt {
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub plan_digest: String,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub permission_digest: String,
    pub claimed_at: UtcMillis,
    pub state: CodingRemovalState,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingRemovalState {
    PossiblySent,
    Proven {
        #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
        proof_ref: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingRemovalProof {
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub permission_digest: String,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub proof_ref: String,
    pub report: crate::resources::ResourceReport,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingCondition {
    pub parent_id: String,
    pub producer_id: String,
    pub revision: u32,
    pub activation: u32,
    pub writer_generation: u32,
    pub principal: String,
    pub isolation: String,
    pub destination: String,
    pub grant_ref: String,
    pub predicate: String,
    pub subject: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingNextStep {
    Summarize,
    DraftReply,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingVerifiedResult {
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub result_id: String,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    pub artifact_digest: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingHandoffState {
    Armed {
        next: CodingNextStep,
    },
    Verified {
        result: CodingVerifiedResult,
    },
    #[serde(rename_all = "camelCase")]
    Admitted {
        next: CodingNextStep,
        result: CodingVerifiedResult,
        input_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingHandoff {
    pub condition: CodingCondition,
    pub state: CodingHandoffState,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingOpen {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub admissions_disabled: Option<bool>,
    #[schemars(length(max = 64))]
    pub assignments: Vec<String>,
    #[schemars(length(max = 128))]
    pub outside: Vec<CodingProtection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(max = 64))]
    pub leads: Option<Vec<CodingProtection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(
        with = "Option<Vec<String>>",
        length(max = 128),
        inner(regex(pattern = r"^[0-9a-f]{64}$"))
    )]
    pub native_dispatch_exclusions: Option<Vec<Sha256Hex>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProtection {
    pub id: String,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub scope_digest: Option<String>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        read_only_ref: Option<String>,
    },
    Outside {
        principal: String,
        provenance: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        legacy: Option<bool>,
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
    /// Missing on legacy scopes and cause receipts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gate: Option<CodingGate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(with = "Option<String>", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub released_by: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link: Option<CodingLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quota: Option<CodingQuota>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuota {
    pub pool: CodingQuotaPool,
    #[schemars(length(max = 128))]
    pub charges: Vec<CodingQuotaCharge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cooldown: Option<CodingQuotaCooldown>,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaPool {
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9._-]{0,63}$"))]
    pub pool: String,
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9._-]{0,63}$"))]
    pub route: String,
    #[schemars(range(min = 1))]
    pub limit: u32,
    pub hard: bool,
    #[schemars(range(min = 1))]
    pub aging_ms: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaGrant {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    pub attempt: uuid::Uuid,
    #[schemars(length(min = 1, max = 128))]
    pub grant_ref: String,
    #[schemars(length(min = 1, max = 128))]
    pub budget_ref: String,
    #[schemars(length(min = 1, max = 128))]
    pub requested_model: String,
    #[schemars(length(min = 1, max = 128))]
    pub effort: String,
    #[schemars(length(min = 1, max = 128))]
    pub reviewer: String,
    #[schemars(range(min = 1))]
    pub reserve: u32,
    pub expires_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaObservation {
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9._-]{0,63}$"))]
    pub pool: String,
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9._-]{0,63}$"))]
    pub route: String,
    pub attempt: uuid::Uuid,
    #[schemars(length(min = 1, max = 128))]
    pub budget_ref: String,
    #[schemars(length(min = 1, max = 128))]
    pub effective_model: String,
    pub available: u32,
    pub enforced: bool,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaCharge {
    pub grant: CodingQuotaGrant,
    pub observation: CodingQuotaObservation,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub operation_key: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub dispatch_id: Sha256Hex,
    pub created_at: UtcMillis,
    #[schemars(length(max = 128))]
    pub deltas: Vec<u32>,
    pub state: CodingQuotaState,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingQuotaState {
    Reserved,
    Unknown,
    Disputed,
    #[serde(rename_all = "camelCase")]
    Settled {
        through: u32,
        total: u32,
        settled_at: UtcMillis,
        quiescent_since: UtcMillis,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        subject_digest: Sha256Hex,
        billing: CodingQuotaEvidence,
        fence: CodingQuotaEvidence,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaRead {
    pub challenge: uuid::Uuid,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    pub writer_generation: u32,
    pub attempt: uuid::Uuid,
    pub pool: String,
    pub route: String,
    pub budget_ref: String,
    pub through: u32,
    /// Absent before placement, when no billable dispatch exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(with = "Option<String>")]
    pub dispatch_id: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(with = "Option<String>")]
    pub binding_digest: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cooldown_ref: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaEvidence {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub observer_digest: Sha256Hex,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaFence {
    pub read: CodingQuotaRead,
    pub evidence: CodingQuotaEvidence,
    pub quiescent_since: UtcMillis,
    pub commands_drained: bool,
    pub descendants_exited: bool,
    pub inputs_settled: bool,
    pub cannot_resume: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaReport {
    pub read: CodingQuotaRead,
    pub evidence: CodingQuotaEvidence,
    #[schemars(length(max = 128))]
    pub deltas: Vec<CodingQuotaDelta>,
    pub result: CodingQuotaResult,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct CodingQuotaDelta {
    pub cursor: u32,
    pub delta: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingQuotaResult {
    Active,
    Unknown,
    Final {
        through: u32,
        total: u32,
    },
    #[serde(rename_all = "camelCase")]
    RateLimit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reset_at: Option<UtcMillis>,
    },
    Reset,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingQuotaCooldown {
    Cooling {
        #[schemars(length(min = 1, max = 128))]
        evidence_ref: String,
        observed_at: UtcMillis,
        eligible_at: UtcMillis,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reset_at: Option<UtcMillis>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        probe: Option<CodingQuotaProbe>,
    },
    Reset {
        #[schemars(length(min = 1, max = 128))]
        evidence_ref: String,
        observed_at: UtcMillis,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuotaProbe {
    pub holder: uuid::Uuid,
    pub claimed_at: UtcMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(range(min = 1, max = 60000))]
    pub timeout_ms: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingGate {
    Draining {
        token: String,
        since: UtcMillis,
        batch: String,
        scope: CodingScope,
    },
    #[serde(rename_all = "camelCase")]
    Managed {
        token: String,
        since: UtcMillis,
        batch: String,
        scope: CodingScope,
        observed_at: UtcMillis,
        inventory_ref: String,
    },
}

/// Authenticated resolution of one change, not a client request or a permission grant.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingChange {
    pub forge: String,
    pub base_repository_id: String,
    pub head_repository_id: String,
    pub base_ref: String,
    pub branch: String,
    pub checkout: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pull_number: Option<u32>,
    pub head: String,
    pub partition: String,
    pub intent: CodingChangeIntent,
    pub evidence_id: String,
    pub evidence_version: String,
    pub state: CodingPullState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub read_only_ref: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingChangeIntent {
    Repair,
    Review,
    PostMerge,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingPullState {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingLinkRef {
    pub key: String,
    pub digest: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingLink {
    pub cause: CodingCause,
    pub isolation: String,
    pub fingerprint: String,
    pub change: CodingChange,
    pub result: CodingMatch,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingMatch {
    #[serde(rename_all = "camelCase")]
    Created {
        parent_id: String,
        assignment_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Joined {
        parent_id: String,
        assignment_id: String,
    },
    Held,
    Obsolete,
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
    Retired {
        #[ts(type = "number")]
        previous_task_id: u64,
        ordinal: u32,
        arm: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        #[schemars(with = "Option<String>", regex(pattern = r"^[0-9a-f]{64}$"))]
        released_by: Option<Sha256Hex>,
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
    Pause,
    Drain,
}

/// Authenticated by the serving coordinator. Never part of a client command.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingAudience {
    pub coordinator: String,
    pub lane: String,
    pub epoch: String,
    pub principal: String,
    pub isolation: String,
    pub destination: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingControlAction {
    Pause,
    Resume,
    Stop,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingControlCommand {
    pub coordinator: String,
    pub lane: String,
    pub epoch: String,
    pub parent_id: String,
    pub request_id: String,
    pub expected_revision: u32,
    pub expected_activation: u32,
    pub expected_control_version: u32,
    pub action: CodingControlAction,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingDecisionAction {
    RunChecks,
    ContinueReview,
    UseWorkspace,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingChoice {
    ApproveOnce,
    Decline,
    Cancel,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingDecisionOffer {
    pub parent_id: String,
    pub assignment_id: String,
    pub revision: u32,
    pub activation: u32,
    pub writer_generation: u32,
    pub producer: CodingProducer,
    pub turn_id: String,
    pub native_request_id: String,
    pub head: String,
    #[schemars(regex(pattern = "^[0-9a-f]{64}$"))]
    pub digest: String,
    pub action: CodingDecisionAction,
    #[schemars(length(min = 1, max = 3))]
    pub choices: Vec<CodingChoice>,
    pub expires_at: UtcMillis,
    #[schemars(range(min = 1))]
    pub version: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingDecisionReply {
    pub coordinator: String,
    pub lane: String,
    pub epoch: String,
    pub parent_id: String,
    pub assignment_id: String,
    pub decision_id: String,
    pub request_id: String,
    pub expected_revision: u32,
    pub expected_version: u32,
    pub digest: String,
    pub choice: CodingChoice,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingAnswerDelivery {
    Pending,
    Unknown,
    #[serde(rename_all = "camelCase")]
    Resolved {
        resolution_ref: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingAnswer {
    pub request_id: String,
    pub receipt_id: String,
    pub choice: CodingChoice,
    pub delivery: CodingAnswerDelivery,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingDecisionClosure {
    Superseded,
    Cancelled,
    Expired,
    Withdrawn,
}

/// Closing a question never erases a possibly outstanding answer.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingDecision {
    pub id: String,
    pub audience: CodingAudience,
    pub offer: CodingDecisionOffer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub answer: Option<CodingAnswer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub closed: Option<CodingDecisionClosure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notice_submission_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingVerdict {
    Pass,
    Fail,
    Inconclusive,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofCheck {
    pub name: String,
    pub verdict: CodingVerdict,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofGit {
    #[schemars(regex(pattern = r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$"))]
    pub head: String,
    #[schemars(regex(pattern = r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$"))]
    pub base: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofModel {
    pub requested: String,
    pub effective: String,
    pub effort: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofEvidence {
    pub r#ref: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProof {
    pub parent_id: String,
    pub assignment_id: String,
    pub revision: u32,
    pub activation: u32,
    pub writer_generation: u32,
    #[schemars(range(min = 1))]
    pub sequence: u32,
    pub writer: String,
    pub verifier: String,
    pub predicate: String,
    pub predicate_version: u32,
    pub subject: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub artifact_digest: Sha256Hex,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git: Option<CodingProofGit>,
    pub environment: String,
    pub procedure: String,
    #[schemars(length(max = 32))]
    pub checks: Vec<CodingProofCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<CodingProofModel>,
    pub started_at: UtcMillis,
    pub finished_at: UtcMillis,
    pub provenance: String,
    #[schemars(length(min = 1, max = 16))]
    pub evidence: Vec<CodingProofEvidence>,
    pub verdict: CodingVerdict,
    #[schemars(
        with = "Vec<String>",
        length(max = 16),
        inner(regex(pattern = r"^[0-9a-f]{64}$"))
    )]
    pub prerequisite_result_ids: Vec<Sha256Hex>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofRecord {
    pub proof: CodingProof,
    pub recorded_at: UtcMillis,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub policy_digest: Sha256Hex,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub intake_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notified_finding_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingTransferEndpoint {
    pub host_id: String,
    pub attempt_id: uuid::Uuid,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub binding_digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingTransferPlan {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    pub writer_generation: u32,
    pub revision: u32,
    pub activation: u32,
    pub source: CodingTransferEndpoint,
    pub successor: CodingTransferEndpoint,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingTransferArtifact {
    Commit {
        #[schemars(regex(pattern = r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$"))]
        commit: String,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        digest: Sha256Hex,
    },
    #[serde(rename_all = "camelCase")]
    PrivateSnapshot {
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        digest: Sha256Hex,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        dirty_digest: Sha256Hex,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingTransferManifest {
    pub artifact: CodingTransferArtifact,
    #[schemars(
        with = "Vec<String>",
        length(max = 128),
        inner(regex(pattern = r"^[0-9a-f]{64}$"))
    )]
    pub remaining_checks: Vec<Sha256Hex>,
    #[schemars(
        with = "Vec<String>",
        length(max = 128),
        inner(regex(pattern = r"^[0-9a-f]{64}$"))
    )]
    pub known_failures: Vec<Sha256Hex>,
    #[schemars(
        with = "Vec<String>",
        length(max = 128),
        inner(regex(pattern = r"^[0-9a-f]{64}$"))
    )]
    pub constraints: Vec<Sha256Hex>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingQuiescence {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub challenge: Sha256Hex,
    pub source: CodingTransferEndpoint,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub evidence_digest: Sha256Hex,
    pub commands_drained: bool,
    pub descendants_exited: bool,
    pub inputs_settled: bool,
    pub cannot_resume: bool,
    pub manifest: CodingTransferManifest,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingWriterExit {
    pub proof: CodingQuiescence,
    pub recorded_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPickup {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub challenge: Sha256Hex,
    pub successor: CodingTransferEndpoint,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub evidence_digest: Sha256Hex,
    pub read_only: bool,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub manifest_digest: Sha256Hex,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingTransferSeal {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub history_digest: Sha256Hex,
    pub fact_count: u32,
    #[schemars(range(max = 128))]
    pub operation_count: u32,
    pub quiescence: CodingQuiescence,
    pub sealed_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
pub enum CodingTransferInterruption {
    QuiescenceTimeout,
    QuiescenceCancelled,
    PickupTimeout,
    PickupCancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum CodingTransfer {
    #[serde(rename_all = "camelCase")]
    Frozen {
        plan: CodingTransferPlan,
        frozen_at: UtcMillis,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        interruption: Option<CodingTransferInterruption>,
    },
    #[serde(rename_all = "camelCase")]
    Sealed {
        plan: CodingTransferPlan,
        frozen_at: UtcMillis,
        seal: Box<CodingTransferSeal>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        interruption: Option<CodingTransferInterruption>,
    },
    #[serde(rename_all = "camelCase")]
    Transferred {
        plan: CodingTransferPlan,
        frozen_at: UtcMillis,
        seal: Box<CodingTransferSeal>,
        pickup: Box<CodingPickup>,
        transferred_at: UtcMillis,
    },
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transfer: Option<CodingTransfer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quota_waiting_since: Option<UtcMillis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub writer_exit: Option<CodingWriterExit>,
    pub decision_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(max = 32))]
    pub decisions: Option<Vec<CodingDecision>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub change_count: Option<u32>,
    pub proof_refs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schemars(length(min = 1, max = 32))]
    pub proofs: Option<Vec<CodingProofRecord>>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub publication: Option<CodingPublication>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effect: Option<CodingEffectBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quota_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub publisher: Option<CodingPublicationBinding>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingEffectBinding {
    pub target: EffectTarget,
    pub activation: u32,
    pub receiver_boot: uuid::Uuid,
    pub expires_at: UtcMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub proof: Option<Box<EffectProof>>,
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

#[cfg(test)]
mod tests {
    use super::{CodingOrigin, CodingSettlement};
    use serde_json::{from_value, json, to_value};

    #[test]
    fn only_chat_plans_can_name_a_held_predecessor() {
        for origin in [
            json!({"type": "chat", "project": "fixture"}),
            json!({"type": "chat", "project": "fixture", "heldTaskId": "previous"}),
        ] {
            let parsed = from_value::<CodingOrigin>(origin.clone()).unwrap();
            assert_eq!(to_value(parsed).unwrap(), origin);
        }
        let job = json!({"type": "job", "jobId": "daily", "scheduleId": "once",
            "digest": "fixture", "heldTaskId": "previous"});
        assert!(from_value::<CodingOrigin>(job).is_err());
    }

    #[test]
    fn coding_settlement_requires_both_quiescence_and_delivery_evidence() {
        let mut receipt = json!({
            "subjectDigest": "a".repeat(64), "observer": "independent",
            "observedAt": 1000, "expiresAt": 2000,
            "writersQuiescent": true, "descendantsQuiescent": true, "inputsSettled": true,
            "quiescenceDigest": "b".repeat(64), "deliveryDigest": "c".repeat(64),
            "destination": "1", "publication": "openPull",
            "result": { "resultId": "d".repeat(64), "artifactDigest": "e".repeat(64) }
        });
        let saved = from_value::<CodingSettlement>(receipt.clone()).unwrap();
        assert_eq!(to_value(saved).unwrap(), receipt);
        for key in ["descendantsQuiescent", "inputsSettled", "deliveryDigest"] {
            let mut missing = receipt.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(from_value::<CodingSettlement>(missing).is_err());
        }
        receipt["quiescenceDigest"] = json!("not a digest");
        assert!(from_value::<CodingSettlement>(receipt).is_err());
    }
}
