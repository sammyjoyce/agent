use std::path::Path;

use sha2::{Digest, Sha256};
use tokio::time::Instant;

use super::binding::{Binding, Fault, Inspection, Open};
use super::record::{Data, Disposition, Message, Record, Request, ToolResult, Verb};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Receipt {
    Accepted,
    Queued,
    Handled,
    Rejected,
    Unknown,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Delivery {
    pub receipt: Option<Receipt>,
    pub picked_up: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Queue {
    #[default]
    Unseen,
    Steering,
    FollowUp,
    Removed,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Idle,
    Started,
    Turn,
    BetweenTurns,
    AgentEnded,
    Settled {
        aborted: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hold {
    ReadOnly,
    UnsupportedQuestion,
    Child,
    Retry,
    Compaction,
    Failed,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Assistant,
    Aborted,
    Tool,
    Extension,
    Retry,
    Compaction,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Activity {
    #[default]
    Unseen,
    Active,
    Finished,
    Failed,
}

/// Cumulative native evidence, not proof of child exit or business success.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Snapshot {
    pub prompt: Delivery,
    pub correction: Delivery,
    pub queue: Queue,
    pub phase: Phase,
    pub workspace_edit: Activity,
    pub retry: Activity,
    pub compaction: Activity,
    pub failure: Option<Failure>,
    pub hold: Option<Hold>,
    pub fault: Option<Fault>,
}

impl Snapshot {
    pub fn can_correct(self) -> bool {
        self.fault.is_none()
            && self.hold.is_none()
            && self.phase == Phase::Turn
            && self.workspace_edit != Activity::Active
            && self.prompt.receipt == Some(Receipt::Accepted)
            && self.prompt.picked_up
            && self.correction.receipt.is_none()
    }
}

struct Pending {
    id: String,
    verb: Verb,
    deadline: Instant,
}

#[derive(Clone, Copy)]
pub(super) enum Reply {
    State(Inspection),
    Input(Receipt),
}

pub(super) struct Session {
    expected: Binding,
    edit_call: Option<String>,
    pending: Option<Pending>,
    reply: Option<Reply>,
    input: Option<(Verb, [u8; 32])>,
    view: Snapshot,
    turn: u64,
    inspected_turn: u64,
}

impl Session {
    pub fn new(expected: Binding, child_cwd: &Path) -> Result<Self, Fault> {
        expected.validate(child_cwd)?;
        let mut view = Snapshot::default();
        if matches!(expected.open, Open::Observe { .. }) {
            view.hold = Some(Hold::ReadOnly);
        }
        Ok(Self {
            expected,
            turn: 0,
            inspected_turn: 0,
            edit_call: None,
            pending: None,
            reply: None,
            input: None,
            view,
        })
    }

    pub fn snapshot(&self) -> Snapshot {
        self.view
    }

    pub fn file(&self) -> Option<&str> {
        self.expected.file()
    }

    pub fn verify_initial(&self, state: Inspection) -> Result<(), Fault> {
        if let Some(fault) = self.view.fault {
            return Err(fault);
        }
        self.expected.verify_initial(state)
    }

    pub fn eligible(&self, verb: Verb) -> Result<(), Fault> {
        if let Some(fault) = self.view.fault {
            return Err(fault);
        }
        let allowed = match verb {
            Verb::GetState => true,
            Verb::Prompt => {
                self.view.hold.is_none()
                    && self.view.phase == Phase::Idle
                    && self.view.prompt.receipt.is_none()
            }
            Verb::Steer | Verb::FollowUp => self.view.can_correct(),
        };
        allowed.then_some(()).ok_or(Fault::NotEligible)
    }

    pub fn begin(&mut self, request: &Request<'_>, deadline: Instant) -> Result<(), Fault> {
        self.eligible(request.verb)?;
        if let Some(text) = request.message {
            let Some(Reply::State(state)) = self.reply else {
                return Err(Fault::NotEligible);
            };
            let prompt = request.verb == Verb::Prompt;
            if self.turn != self.inspected_turn
                || state.compacting
                || state.pending != 0
                || state.streaming == prompt
                || (state.messages == 0) != prompt
            {
                return Err(Fault::NotEligible);
            }
            self.input = Some((request.verb, Sha256::digest(text).into()));
            self.delivery(request.verb).receipt = Some(Receipt::Unknown);
        } else {
            self.inspected_turn = self.turn;
        }
        self.pending = Some(Pending {
            id: request.id.to_owned(),
            verb: request.verb,
            deadline,
        });
        self.reply = None;
        Ok(())
    }

    pub fn interrupted(&self, verb: Verb) -> bool {
        if self.view.fault.is_some() {
            return true;
        }
        match verb {
            Verb::GetState => false,
            Verb::Prompt => self.view.hold.is_some() || self.view.phase != Phase::Idle,
            Verb::Steer | Verb::FollowUp => {
                self.turn != self.inspected_turn
                    || self.view.hold.is_some()
                    || self.view.workspace_edit == Activity::Active
                    || self.view.phase != Phase::Turn
            }
        }
    }

    pub fn poison(&mut self, fault: Fault) {
        self.view.fault.get_or_insert(fault);
        self.pending = None;
    }

    pub fn result(&self) -> Option<Result<Reply, Fault>> {
        self.reply.map(Ok).or_else(|| self.view.fault.map(Err))
    }

    fn delivery(&mut self, verb: Verb) -> &mut Delivery {
        if verb == Verb::Prompt {
            &mut self.view.prompt
        } else {
            &mut self.view.correction
        }
    }

    fn response(&mut self, id: String, command: Verb, data: Option<Data>) -> Result<(), Fault> {
        let pending = self.pending.take().ok_or(Fault::Protocol)?;
        if pending.id != id || pending.verb != command {
            return Err(Fault::Protocol);
        }
        if Instant::now() >= pending.deadline {
            return Err(Fault::Deadline);
        }
        let receipt = match (command, data) {
            (Verb::GetState, Some(Data::State(state))) => {
                self.reply = Some(Reply::State(self.expected.inspect(state)?));
                return Ok(());
            }
            (Verb::GetState, None) => return Err(Fault::InspectionRejected),
            (Verb::GetState, _) | (_, Some(Data::State(_))) => return Err(Fault::Protocol),
            (_, None) => Receipt::Rejected,
            (_, Some(Data::Input { disposition })) => match disposition {
                Disposition::Started if command == Verb::Prompt => Receipt::Accepted,
                Disposition::Started => return Err(Fault::Protocol),
                Disposition::Handled => Receipt::Handled,
                Disposition::Queued => Receipt::Queued,
            },
        };
        if matches!(receipt, Receipt::Rejected | Receipt::Handled)
            && (self.delivery(command).picked_up || self.view.queue != Queue::Unseen)
        {
            return Err(Fault::Protocol);
        }
        self.delivery(command).receipt = Some(receipt);
        self.reply = Some(Reply::Input(receipt));
        Ok(())
    }

    fn matches_input(&self, text: &str) -> Result<Verb, Fault> {
        let (verb, digest) = self.input.ok_or(Fault::Protocol)?;
        if digest != <[u8; 32]>::from(Sha256::digest(text)) {
            return Err(Fault::Protocol);
        }
        Ok(verb)
    }

    fn queue(&mut self, steering: &[String], follow_up: &[String]) -> Result<(), Fault> {
        self.view.queue = match (self.view.queue, steering, follow_up) {
            (Queue::Unseen, [text], []) if self.matches_input(text)? == Verb::Steer => {
                Queue::Steering
            }
            (Queue::Unseen, [], [text]) if self.matches_input(text)? == Verb::FollowUp => {
                Queue::FollowUp
            }
            (Queue::Steering | Queue::FollowUp, [], []) => Queue::Removed,
            _ => return Err(Fault::Protocol),
        };
        Ok(())
    }

    fn pickup(&mut self, text: &str) -> Result<(), Fault> {
        let verb = self.matches_input(text)?;
        if self.view.phase != Phase::Turn
            || (verb != Verb::Prompt && self.view.queue != Queue::Removed)
        {
            return Err(Fault::Protocol);
        }
        let delivery = self.delivery(verb);
        if delivery.picked_up
            || matches!(delivery.receipt, Some(Receipt::Handled | Receipt::Rejected))
        {
            return Err(Fault::Protocol);
        }
        delivery.picked_up = true;
        Ok(())
    }

    fn fail(&mut self, failure: Failure) {
        self.view.failure.get_or_insert(failure);
        self.view.hold.get_or_insert(Hold::Failed);
    }

    fn tool_result(&mut self, result: &ToolResult) {
        if result.tool_name != "workspace_edit" {
            self.view.hold.get_or_insert(Hold::Child);
        }
        if result.is_error {
            self.fail(Failure::Tool);
        }
    }

    fn retry(&mut self, activity: Activity) {
        self.view.hold.get_or_insert(Hold::Retry);
        self.view.retry = activity;
        if activity == Activity::Failed {
            self.fail(Failure::Retry);
        }
    }

    fn check_message(&mut self, message: &Message) -> Result<(), Fault> {
        match message {
            Message::Assistant { stop_reason } => match stop_reason.as_str() {
                "stop" | "toolUse" => (),
                "deferred" => {
                    self.view.hold.get_or_insert(Hold::Child);
                }
                "aborted" => self.fail(Failure::Aborted),
                "length" | "error" => self.fail(Failure::Assistant),
                _ => return Err(Fault::Protocol),
            },
            Message::ToolResult(result) => self.tool_result(result),
            Message::System | Message::User { .. } => (),
        }
        Ok(())
    }

    pub fn ingest(&mut self, record: Result<Record, Fault>) -> bool {
        if self.view.fault.is_some() {
            return false;
        }
        let before = self.view;
        let response = matches!(record, Ok(Record::Response { .. }));
        if let Err(fault) = record.and_then(|record| self.receive(record)) {
            self.poison(fault);
        }
        response || before != self.view
    }

    fn receive(&mut self, record: Record) -> Result<(), Fault> {
        match record {
            Record::Response {
                id,
                command,
                success,
                data,
                error,
            } => {
                if success != data.is_some() || success == error.is_some() {
                    return Err(Fault::Protocol);
                }
                self.response(id, command, data)?;
            }
            Record::AgentStart
                if matches!(self.view.phase, Phase::Idle | Phase::AgentEnded)
                    && matches!(
                        self.view.prompt.receipt,
                        Some(Receipt::Accepted | Receipt::Unknown | Receipt::Queued)
                    ) =>
            {
                self.view.phase = Phase::Started
            }
            Record::TurnStart
                if matches!(self.view.phase, Phase::Started | Phase::BetweenTurns) =>
            {
                self.turn = self.turn.checked_add(1).ok_or(Fault::Protocol)?;
                self.view.phase = Phase::Turn;
            }
            Record::MessageEnd { message } => {
                self.check_message(&message)?;
                if let Message::User { content } = message {
                    self.pickup(content.as_str())?;
                }
            }
            Record::TurnEnd {
                message,
                tool_results,
            } if self.view.phase == Phase::Turn => {
                self.check_message(&message)?;
                for result in tool_results {
                    self.tool_result(&result);
                }
                self.view.phase = Phase::BetweenTurns;
            }
            Record::AgentEnd {
                messages,
                will_retry,
            } if matches!(
                self.view.phase,
                Phase::Started | Phase::Turn | Phase::BetweenTurns
            ) =>
            {
                let ended_on_stop = matches!(messages.last(), Some(Message::Assistant { stop_reason }) if stop_reason == "stop");
                for message in messages {
                    self.check_message(&message)?;
                }
                if will_retry {
                    self.retry(Activity::Active);
                } else if !ended_on_stop || self.view.phase != Phase::BetweenTurns {
                    self.view.hold.get_or_insert(Hold::Incomplete);
                }
                self.view.phase = Phase::AgentEnded;
            }
            Record::AgentSettled { aborted } if self.view.phase == Phase::AgentEnded => {
                if aborted {
                    self.fail(Failure::Aborted);
                }
                if self.view.workspace_edit == Activity::Active
                    || !self.view.prompt.picked_up
                    || (matches!(
                        self.view.correction.receipt,
                        Some(Receipt::Queued | Receipt::Unknown)
                    ) && !self.view.correction.picked_up)
                {
                    self.view.hold.get_or_insert(Hold::Incomplete);
                }
                self.view.phase = Phase::Settled { aborted };
            }
            Record::QueueUpdate {
                steering,
                follow_up,
            } => self.queue(&steering, &follow_up)?,
            Record::MessageUpdate {
                assistant_message_event,
            } => match assistant_message_event.kind.as_str() {
                "error" => self.fail(Failure::Assistant),
                "toolcall_start" | "toolcall_delta" | "toolcall_end" | "start" | "done"
                | "text_start" | "text_delta" | "text_end" | "thinking_start"
                | "thinking_delta" | "thinking_end" => (),
                _ => return Err(Fault::Protocol),
            },
            Record::ToolExecutionStart {
                tool_name,
                tool_call_id,
            } => {
                if tool_name != "workspace_edit" {
                    self.view.hold.get_or_insert(Hold::Child);
                } else if self.view.phase != Phase::Turn
                    || self.edit_call.is_some()
                    || tool_call_id.is_empty()
                {
                    return Err(Fault::Protocol);
                } else {
                    self.edit_call = Some(tool_call_id);
                    self.view.workspace_edit = Activity::Active;
                }
            }
            Record::ToolExecutionUpdate {
                tool_name,
                tool_call_id,
            } => {
                if tool_name != "workspace_edit" || self.edit_call.as_ref() != Some(&tool_call_id) {
                    self.view.hold.get_or_insert(Hold::Child);
                }
            }
            Record::ToolExecutionEnd {
                tool_name,
                tool_call_id,
                is_error,
            } => {
                if tool_name == "workspace_edit" && self.edit_call.as_ref() == Some(&tool_call_id) {
                    self.edit_call = None;
                    self.view.workspace_edit = if is_error {
                        Activity::Failed
                    } else {
                        Activity::Finished
                    };
                } else {
                    self.view.hold.get_or_insert(Hold::Child);
                }
                if is_error {
                    self.fail(Failure::Tool);
                }
            }
            Record::BashExecutionUpdate => {
                self.view.hold.get_or_insert(Hold::Child);
            }
            Record::AutoRetryStart
            | Record::SummarizationRetryScheduled
            | Record::SummarizationRetryAttemptStart => self.retry(Activity::Active),
            Record::AutoRetryEnd { success: false } => self.retry(Activity::Failed),
            Record::AutoRetryEnd { success: true } | Record::SummarizationRetryFinished => {
                self.retry(Activity::Finished)
            }
            Record::CompactionStart => {
                self.view.hold.get_or_insert(Hold::Compaction);
                self.view.compaction = Activity::Active;
            }
            Record::CompactionEnd {
                aborted,
                will_retry,
                error_message,
            } => {
                self.view.hold.get_or_insert(Hold::Compaction);
                self.view.compaction = if aborted || error_message.is_some() {
                    self.fail(Failure::Compaction);
                    Activity::Failed
                } else {
                    Activity::Finished
                };
                if will_retry {
                    self.retry(Activity::Active);
                }
            }
            Record::ExtensionUiRequest { method } => match method.as_str() {
                "select" | "confirm" | "input" | "editor" => {
                    self.view.hold = Some(Hold::UnsupportedQuestion)
                }
                "notify" | "setStatus" | "setWidget" | "setTitle" | "set_editor_text" => (),
                _ => return Err(Fault::Protocol),
            },
            Record::ExtensionError => self.fail(Failure::Extension),
            Record::MessageStart | Record::SessionInfoChanged => (),
            _ => return Err(Fault::Protocol),
        }
        Ok(())
    }
}
