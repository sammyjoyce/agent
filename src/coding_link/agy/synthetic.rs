use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{DuplexStream, ReadHalf, WriteHalf, split};
use tokio::time::Instant;
use uuid::Uuid;

use super::wire::{Frame, Pipe, Reply, Version};
use super::{AgyAcp, Delivery, EXECUTABLE_SHA256, Fault};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    session_id: String,
    modes: Modes,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Modes {
    current_mode_id: String,
    available_modes: Vec<Mode>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mode {
    id: String,
    name: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
enum Id {
    Number(u64),
    String(String),
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    AllowOnce,
    RejectOnce,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct OptionSpec {
    pub option_id: String,
    pub name: String,
    pub kind: Kind,
}

#[derive(PartialEq, Eq, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolRef {
    tool_call_id: String,
    title: String,
}

#[derive(PartialEq, Eq, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Offer {
    session_id: String,
    tool_call: ToolRef,
    options: Vec<OptionSpec>,
}

#[derive(PartialEq, Eq, Clone)]
pub(super) struct Question {
    scope: Uuid,
    request: Id,
    offer: Offer,
    expires: Instant,
}

impl Question {
    pub fn tool(&self) -> (&str, &str) {
        let tool = &self.offer.tool_call;
        (&tool.tool_call_id, &tool.title)
    }

    pub fn options(&self) -> &[OptionSpec] {
        &self.offer.options
    }
}

pub(super) enum Decision<'a> {
    Select(&'a OptionSpec),
    Cancel,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stop {
    EndTurn,
    Cancelled,
    Refusal,
    MaxTokens,
    MaxTurnRequests,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Terminal {
    stop_reason: Stop,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Pending,
    InProgress,
    Completed,
    Failed,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ToolKind {
    Other,
    Execute,
}

#[derive(Deserialize)]
#[serde(tag = "status", deny_unknown_fields)]
enum Background {
    #[serde(rename = "WAITING")]
    Waiting,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Content {
    Text { text: String },
}

#[derive(Deserialize)]
#[serde(
    tag = "sessionUpdate",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    ToolCall {
        tool_call_id: String,
        title: String,
        kind: ToolKind,
        status: Status,
    },
    ToolCallUpdate {
        tool_call_id: String,
        status: Status,
        raw_output: Option<Background>,
    },
    AgentMessageChunk {
        content: Content,
    },
    CurrentModeUpdate {
        current_mode_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Notification {
    session_id: String,
    update: Change,
}

#[derive(Deserialize)]
enum RequestMethod {
    #[serde(rename = "session/request_permission")]
    Permission,
}

#[derive(Deserialize)]
enum UpdateMethod {
    #[serde(rename = "session/update")]
    Update,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Event {
    Terminal(Frame<Terminal>),
    Request {
        #[serde(rename = "jsonrpc")]
        _version: Version,
        #[serde(rename = "method")]
        _method: RequestMethod,
        id: Id,
        #[serde(deserialize_with = "super::wire::object")]
        params: Offer,
    },
    Notification {
        #[serde(rename = "jsonrpc")]
        _version: Version,
        #[serde(rename = "method")]
        _method: UpdateMethod,
        #[serde(deserialize_with = "super::wire::object")]
        params: Notification,
    },
}

struct Tool {
    title: String,
    status: Status,
    requested: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct Evidence {
    pub prompt: Delivery,
    pub answer: Delivery,
    pub cancel: Delivery,
    pub stop: Option<Stop>,
    pub denied: bool,
    pub failed_tool: bool,
    pub background_unverified: bool,
    pub active_tools: usize,
    pub message_seen: bool,
    pub remote_error: bool,
    pub eof: bool,
    pub fault: Option<Fault>,
}

impl Evidence {
    pub fn clean_terminal(self) -> bool {
        self.fault.is_none()
            && self.eof
            && self.stop == Some(Stop::EndTurn)
            && self.cancel == Delivery::NotSent
            && !self.denied
            && !self.failed_tool
            && !self.background_unverified
            && self.active_tools == 0
    }
}

pub(super) struct Turn {
    pipe: Pipe<ReadHalf<DuplexStream>, WriteHalf<DuplexStream>>,
    session: String,
    prompt: u64,
    scope: Uuid,
    pending: Option<Question>,
    requests: Vec<Id>,
    tools: BTreeMap<String, Tool>,
    evidence: Evidence,
}

fn identifier(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b))
}

fn label(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

impl Turn {
    pub async fn start(
        stream: DuplexStream,
        expected: &str,
        input: &str,
        deadline: Instant,
    ) -> Result<Self, Fault> {
        if !identifier(expected)
            || input.len() > 8192
            || input.trim().is_empty()
            || input.trim_start().starts_with('/')
        {
            return Err(Fault::NotEligible);
        }
        let cwd = Path::new("/fixture");
        let (read, write) = split(stream);
        let mut acp = AgyAcp::bind(write, read, cwd, cwd, EXECUTABLE_SHA256, deadline)?;
        acp.initialize().await?;
        let mut pipe = acp.pipe;
        let Reply::Success(session) = pipe
            .call::<Session>(
                "session/new",
                json!({"cwd":cwd,"mcpServers":[]}),
                &mut acp.view.new_session,
            )
            .await?
        else {
            return Err(Fault::Remote);
        };
        if session.session_id != expected
            || session.modes.current_mode_id != "plan"
            || !matches!(session.modes.available_modes.as_slice(), [mode] if mode.id == "plan" && mode.name == "Plan")
        {
            return Err(Fault::Identity);
        }
        let mut evidence = Evidence::default();
        let prompt = pipe
            .request(
                "session/prompt",
                json!({"sessionId":expected,"prompt":[{"type":"text","text":input}]}),
                &mut evidence.prompt,
            )
            .await?;
        Ok(Self {
            pipe,
            session: session.session_id,
            prompt,
            scope: Uuid::new_v4(),
            pending: None,
            requests: Vec::new(),
            tools: BTreeMap::new(),
            evidence,
        })
    }

    pub fn evidence(&self) -> Evidence {
        Evidence {
            fault: self.pipe.fault(),
            ..self.evidence
        }
    }

    pub fn question(&self) -> Option<Question> {
        self.pending
            .clone()
            .filter(|q| self.pipe.fault().is_none() && q.expires > Instant::now())
    }

    pub async fn answer(
        &mut self,
        question: &Question,
        decision: Decision<'_>,
        authorized_until: Instant,
    ) -> Result<(), Fault> {
        if self.pending.as_ref() != Some(question)
            || self.question().is_none()
            || authorized_until <= Instant::now()
        {
            return Err(Fault::NotEligible);
        }
        let (outcome, denied) = match decision {
            Decision::Cancel => (json!({"outcome":"cancelled"}), true),
            Decision::Select(option) if question.options().contains(option) => (
                json!({"outcome":"selected","optionId":option.option_id}),
                option.kind == Kind::RejectOnce,
            ),
            Decision::Select(_) => return Err(Fault::NotEligible),
        };
        self.pending = None;
        self.pipe
            .send(
                json!({"jsonrpc":"2.0","id":question.request,"result":{"outcome":outcome}}),
                &mut self.evidence.answer,
                authorized_until.min(question.expires),
            )
            .await?;
        self.evidence.denied |= denied;
        Ok(())
    }

    pub async fn cancel(&mut self, authorized_until: Instant) -> Result<(), Fault> {
        if self.evidence.prompt != Delivery::MaybeDelivered
            || self.evidence.cancel != Delivery::NotSent
        {
            return Err(Fault::NotEligible);
        }
        self.pending = None;
        let cancel =
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.session}});
        self.pipe
            .send(cancel, &mut self.evidence.cancel, authorized_until)
            .await
    }

    pub async fn advance(&mut self) -> Result<(), Fault> {
        if self.evidence.eof {
            return Err(Fault::NotEligible);
        }
        let event = self.pipe.read::<Event>().await?;
        self.ingest(event).map_err(|fault| self.pipe.fail(fault))
    }

    fn ingest(&mut self, event: Option<Event>) -> Result<(), Fault> {
        if self.evidence.prompt == Delivery::Replied {
            if event.is_some() {
                return Err(Fault::Protocol);
            }
            self.evidence.eof = true;
            return Ok(());
        }
        match event.ok_or(Fault::Closed)? {
            Event::Terminal(Frame::Success { id, result, .. }) if id == self.prompt => {
                self.evidence.prompt = Delivery::Replied;
                self.evidence.stop = Some(result.stop_reason);
                self.pending = None;
                Ok(())
            }
            Event::Terminal(Frame::Error { id, .. }) if id == self.prompt => {
                self.evidence.prompt = Delivery::Replied;
                self.evidence.remote_error = true;
                self.pending = None;
                Ok(())
            }
            Event::Terminal(_) => Err(Fault::Protocol),
            Event::Request { id, params, .. } => self.offer(id, params),
            Event::Notification { params, .. } if params.session_id == self.session => {
                self.update(params.update)
            }
            Event::Notification { .. } => Err(Fault::Identity),
        }
    }

    fn offer(&mut self, request: Id, offer: Offer) -> Result<(), Fault> {
        if offer.session_id != self.session
            || self.pending.is_some()
            || self.requests.contains(&request)
            || self.evidence.cancel != Delivery::NotSent
            || self.evidence.denied
            || self.evidence.failed_tool
            || self.evidence.background_unverified
            || matches!(&request, Id::String(s) if !identifier(s))
            || matches!(&request, Id::Number(n) if *n >= (1 << 53))
            || !(1..=8).contains(&offer.options.len())
        {
            return Err(Fault::Protocol);
        }
        for (i, option) in offer.options.iter().enumerate() {
            if !identifier(&option.option_id)
                || !label(&option.name)
                || offer.options[..i]
                    .iter()
                    .any(|other| other.option_id == option.option_id || other.name == option.name)
            {
                return Err(Fault::Protocol);
            }
        }
        let tool = self
            .tools
            .get_mut(&offer.tool_call.tool_call_id)
            .ok_or(Fault::Protocol)?;
        if tool.status != Status::Pending || tool.requested || tool.title != offer.tool_call.title {
            return Err(Fault::Protocol);
        }
        tool.requested = true;
        self.requests.push(request.clone());
        self.pending = Some(Question {
            scope: self.scope,
            request,
            offer,
            expires: self
                .pipe
                .deadline()
                .min(Instant::now() + Duration::from_secs(10)),
        });
        Ok(())
    }

    fn update(&mut self, update: Change) -> Result<(), Fault> {
        match update {
            Change::CurrentModeUpdate { current_mode_id } if current_mode_id != "plan" => {
                return Err(Fault::Identity);
            }
            Change::CurrentModeUpdate { .. } => (),
            Change::AgentMessageChunk {
                content: Content::Text { text },
            } => self.evidence.message_seen |= !text.is_empty(),
            Change::ToolCall {
                tool_call_id,
                title,
                kind,
                status,
            } => {
                if self.tools.len() >= 32 {
                    return Err(Fault::ToolLimit);
                }
                if self.pending.is_some()
                    || !identifier(&tool_call_id)
                    || !label(&title)
                    || self.tools.contains_key(&tool_call_id)
                    || !matches!(status, Status::Pending | Status::InProgress)
                {
                    return Err(Fault::Protocol);
                }

                self.evidence.background_unverified |= matches!(kind, ToolKind::Execute);
                self.evidence.active_tools += 1;
                self.tools.insert(
                    tool_call_id,
                    Tool {
                        title,
                        status,
                        requested: false,
                    },
                );
            }
            Change::ToolCallUpdate {
                tool_call_id,
                status,
                raw_output,
            } => {
                let tool = self.tools.get_mut(&tool_call_id).ok_or(Fault::Protocol)?;
                if self.pending.is_some()
                    || matches!(tool.status, Status::Completed | Status::Failed)
                    || status == Status::Pending
                    || status == tool.status
                {
                    return Err(Fault::Protocol);
                }
                self.evidence.background_unverified |= raw_output.is_some();
                self.evidence.failed_tool |= status == Status::Failed;
                if matches!(status, Status::Completed | Status::Failed) {
                    self.evidence.active_tools -= 1;
                }
                tool.status = status;
            }
        }
        Ok(())
    }
}
