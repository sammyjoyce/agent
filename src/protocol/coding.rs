use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    coordinator_id::CoordinatorId,
    failover::{OwnerEpoch, Sha256Hex},
};

pub const VERSION: u16 = 1;
pub const COUNTER_VERSION: u16 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum CodingProfile {
    Portable,
    Apple,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
pub struct CodingEndpoint {
    /// Digest of the explicit node-local socket. The coordinator cannot supply a path.
    pub socket_sha256: String,
    pub instance_id: Uuid,
}

impl CodingEndpoint {
    pub fn new(socket: &str, instance_id: Uuid) -> Self {
        Self {
            socket_sha256: hex::encode(Sha256::digest(socket.as_bytes())),
            instance_id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
pub struct CodingRoute {
    pub version: u16,
    pub host_id: String,
    pub profile: CodingProfile,
    pub endpoint: CodingEndpoint,
    pub connection_id: Uuid,
    #[schemars(with = "Uuid")]
    pub coordinator_id: CoordinatorId,
    #[schemars(with = "Option<u64>")]
    pub owner_epoch: Option<OwnerEpoch>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum EffectAction {
    Counter,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct EffectTarget {
    pub route: CodingRoute,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    pub writer_generation: u32,
    pub attempt_id: Uuid,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub key: Sha256Hex,
    pub ordinal: u32,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub grant_digest: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub payload_digest: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub preconditions_digest: Sha256Hex,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub target_digest: Sha256Hex,
    pub expected_revision: u32,
    pub action: EffectAction,
}

impl EffectTarget {
    /// A reconnect changes only the transport identity, not the authorized operation.
    pub(crate) fn bound_to(&self, route: &CodingRoute) -> Option<Self> {
        let mut bound = self.clone();
        bound.route.connection_id = route.connection_id;
        (bound.route == *route
            && self.writer_generation != 0
            && !self.attempt_id.is_nil()
            && self.ordinal != 0
            && self.expected_revision != 0)
            .then_some(bound)
    }

    pub(crate) fn same_dispatch(&self, other: &Self) -> bool {
        self.bound_to(&other.route).as_ref() == Some(other)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct EffectChallenge {
    pub target: EffectTarget,
    pub nonce: Uuid,
    pub receiver_boot: Uuid,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct EffectReceipt {
    pub target: EffectTarget,
    pub receiver_boot: Uuid,
    /// SHA-256 of the canonical lowercase hyphenated nonce, in UTF-8.
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub challenge_digest: Sha256Hex,
    pub receipt_id: Uuid,
}

/// An in-memory projection from trusted policy, never from the stored registry.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
pub struct NodePlacement {
    pub general_host_ids: Vec<String>,
    pub coding: Vec<CodingRoute>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
pub struct ObservationTarget {
    pub route: CodingRoute,
    pub observation_id: Uuid,
    #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
    pub assignment_id: Sha256Hex,
    pub writer_generation: u32,
    pub attempt_id: Uuid,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
pub struct ObservationSubscription {
    pub target: ObservationTarget,
    pub subscription_id: Uuid,
    pub session_id: String,
    pub window_id: String,
    pub block_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum Invalidation {
    Changed,
    Placement,
    Endpoint,
    Disconnected,
    Gap,
    Expired,
}

/// A replaceable hint only. Acknowledging it says nothing about operation receipts.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
pub struct WorkerObservation {
    pub subscription: ObservationSubscription,
    pub sequence: u32,
    pub reason: Invalidation,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ObservationUpdate {
    /// Complete only for the placement and terminal process at the time of the read.
    Snapshot {
        process: TerminalProcessState,
    },
    Incomplete {
        reason: Invalidation,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalProcessState {
    Running { pid: u32 },
    Exited { exit_code: i32 },
    Unknown,
}
