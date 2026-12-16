//! Experimental stdio subset. Deserialize only evidence we use; don't keep message
//! deltas, server diagnostics, developer instructions or request bodies in state.
use serde::{Deserialize, de::IgnoredAny};
use serde_json::Value;

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Frame {
    Response {
        id: String,
        result: Response,
    },
    Refused {
        id: String,
        error: RpcError,
    },
    Request {
        id: u64,
        method: String,
        params: IgnoredAny,
    },
    Notification {
        #[serde(rename = "method")]
        _method: String,
        #[serde(rename = "params")]
        _params: IgnoredAny,
        #[serde(rename = "emittedAtMs")]
        _timestamp: Option<u64>,
    },
}

#[derive(Deserialize)]
struct RpcError {
    code: i64,
    #[serde(rename = "message")]
    _message: String,
}

pub(super) enum Record {
    Response {
        id: String,
        reply: Result<Response, i64>,
    },
    UserInput {
        id: u64,
        request: UserInputRequest,
    },
    UnsupportedRequest,
    Event(Box<Event>),
}

pub(super) fn parse(bytes: &[u8]) -> serde_json::Result<Record> {
    // Check the envelope first: a notification with an id is a request, and
    // neither may double as a reply. Typed second pass rejects duplicate keys.
    #[derive(Deserialize)]
    struct Question {
        params: UserInputRequest,
    }
    Ok(match serde_json::from_slice(bytes)? {
        Frame::Response { id, result } => Record::Response {
            id,
            reply: Ok(result),
        },
        Frame::Refused { id, error } => Record::Response {
            id,
            reply: Err(error.code),
        },
        Frame::Request {
            id,
            method,
            params: IgnoredAny,
        } => {
            if method == "item/tool/requestUserInput" {
                Record::UserInput {
                    id,
                    request: serde_json::from_slice::<Question>(bytes)?.params,
                }
            } else {
                Record::UnsupportedRequest
            }
        }
        Frame::Notification { .. } => Record::Event(serde_json::from_slice(bytes)?),
    })
}

#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(super) enum Response {
    Initialized(InitializeResult),
    Opened(Box<ThreadEnvelope>),
    Read(Box<ThreadReadResult>),
    Turn {
        turn: TurnInfo,
    },
    Steer {
        turn_id: String,
    },
    Turns {
        data: Vec<TurnInfo>,
        next_cursor: Value,
    },
    Items {
        data: Vec<ItemRow>,
        next_cursor: Value,
    },
}

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", rename_all_fields = "camelCase")]
pub(super) enum Event {
    #[serde(rename = "remoteControl/status/changed")]
    RemoteControl { status: String },
    #[serde(rename = "thread/started")]
    ThreadStarted { thread: ThreadMeta },
    #[serde(rename = "thread/settings/updated")]
    ThreadSettings {
        thread_id: String,
        thread_settings: ThreadSettings,
    },
    #[serde(rename = "warning")]
    Warning { thread_id: String, message: String },
    #[serde(rename = "thread/status/changed")]
    ThreadStatus {
        thread_id: String,
        status: WireStatus,
    },
    #[serde(rename = "thread/readState/changed")]
    ReadState { thread_id: String },
    #[serde(rename = "thread/goal/cleared")]
    GoalCleared { thread_id: String },
    #[serde(rename = "account/rateLimits/updated")]
    RateLimits {},
    #[serde(rename = "turn/started")]
    TurnStarted { thread_id: String, turn: TurnInfo },
    #[serde(rename = "item/started")]
    ItemStarted(ItemEvent),
    #[serde(rename = "item/completed")]
    ItemCompleted(ItemEvent),
    #[serde(rename = "item/agentMessage/delta")]
    AgentDelta {
        thread_id: String,
        turn_id: String,
        item_id: String,
    },
    #[serde(rename = "turn/completed")]
    TurnCompleted { thread_id: String, turn: TurnInfo },
    #[serde(rename = "error")]
    Error {
        thread_id: String,
        turn_id: String,
        will_retry: bool,
    },
    #[serde(rename = "serverRequest/resolved")]
    RequestResolved { thread_id: String, request_id: u64 },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitializeResult {
    pub user_agent: String,
    pub codex_home: String,
    pub platform_family: String,
    pub platform_os: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum WireStatus {
    Idle,
    Active { active_flags: Vec<String> },
    SystemError,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadMeta {
    pub id: String,
    pub session_id: String,
    pub model: String,
    pub model_provider: String,
    pub cwd: String,
    pub cli_version: String,
    pub ephemeral: bool,
    pub path: String,
    pub status: WireStatus,
    pub can_accept_direct_input: bool,
    pub environments: [Environment; 1],
    pub parent_thread_id: Value,
    pub attached_to_thread_id: Value,
    pub forked_from_id: Value,
    pub turns: Vec<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Environment {
    pub environment_id: String,
    pub cwd: String,
    pub runtime_workspace_roots: [String; 1],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ThreadReadResult {
    pub thread: ThreadMeta,
    #[serde(rename = "readState")]
    _read_state: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadEnvelope {
    pub thread: ThreadMeta,
    pub runtime_workspace_roots: [String; 1],
    pub model: String,
    pub model_provider: String,
    pub cwd: String,
    pub approval_policy: String,
    pub approvals_reviewer: String,
    pub sandbox: SandboxPolicy,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SandboxPolicy {
    #[serde(rename = "type")]
    pub kind: String,
    pub network_access: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ThreadSettings {
    pub model: String,
    pub model_provider: String,
    pub cwd: String,
    pub environments: [Environment; 1],
    pub approval_policy: String,
    pub approvals_reviewer: String,
    pub sandbox_policy: SandboxPolicy,
    pub collaboration_mode: CollaborationMode,
}

#[derive(Deserialize)]
pub(super) struct CollaborationMode {
    pub mode: String,
    pub settings: Model,
}

#[derive(Deserialize)]
pub(super) struct Model {
    pub model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TurnInfo {
    pub id: String,
    pub root_turn_id: String,
    pub status: String,
    pub error: Value,
    pub items: Vec<Item>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ItemRow {
    pub turn_id: String,
    pub item: Item,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ItemEvent {
    pub thread_id: String,
    pub turn_id: String,
    pub item: Item,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Item {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    client_id: Option<String>,
    content: Option<[Text; 1]>,
    status: Option<String>,
    error: Option<IgnoredAny>,
}

impl Item {
    pub fn input(&self) -> Option<(&str, &str)> {
        let [text] = self.content.as_ref()?;
        if text.kind != "text" {
            return None;
        }
        Some((self.client_id.as_deref()?, &text.text))
    }

    pub fn failed(&self) -> bool {
        self.error.is_some()
            || matches!(
                self.status.as_deref(),
                Some("failed" | "declined" | "denied" | "interrupted")
            )
    }
}

#[derive(Deserialize)]
struct Text {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UserInputRequest {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub is_blocking: bool,
    pub auto_resolution_ms: Value,
    pub questions: Vec<RequestQuestion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RequestQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    pub is_other: bool,
    pub is_secret: bool,
    pub options: Option<Vec<RequestOption>>,
}

#[derive(Deserialize)]
pub(super) struct RequestOption {
    pub label: String,
    pub description: String,
}
