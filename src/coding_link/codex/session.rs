use std::collections::{BTreeMap, BTreeSet};

use sha2::{Digest, Sha256};
use tokio::time::Instant;
use uuid::Uuid;

use super::binding::{self, Binding, Fault, Inspection, ThreadState, valid_identifier};
use super::evidence::*;
use super::record::{
    Event, Item, ItemEvent, ItemRow, Record, Response, ThreadMeta, TurnInfo, UserInputRequest,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Verb {
    Initialize,
    Open,
    Read,
    Turns,
    Items,
    Start,
    Steer,
    Answer,
}

#[derive(Clone)]
pub(super) enum Reply {
    Ack,
    Inspection(Inspection),
    Turn(TurnReceipt),
    Correction(Receipt),
}

struct Pending {
    id: String,
    verb: Verb,
    deadline: Instant,
    sent: bool,
}

pub(super) enum Input<'a> {
    None,
    Prompt {
        client_id: &'a str,
        text: &'a str,
    },
    Steer {
        turn_id: &'a str,
        client_id: &'a str,
        text: &'a str,
    },
    Answer {
        offer: &'a QuestionOffer,
        choice: &'a str,
    },
}

struct ExpectedInput {
    client_id: String,
    digest: [u8; 32],
}

impl ExpectedInput {
    fn new(client_id: &str, text: &str) -> Self {
        Self {
            client_id: client_id.to_owned(),
            digest: Sha256::digest(text).into(),
        }
    }

    fn matches(&self, item: &Item) -> bool {
        item.input().is_some_and(|(client, text)| {
            client == self.client_id && self.digest == <[u8; 32]>::from(Sha256::digest(text))
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Prompt,
    Correction,
    Agent,
    Other,
}

pub(super) struct Session {
    expected: Binding,
    thread_id: Option<String>,
    path: Option<String>,
    thread_started: bool,
    saw_idle_in_turn: bool,
    turn_id: Option<String>,
    early_turn: Option<String>,
    pending: Option<Pending>,
    reply: Option<Reply>,
    prompt: Option<ExpectedInput>,
    correction: Option<ExpectedInput>,
    offer: Option<QuestionOffer>,
    items: BTreeMap<String, (Kind, bool)>,
    history_outcome: Option<Outcome>,
    view: Snapshot,
}

impl Session {
    pub fn new(expected: Binding) -> Self {
        let mut view = Snapshot::default();
        let thread_id = expected.resume_target().map(|(id, _)| id.to_owned());
        if thread_id.is_some() {
            view.hold = Some(Hold::ReadOnly);
        }
        Self {
            expected,
            thread_id,
            path: None,
            thread_started: false,
            saw_idle_in_turn: false,
            turn_id: None,
            early_turn: None,
            pending: None,
            reply: None,
            prompt: None,
            correction: None,
            offer: None,
            items: BTreeMap::new(),
            history_outcome: None,
            view,
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        self.view
    }
    pub fn model(&self) -> &str {
        &self.expected.model
    }
    pub fn thread_id(&self) -> Option<&str> {
        self.thread_id.as_deref()
    }
    pub fn question_offer(&self) -> Option<&QuestionOffer> {
        if self.view.question == QuestionState::Offered && self.answerable() {
            self.offer.as_ref()
        } else {
            None
        }
    }
    fn answerable(&self) -> bool {
        self.view.fault.is_none()
            && self.view.hold.is_none()
            && self.view.failure.is_none()
            && self.view.phase == Phase::Turn
            && self.view.prompt.picked_up
            && self.view.thread
                == ThreadState::Active {
                    waiting_on_user_input: true,
                }
    }
    pub fn result(&self) -> Option<Result<Reply, Fault>> {
        self.view
            .fault
            .map(Err)
            .or_else(|| self.reply.clone().map(Ok))
    }
    pub fn poison(&mut self, fault: Fault) {
        self.view.fault.get_or_insert(fault);
        self.pending = None;
        self.offer = None;
        self.reply = None;
    }
    pub fn check_steer(&self, turn_id: &str, client_id: &str) -> Result<(), Fault> {
        if !self.view.can_correct() {
            return Err(self.view.fault.unwrap_or(Fault::NotEligible));
        }
        if self.turn_id.as_deref() != Some(turn_id) {
            return Err(Fault::Identity);
        }
        if self
            .prompt
            .as_ref()
            .is_some_and(|prompt| prompt.client_id == client_id)
        {
            return Err(Fault::InvalidInput);
        }
        Ok(())
    }

    pub fn begin(
        &mut self,
        verb: Verb,
        id: String,
        input: Input<'_>,
        deadline: Instant,
    ) -> Result<(), Fault> {
        if let Some(fault) = self.view.fault {
            return Err(fault);
        }
        if self.pending.is_some() {
            return Err(Fault::NotEligible);
        }
        if Instant::now() >= deadline {
            return Err(Fault::Deadline);
        }
        match (verb, input) {
            (Verb::Start, Input::Prompt { client_id, text }) => {
                if !self.view.can_start_turn() {
                    return Err(Fault::NotEligible);
                }
                self.prompt = Some(ExpectedInput::new(client_id, text));
                self.view.prompt.receipt = Some(Receipt::Unknown);
            }
            (
                Verb::Steer,
                Input::Steer {
                    turn_id,
                    client_id,
                    text,
                },
            ) => {
                self.check_steer(turn_id, client_id)?;
                self.correction = Some(ExpectedInput::new(client_id, text));
                self.view.correction.receipt = Some(Receipt::Unknown);
            }
            (Verb::Answer, Input::Answer { offer, choice }) => {
                let current = self.question_offer().ok_or(Fault::NotEligible)?;
                if current != offer {
                    return Err(Fault::Identity);
                }
                if !current.options.iter().any(|option| option.label == choice) {
                    return Err(Fault::InvalidInput);
                }
                self.view.question = QuestionState::Unconfirmed;
            }
            (Verb::Open, Input::None) if self.view.hold == Some(Hold::Unsupported) => {
                return Err(Fault::NotEligible);
            }
            (
                Verb::Initialize | Verb::Open | Verb::Read | Verb::Turns | Verb::Items,
                Input::None,
            ) => (),
            _ => return Err(Fault::Protocol),
        }
        self.pending = Some(Pending {
            id,
            verb,
            deadline,
            sent: false,
        });
        self.reply = None;
        Ok(())
    }

    // Recheck admission under the same lock as the nonblocking write poll. No
    // reply (including a resolution) counts before the terminating newline.
    pub fn writable(&self) -> Result<(), Fault> {
        if let Some(fault) = self.view.fault {
            return Err(fault);
        }
        let pending = self.pending.as_ref().ok_or(Fault::Protocol)?;
        if Instant::now() >= pending.deadline {
            return Err(Fault::Deadline);
        }
        let permitted = match pending.verb {
            Verb::Start => {
                self.view.hold.is_none()
                    && self.view.phase == Phase::Ready
                    && self.view.thread == ThreadState::Idle
            }
            Verb::Steer => {
                self.view.hold.is_none()
                    && self.view.phase == Phase::Turn
                    && self.view.thread
                        == ThreadState::Active {
                            waiting_on_user_input: false,
                        }
                    && matches!(
                        self.view.question,
                        QuestionState::Unseen | QuestionState::Resolved
                    )
            }
            Verb::Answer => self.answerable() && self.view.question == QuestionState::Unconfirmed,
            Verb::Open => self.view.hold.is_none() || self.view.hold == Some(Hold::ReadOnly),
            _ => true,
        };
        if permitted {
            Ok(())
        } else {
            Err(Fault::Interrupted)
        }
    }
    pub fn sent(&mut self) {
        if let Some(pending) = &mut self.pending {
            pending.sent = true;
        }
    }
    fn sent_verb(&self) -> Option<Verb> {
        self.pending.as_ref().filter(|p| p.sent).map(|p| p.verb)
    }
    fn take_pending(&mut self) -> Result<Pending, Fault> {
        let pending = self
            .pending
            .take()
            .filter(|p| p.sent)
            .ok_or(Fault::Protocol)?;
        if Instant::now() >= pending.deadline {
            return Err(Fault::Deadline);
        }
        Ok(pending)
    }
    fn note_hold(&mut self, hold: Hold) {
        self.view.hold.get_or_insert(hold);
    }
    fn fail(&mut self, failure: Failure) {
        self.view.failure.get_or_insert(failure);
        self.view.hold = Some(Hold::Failed);
    }
    pub fn ingest(&mut self, record: Result<Record, Fault>) -> bool {
        if self.view.fault.is_some() {
            return false;
        }
        let before = self.view;
        let had_reply = self.reply.is_some();
        if let Err(fault) = record.and_then(|record| self.receive(record)) {
            self.poison(fault);
        }
        before != self.view || had_reply != self.reply.is_some()
    }
    fn receive(&mut self, record: Record) -> Result<(), Fault> {
        match record {
            Record::Response { id, reply } => {
                let pending = self.take_pending()?;
                if pending.id != id {
                    return Err(Fault::Protocol);
                }
                self.reply = Some(self.response(pending.verb, reply)?);
            }
            Record::UserInput { id, request } => self.user_input(id, request)?,
            Record::UnsupportedRequest => {
                self.view.question = QuestionState::Unsupported;
                self.note_hold(Hold::UnsupportedRequest);
            }
            Record::Event(event) => self.event(*event)?,
        }
        Ok(())
    }
    fn response(&mut self, verb: Verb, reply: Result<Response, i64>) -> Result<Reply, Fault> {
        match (verb, reply) {
            (Verb::Initialize, Ok(Response::Initialized(init))) => {
                self.expected.verify_initialize(&init)?
            }
            (Verb::Open, Ok(Response::Opened(open))) => {
                let state = self.expected.verify_envelope(&open, self.thread_id())?;
                if state != ThreadState::Idle {
                    return Err(Fault::NotEligible);
                }
                self.bind_thread(open.thread)?;
                self.view.phase = Phase::Ready;
                self.view.thread = state;
            }
            (Verb::Read, Ok(Response::Read(read))) => {
                let thread = self
                    .expected
                    .verify_thread(&read.thread, self.thread_id())?;
                self.bind_thread(read.thread)?;
                self.status(thread);
                return Ok(Reply::Inspection(Inspection { thread }));
            }
            (Verb::Turns, Ok(Response::Turns { data, next_cursor })) if next_cursor.is_null() => {
                let (_, turn_id) = self.expected.resume_target().ok_or(Fault::Protocol)?;
                let [turn] = data.as_slice() else {
                    return Err(Fault::NotEligible);
                };
                if turn.id != turn_id || turn.root_turn_id != turn_id || !turn.items.is_empty() {
                    return Err(Fault::Identity);
                }
                self.history_outcome = Some(outcome(turn)?);
            }
            (Verb::Items, Ok(Response::Items { data, next_cursor })) if next_cursor.is_null() => {
                self.history(data)?
            }
            (Verb::Start, Ok(Response::Turn { turn })) => {
                validate_start(&turn)?;
                self.view.phase = match self.early_turn.take() {
                    Some(early) if early != turn.id => return Err(Fault::Protocol),
                    Some(_) => Phase::Turn,
                    None => Phase::Starting,
                };
                self.turn_id = Some(turn.id.clone());
                self.view.prompt.receipt = Some(Receipt::Accepted);
                return Ok(Reply::Turn(TurnReceipt {
                    receipt: Receipt::Accepted,
                    turn_id: Some(turn.id),
                }));
            }
            (Verb::Steer, Ok(Response::Steer { turn_id }))
                if self.turn_id.as_ref() == Some(&turn_id) && self.view.phase == Phase::Turn =>
            {
                self.view.correction.receipt = Some(Receipt::Accepted);
                return Ok(Reply::Correction(Receipt::Accepted));
            }
            (Verb::Start, Err(-32600))
                if self.early_turn.is_none() && self.view.thread == ThreadState::Idle =>
            {
                self.view.prompt.receipt = Some(Receipt::Rejected);
                return Ok(Reply::Turn(TurnReceipt {
                    receipt: Receipt::Rejected,
                    turn_id: None,
                }));
            }
            (Verb::Steer, Err(-32600))
                if self.view.phase == Phase::Turn && !self.view.correction.picked_up =>
            {
                self.view.correction.receipt = Some(Receipt::Rejected);
                self.correction = None;
                self.note_hold(Hold::Incomplete);
                return Ok(Reply::Correction(Receipt::Rejected));
            }
            (Verb::Start | Verb::Steer | Verb::Answer, _) => return Err(Fault::Protocol),
            (_, Err(_)) => return Err(Fault::Refused),
            _ => return Err(Fault::Protocol),
        }
        Ok(Reply::Ack)
    }
    fn history(&mut self, rows: Vec<ItemRow>) -> Result<(), Fault> {
        let (_, turn_id) = self.expected.resume_target().ok_or(Fault::Protocol)?;
        let mut users = Vec::new();
        let mut seen = BTreeSet::new();
        let mut agent_items = 0;
        if rows.len() > 8 {
            return Err(Fault::Protocol);
        }
        for row in &rows {
            let item = &row.item;
            if row.turn_id != turn_id
                || !valid_identifier(&item.id)
                || !seen.insert(item.id.clone())
                || item.failed()
            {
                return Err(Fault::Protocol);
            }
            match item.kind.as_str() {
                "userMessage" => users.push(item.input().ok_or(Fault::Protocol)?.0),
                "agentMessage" => agent_items += 1,
                _ => return Err(Fault::Identity),
            }
        }
        self.expected.verify_inputs(&users)?;
        self.view.history = Some(History {
            outcome: self.history_outcome.ok_or(Fault::Protocol)?,
            user_items: users.len(),
            agent_items,
        });
        Ok(())
    }

    fn bound_thread(&self, thread: &str) -> Result<(), Fault> {
        if self.thread_id() == Some(thread) {
            Ok(())
        } else {
            Err(Fault::Protocol)
        }
    }
    fn scope(&self, thread: &str, turn: &str) -> Result<(), Fault> {
        self.bound_thread(thread)?;
        if self.view.phase != Phase::Turn || self.turn_id.as_deref() != Some(turn) {
            return Err(Fault::Protocol);
        }
        Ok(())
    }
    fn bind_thread(&mut self, thread: ThreadMeta) -> Result<(), Fault> {
        if self.path.as_ref().is_some_and(|path| path != &thread.path) {
            return Err(Fault::Identity);
        }
        self.path = Some(thread.path);
        self.thread_id = Some(thread.id);
        Ok(())
    }
    fn status(&mut self, status: ThreadState) {
        // Idle during a turn is a one-way loss of steer eligibility, even if
        // a racing preflight later returns an older active snapshot.
        if self.view.phase == Phase::Turn && status == ThreadState::Idle {
            self.saw_idle_in_turn = true;
        }
        if self.saw_idle_in_turn && matches!(status, ThreadState::Active { .. }) {
            self.note_hold(Hold::Incomplete);
        }
        if self.view.phase == Phase::Ready
            && matches!(status, ThreadState::Active { .. })
            && self.sent_verb() != Some(Verb::Start)
        {
            self.note_hold(Hold::Incomplete);
        }
        if self.view.question == QuestionState::Offered
            && self.answerable()
            && status != self.view.thread
        {
            self.note_hold(Hold::Incomplete);
        }
        if status == ThreadState::SystemError {
            self.fail(Failure::Turn);
        }
        if matches!(self.view.phase, Phase::Settled { .. }) && status != ThreadState::Idle {
            self.note_hold(Hold::Incomplete);
        }
        self.view.thread = status;
    }
    fn event(&mut self, event: Event) -> Result<(), Fault> {
        match event {
            Event::RemoteControl { status } => {
                if status != "disabled" {
                    self.note_hold(Hold::Unsupported);
                }
            }
            Event::ThreadStarted { thread } => {
                if self.thread_started
                    || self.expected.resume_target().is_some()
                    || (self.sent_verb() != Some(Verb::Open) && self.view.phase != Phase::Ready)
                {
                    return Err(Fault::Protocol);
                }
                if self.expected.verify_thread(&thread, self.thread_id())? != ThreadState::Idle {
                    return Err(Fault::NotEligible);
                }
                self.bind_thread(thread)?;
                self.thread_started = true;
            }
            Event::ThreadSettings {
                thread_id,
                thread_settings,
            } => {
                self.bound_thread(&thread_id)?;
                self.expected.verify_settings(&thread_settings)?;
            }
            Event::Warning { thread_id, message } => {
                self.bound_thread(&thread_id)?;
                if !message.starts_with(&format!(
                    "Model metadata for `{}` not found. Defaulting to fallback metadata;",
                    self.expected.model
                )) {
                    self.note_hold(Hold::Unsupported);
                }
            }
            Event::ThreadStatus { thread_id, status } => {
                self.bound_thread(&thread_id)?;
                self.status(binding::status(&status)?);
            }
            Event::ReadState { thread_id } | Event::GoalCleared { thread_id } => {
                self.bound_thread(&thread_id)?
            }
            Event::RateLimits {} => (),
            Event::TurnStarted { thread_id, turn } => {
                self.bound_thread(&thread_id)?;
                validate_start(&turn)?;
                if self.view.phase == Phase::Starting && self.turn_id.as_ref() == Some(&turn.id) {
                    self.view.phase = Phase::Turn;
                } else if self.sent_verb() == Some(Verb::Start) && self.early_turn.is_none() {
                    self.early_turn = Some(turn.id);
                } else {
                    return Err(Fault::Protocol);
                }
            }
            Event::ItemStarted(event) => self.item(event, true)?,
            Event::ItemCompleted(event) => self.item(event, false)?,
            Event::AgentDelta {
                thread_id,
                turn_id,
                item_id,
            } => {
                self.scope(&thread_id, &turn_id)?;
                if self.items.get(&item_id) != Some(&(Kind::Agent, false)) {
                    return Err(Fault::Protocol);
                }
            }
            Event::Error {
                thread_id,
                turn_id,
                will_retry,
            } => {
                self.scope(&thread_id, &turn_id)?;
                if will_retry {
                    self.view.retry = Activity::Active;
                    self.note_hold(Hold::Retry);
                } else {
                    if self.view.retry == Activity::Active {
                        self.view.retry = Activity::Failed;
                    }
                    self.fail(Failure::Turn);
                }
            }
            Event::TurnCompleted { thread_id, turn } => {
                self.scope(&thread_id, &turn.id)?;
                self.settle(turn)?;
            }
            Event::RequestResolved {
                thread_id,
                request_id,
            } => {
                self.bound_thread(&thread_id)?;
                if self.view.phase != Phase::Turn
                    || self.view.question != QuestionState::Unconfirmed
                    || self.offer.as_ref().map(|offer| offer.request_id) != Some(request_id)
                    || self.take_pending()?.verb != Verb::Answer
                {
                    return Err(Fault::Protocol);
                }
                self.view.question = QuestionState::Resolved;
                self.reply = Some(Reply::Ack);
            }
        }
        Ok(())
    }
    fn item(&mut self, event: ItemEvent, started: bool) -> Result<(), Fault> {
        self.scope(&event.thread_id, &event.turn_id)?;
        let item = event.item;
        if !valid_identifier(&item.id)
            || self
                .offer
                .as_ref()
                .is_some_and(|offer| offer.item_id == item.id)
        {
            return Err(Fault::Protocol);
        }
        let kind = match item.kind.as_str() {
            "userMessage"
                if self
                    .prompt
                    .as_ref()
                    .is_some_and(|expected| expected.matches(&item)) =>
            {
                Kind::Prompt
            }
            "userMessage"
                if self
                    .correction
                    .as_ref()
                    .is_some_and(|expected| expected.matches(&item))
                    && (self.view.correction.receipt == Some(Receipt::Accepted)
                        || self.sent_verb() == Some(Verb::Steer)) =>
            {
                Kind::Correction
            }
            "userMessage" => return Err(Fault::Protocol),
            "agentMessage" => Kind::Agent,
            _ => Kind::Other,
        };
        if item.failed() {
            self.fail(Failure::Item);
        }
        if started {
            if self.items.len() >= 64
                || (matches!(kind, Kind::Prompt | Kind::Correction)
                    && self.items.values().any(|(seen, _)| *seen == kind))
                || self.items.insert(item.id, (kind, false)).is_some()
            {
                return Err(Fault::Protocol);
            }
        } else {
            if self.items.insert(item.id, (kind, true)) != Some((kind, false)) {
                return Err(Fault::Protocol);
            }
            match kind {
                Kind::Prompt => self.view.prompt.picked_up = true,
                Kind::Correction => self.view.correction.picked_up = true,
                _ => (),
            }
        }
        if kind == Kind::Other {
            self.note_hold(Hold::Child);
            self.view.child = if self.view.failure == Some(Failure::Item) {
                Activity::Failed
            } else if self
                .items
                .values()
                .any(|pair| *pair == (Kind::Other, false))
            {
                Activity::Active
            } else {
                Activity::Finished
            };
        }
        Ok(())
    }
    fn settle(&mut self, turn: TurnInfo) -> Result<(), Fault> {
        let outcome = outcome(&turn)?;
        match outcome {
            Outcome::Failed => self.fail(Failure::Turn),
            Outcome::Aborted => self.fail(Failure::Aborted),
            Outcome::Completed => (),
        }
        for item in turn.items {
            if item.failed() {
                self.fail(Failure::Item);
            }
            if item.kind != "agentMessage" || self.items.get(&item.id) != Some(&(Kind::Agent, true))
            {
                self.note_hold(Hold::Incomplete);
            }
        }
        if self.items.values().any(|(_, done)| !done)
            || !self.view.prompt.picked_up
            || self.view.correction.receipt.is_some()
                && (!self.view.correction.picked_up
                    || self.view.correction.receipt != Some(Receipt::Accepted))
            || !matches!(
                self.view.question,
                QuestionState::Unseen | QuestionState::Resolved
            )
        {
            self.note_hold(Hold::Incomplete);
        }
        self.view.phase = Phase::Settled { outcome };
        self.offer = None;
        self.prompt = None;
        self.correction = None;
        Ok(())
    }
    fn user_input(&mut self, id: u64, request: UserInputRequest) -> Result<(), Fault> {
        self.scope(&request.thread_id, &request.turn_id)?;
        if self.view.question != QuestionState::Unseen
            || !valid_identifier(&request.item_id)
            || self.items.contains_key(&request.item_id)
        {
            return Err(Fault::Protocol);
        }
        if let Some(offer) = make_offer(id, request) {
            self.offer = Some(offer);
            self.view.question = QuestionState::Offered;
        } else {
            self.view.question = QuestionState::Unsupported;
            self.note_hold(Hold::UnsupportedQuestion);
        }
        Ok(())
    }
}

fn validate_start(turn: &TurnInfo) -> Result<(), Fault> {
    if !valid_identifier(&turn.id)
        || turn.root_turn_id != turn.id
        || turn.status != "inProgress"
        || !turn.error.is_null()
        || !turn.items.is_empty()
    {
        return Err(Fault::Protocol);
    }
    Ok(())
}
fn outcome(turn: &TurnInfo) -> Result<Outcome, Fault> {
    if turn.root_turn_id != turn.id {
        return Err(Fault::Protocol);
    }
    match turn.status.as_str() {
        "completed" if turn.error.is_null() => Ok(Outcome::Completed),
        "completed" | "failed" => Ok(Outcome::Failed),
        "interrupted" => Ok(Outcome::Aborted),
        _ => Err(Fault::Protocol),
    }
}

fn make_offer(id: u64, request: UserInputRequest) -> Option<QuestionOffer> {
    let [question] = request.questions.as_slice() else {
        return None;
    };
    if !request.is_blocking
        || !request.auto_resolution_ms.is_null()
        || question.is_secret
        || !valid_identifier(&question.id)
        || question.header.len() > 256
        || question.question.trim().is_empty()
        || question.question.len() > 4096
    {
        return None;
    }
    let options = question.options.as_ref()?;
    let mut seen = BTreeSet::new();
    if options.is_empty()
        || options.len() > 16
        || options.iter().any(|option| {
            option.label.trim().is_empty()
                || option.label.trim() != option.label
                || option.label.chars().any(char::is_control)
                || option.label.len() > 256
                || option.description.len() > 1024
                || !seen.insert(&option.label)
        })
    {
        return None;
    }
    Some(QuestionOffer {
        key: Uuid::new_v4(),
        request_id: id,
        item_id: request.item_id,
        id: question.id.clone(),
        header: question.header.clone(),
        question: question.question.clone(),
        is_other: question.is_other,
        options: options
            .iter()
            .map(|option| QuestionOption {
                label: option.label.clone(),
                description: option.description.clone(),
            })
            .collect(),
    })
}
