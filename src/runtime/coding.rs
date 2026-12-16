use crate::{
    failover::Sha256Hex,
    protocol::{
        ErrorCode, RuntimeCommand, RuntimeEventKind,
        coding_client::{
            CodingCaller, CodingCommand, CodingIdentity, CodingOperatorAction,
            CodingOperatorOutcome, CodingResult,
        },
        coding_storage::CodingDecisionReply,
    },
    runtime::{Runtime, lifecycle::RequestLifecycle},
};
use sha2::{Digest, Sha256};

impl Runtime {
    pub(crate) async fn request_from_authenticated_caller(
        &self,
        identity: CodingIdentity,
        command: CodingCommand,
    ) -> Result<CodingResult, ErrorCode> {
        let lane = self.coding_lane.to_string();
        let caller = CodingCaller {
            coordinator: self.coordinator_id().to_string(),
            epoch: self
                .owner_epoch()
                .map_or_else(|| lane.clone(), |epoch| epoch.get().to_string()),
            lane,
            identity,
        };
        if !caller.accepts(&command) {
            return Err(ErrorCode::InvalidRequest);
        }
        let request = RuntimeCommand::AuthorizedCoding {
            caller: caller.clone(),
            command: command.clone(),
        };
        if self.restore_held() && crate::backup::held_after_restore(&request).is_some() {
            return Err(ErrorCode::CoordinatorUnavailable);
        }
        let mut call = self
            .admit(request, RequestLifecycle::Coding)
            .await
            .map_err(|_| ErrorCode::CoordinatorUnavailable)?;
        let reply = match call.events.recv().await {
            Some(RuntimeEventKind::CodingResult { result })
                if caller.matches(&command, &result) =>
            {
                Ok(result)
            }
            Some(RuntimeEventKind::Failure { code, .. }) => Err(code),
            _ => {
                self.detach(call.request_id).await;
                return Err(ErrorCode::Internal);
            }
        };
        if !matches!(call.events.recv().await, Some(RuntimeEventKind::Done)) {
            self.detach(call.request_id).await;
            return Err(ErrorCode::Internal);
        }
        reply
    }
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._:/@".contains(&b))
}

impl CodingCaller {
    fn current(&self, coordinator: &str, lane: &str, epoch: &str) -> bool {
        self.coordinator == coordinator && self.lane == lane && self.epoch == epoch
    }

    fn accepts(&self, command: &CodingCommand) -> bool {
        match command {
            CodingCommand::Inspect {} => true,
            CodingCommand::Operate {
                coordinator,
                lane,
                epoch,
                action,
            } => {
                matches!(self.identity, CodingIdentity::UnixOwner {})
                    && self.current(coordinator, lane, epoch)
                    && action.valid()
            }
            CodingCommand::Request {
                coordinator,
                lane,
                epoch,
                request_id,
                project,
                head,
                ..
            } => {
                self.current(coordinator, lane, epoch)
                    && token(request_id)
                    && token(project)
                    && token(head)
            }
            CodingCommand::Control { input } => {
                self.current(&input.coordinator, &input.lane, &input.epoch)
                    && token(&input.parent_id)
                    && token(&input.request_id)
                    && input.expected_revision > 0
                    && input.expected_activation > 0
            }
            CodingCommand::RespondDecision { input } => {
                self.current(&input.coordinator, &input.lane, &input.epoch)
                    && token(&input.parent_id)
                    && token(&input.assignment_id)
                    && token(&input.request_id)
                    && token(&input.decision_id)
                    && input.expected_revision > 0
                    && input.expected_version > 0
                    && Sha256Hex::try_from(input.digest.clone()).is_ok()
            }
        }
    }

    fn matches(&self, command: &CodingCommand, result: &CodingResult) -> bool {
        match (command, result) {
            (
                CodingCommand::Inspect {},
                CodingResult::Inspect {
                    coordinator,
                    lane,
                    epoch,
                    ..
                },
            ) => self.current(coordinator, lane, epoch),
            (CodingCommand::Operate { action, .. }, CodingResult::Operate { outcome }) => {
                action.matches(outcome)
            }
            (CodingCommand::Request { .. }, CodingResult::Request { .. }) => true,
            (CodingCommand::Control { input }, CodingResult::Control { control_version }) => {
                input.expected_control_version.checked_add(1) == Some(*control_version)
            }
            (
                CodingCommand::RespondDecision { input },
                CodingResult::RespondDecision { receipt_id, .. },
            ) => answer_receipt(input) == *receipt_id,
            _ => false,
        }
    }
}

impl CodingOperatorAction {
    fn valid(&self) -> bool {
        let ids = match self {
            Self::Disable {} | Self::Enable {} => return true,
            Self::BeginDrain { request_ids } => request_ids,
            Self::CompleteDrain {
                request_ids,
                inventory,
            }
            | Self::Release {
                request_ids,
                inventory,
            } => {
                if inventory.token.is_nil() || !token(&inventory.inventory_ref) {
                    return false;
                }
                request_ids
            }
        };
        (1..=64).contains(&ids.len()) && ids.iter().all(|id| token(id))
    }

    fn matches(&self, outcome: &CodingOperatorOutcome) -> bool {
        use CodingOperatorOutcome as Outcome;
        matches!(
            (self, outcome),
            (Self::Disable {}, Outcome::Disabled {})
                | (Self::Enable {}, Outcome::Enabled {})
                | (Self::BeginDrain { .. }, Outcome::Draining { .. })
                | (Self::CompleteDrain { .. }, Outcome::Managed {})
                | (Self::Release { .. }, Outcome::Legacy {})
                | (_, Outcome::Blocked { .. })
        )
    }
}

fn answer_receipt(input: &CodingDecisionReply) -> String {
    let mut key = serde_json::json!(["agent.coding.answer", 1, input]);
    key.sort_all_objects();
    hex::encode(Sha256::digest(key.to_string()))
}
