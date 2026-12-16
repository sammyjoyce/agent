use std::num::NonZeroU32;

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
pub const PI_WRITER_VERSION: u16 = 2;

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
    PlaceLink,
    StartPi,
    PiPrompt,
    PiSteer,
    PiFollowUp,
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

    #[cfg(target_os = "linux")]
    pub(crate) fn portable_writer(&self) -> bool {
        self.route.version == VERSION
            && self.route.profile == CodingProfile::Portable
            && !self.route.connection_id.is_nil()
            && !self.route.endpoint.instance_id.is_nil()
            && self.ordinal == 1
            && !self.attempt_id.is_nil()
            && self.writer_generation > 0
            && self.expected_revision > 0
            && self.action != EffectAction::Counter
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn distinct_slot(&self, other: &Self) -> bool {
        self.portable_writer()
            && self.route == other.route
            && self.assignment_id == other.assignment_id
            && self.writer_generation == other.writer_generation
            && self.attempt_id == other.attempt_id
            && self.expected_revision == other.expected_revision
            && self.key != other.key
            && self.action != other.action
    }

    pub(crate) fn inspection_on(&self, route: &CodingRoute) -> Option<Self> {
        if self.route.owner_epoch == route.owner_epoch {
            return self.bound_to(route);
        }
        if self.action == EffectAction::Counter
            || self.route.owner_epoch? >= route.owner_epoch?
            || self.route.connection_id == route.connection_id
        {
            return None;
        }
        let mut prior = route.clone();
        prior.owner_epoch = self.route.owner_epoch;
        let mut target = self.bound_to(&prior)?;
        target.route.owner_epoch = route.owner_epoch;
        Some(target)
    }

    pub(crate) fn permits_inspection(&self, request: &Self) -> bool {
        self.inspection_on(&request.route).as_ref() == Some(request)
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub proof: Option<Box<EffectProof>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum EffectProof {
    Placed {
        launch_id: Uuid,
        incarnation: Uuid,
        host_id: String,
        instance_id: Uuid,
        session_id: String,
        window_id: String,
        block_id: String,
        #[ts(type = "number")]
        revision: u64,
        server: ProcessEvidence,
        link: ProcessEvidence,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        binding_digest: Sha256Hex,
    },
    Started {
        launch_id: Uuid,
        incarnation: Uuid,
        session_id: Uuid,
        child: ProcessEvidence,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        session_file_digest: Sha256Hex,
        #[schemars(with = "String", regex(pattern = r"^[0-9a-f]{64}$"))]
        containment_digest: Sha256Hex,
    },
    Input {
        incarnation: Uuid,
        session_id: Uuid,
        disposition: CodingInputDisposition,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ProcessEvidence {
    pub boot_id: Uuid,
    pub pid: u32,
    #[ts(type = "number")]
    pub start_ticks: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum CodingInputDisposition {
    Started,
    Queued,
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

#[derive(Clone, Copy, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum AnomalyRead {
    Start {
        offset: Option<u32>,
        #[schemars(range(min = 16, max = 4096))]
        max_bytes: u16,
    },
    Next {
        offset: NonZeroU32,
        #[schemars(range(min = 16, max = 4096))]
        max_bytes: u16,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum AnomalyLine {
    Partial,
    Error,
    Warning,
    Redacted,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct AnomalyPage {
    pub start: u32,
    pub end: u32,
    pub total: u32,
    pub line_breaks: u16,
    #[schemars(length(max = 8))]
    pub tail: Vec<AnomalyLine>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ObservationUpdate {
    /// Complete only for the placement and terminal process at the time of the read.
    Snapshot {
        process: TerminalProcessState,
    },
    Anomaly {
        page: AnomalyPage,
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
