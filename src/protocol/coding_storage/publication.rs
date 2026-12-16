use super::CodingVerifiedResult;
use crate::{failover::Sha256Hex, jobs::UtcMillis};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPublication {
    pub parent_id: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub fingerprint: Sha256Hex,
    pub revision: u32,
    pub activation: u32,
    pub writer_generation: u32,
    pub result: CodingVerifiedResult,
    pub forge: String,
    pub base_repository_id: String,
    pub head_repository_id: String,
    pub base_ref: String,
    pub branch: String,
    pub head: String,
    pub base: String,
    pub action: CodingPublicationAction,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingPublicationAction {
    Push {
        expected_head: String,
    },
    OpenPull {
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        body_digest: Sha256Hex,
    },
    MergePull {
        pull_number: u32,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        approval_digest: Sha256Hex,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        checks_digest: Sha256Hex,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPublicationGrant {
    #[schemars(length(min = 1, max = 256))]
    pub publisher: String,
    #[schemars(length(min = 1, max = 256))]
    pub grant_ref: String,
    pub budget_ref: String,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub subject_digest: Sha256Hex,
    pub epoch: String,
    pub receiver_boot: uuid::Uuid,
    pub channel_id: uuid::Uuid,
    pub observed_at: UtcMillis,
    pub expires_at: UtcMillis,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPublicationReceipt {
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub subject_digest: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub challenge_digest: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub evidence_digest: Sha256Hex,
    pub observed_at: UtcMillis,
    pub head: String,
    pub base: String,
    pub outcome: CodingPublicationOutcome,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CodingPublicationOutcome {
    Pushed {},
    Opened {
        pull_number: u32,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        body_digest: Sha256Hex,
    },
    Merged {
        pull_number: u32,
        integrated_revision: String,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        artifact_digest: Sha256Hex,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodingPublicationBinding {
    pub grant: CodingPublicationGrant,
    pub expires_at: UtcMillis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub receipt: Option<CodingPublicationReceipt>,
}
