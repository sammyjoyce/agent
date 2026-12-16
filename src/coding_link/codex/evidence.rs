use super::{Fault, ThreadState};
use std::fmt;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Receipt {
    Accepted,
    Rejected,
    Unknown,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Delivery {
    pub receipt: Option<Receipt>,
    pub picked_up: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Connecting,
    Ready,
    Starting,
    Turn,
    Settled {
        outcome: Outcome,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Failed,
    Aborted,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum QuestionState {
    #[default]
    Unseen,
    Offered,
    Unsupported,
    /// The answer may have crossed the pipe. No resolution has been observed.
    Unconfirmed,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Turn,
    Aborted,
    Item,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hold {
    ReadOnly,
    Unsupported,
    UnsupportedQuestion,
    UnsupportedRequest,
    Child,
    Retry,
    Failed,
    Incomplete,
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
    pub phase: Phase,
    pub thread: ThreadState,
    pub prompt: Delivery,
    pub correction: Delivery,
    pub question: QuestionState,
    pub history: Option<History>,
    pub child: Activity,
    pub retry: Activity,
    pub failure: Option<Failure>,
    pub hold: Option<Hold>,
    pub fault: Option<Fault>,
}

impl Snapshot {
    pub fn can_start_turn(self) -> bool {
        self.fault.is_none()
            && self.hold.is_none()
            && self.failure.is_none()
            && self.phase == Phase::Ready
            && self.thread == ThreadState::Idle
            && self.prompt.receipt.is_none()
            && self.correction.receipt.is_none()
            && matches!(
                self.question,
                QuestionState::Unseen | QuestionState::Resolved
            )
            && self.child == Activity::Unseen
    }

    pub fn can_correct(self) -> bool {
        self.fault.is_none()
            && self.hold.is_none()
            && self.failure.is_none()
            && self.phase == Phase::Turn
            && matches!(
                self.thread,
                ThreadState::Active {
                    waiting_on_user_input: false,
                }
            )
            && self.prompt.receipt == Some(Receipt::Accepted)
            && self.prompt.picked_up
            && self.correction.receipt.is_none()
            && matches!(
                self.question,
                QuestionState::Unseen | QuestionState::Resolved
            )
            && self.child == Activity::Unseen
    }

    pub fn succeeded(self) -> bool {
        self.fault.is_none()
            && self.hold.is_none()
            && self.failure.is_none()
            && self.thread == ThreadState::Idle
            && matches!(
                self.phase,
                Phase::Settled {
                    outcome: Outcome::Completed,
                }
            )
            && self.prompt.receipt == Some(Receipt::Accepted)
            && self.prompt.picked_up
            && match self.correction.receipt {
                None => true,
                Some(Receipt::Accepted) => self.correction.picked_up,
                Some(Receipt::Rejected | Receipt::Unknown) => false,
            }
            && !matches!(
                self.question,
                QuestionState::Offered | QuestionState::Unsupported | QuestionState::Unconfirmed
            )
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct QuestionOffer {
    pub id: String,
    pub header: String,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub is_other: bool,
    pub(super) key: Uuid,
    pub(super) request_id: u64,
    pub(super) item_id: String,
}

#[derive(Clone, PartialEq, Eq)]
pub struct QuestionOption {
    pub label: String,
    pub description: String,
}

impl fmt::Debug for QuestionOffer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QuestionOffer")
            .field("redacted", &true)
            .finish()
    }
}

impl fmt::Debug for QuestionOption {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("QuestionOption")
            .field("redacted", &true)
            .finish()
    }
}

/// One exact, fully paginated native turn on a resumed, input-disabled connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct History {
    pub outcome: Outcome,
    pub user_items: usize,
    pub agent_items: usize,
}

#[derive(Clone, PartialEq, Eq)]
pub struct TurnReceipt {
    pub receipt: Receipt,
    pub turn_id: Option<String>,
}

impl fmt::Debug for TurnReceipt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TurnReceipt")
            .field("receipt", &self.receipt)
            .field("turn_id", &self.turn_id.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Resolved,
}
