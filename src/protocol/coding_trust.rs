use super::coding_storage::{CodingProofGit, CodingProofModel};
use crate::{failover::Sha256Hex, jobs::UtcMillis};
use schemars::JsonSchema;
use serde::Serialize;
use ts_rs::TS;

#[derive(Serialize, JsonSchema, TS)]
pub struct CodingTrustInputs {
    policy: CodingProofPolicy,
    observation: CodingProofObservation,
    permission: CodingRetirementPermission,
}

#[derive(Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename = "CodingProofPolicyInput")]
pub struct CodingProofPolicy {
    assignment_id: String,
    #[schemars(length(min = 1, max = 256))]
    grant_ref: String,
    writer: String,
    verifier: String,
    predicate: String,
    #[schemars(range(min = 1))]
    predicate_version: u32,
    environment: String,
    procedure: String,
    #[schemars(length(min = 1, max = 32))]
    checks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    model: Option<CodingProofModel>,
    #[schemars(range(min = 1))]
    max_age_ms: u32,
}

#[derive(Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingProofObservation {
    assignment_id: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    policy_digest: Sha256Hex,
    verifier: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    proof_digest: Sha256Hex,
    subject: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    artifact_digest: Sha256Hex,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    git: Option<CodingProofGit>,
    observed_at: UtcMillis,
    expires_at: UtcMillis,
}

#[derive(Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(rename = "CodingRetirementPermissionInput")]
pub struct CodingRetirementPermission {
    #[schemars(length(min = 1, max = 256))]
    grant_ref: String,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    target_digest: String,
    observed_at: UtcMillis,
    expires_at: UtcMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    removal: Option<CodingRemovalApproval>,
}

#[derive(Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingRemovalApproval {
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    plan_digest: String,
    #[schemars(regex(pattern = r"^[0-9a-f]{64}$"))]
    challenge_digest: String,
}
