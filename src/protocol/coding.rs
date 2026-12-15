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
