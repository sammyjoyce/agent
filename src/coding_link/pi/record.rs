use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Verb {
    GetState,
    Prompt,
    Steer,
    FollowUp,
}

#[derive(Serialize)]
pub(super) struct Request<'a> {
    pub id: &'a str,
    #[serde(rename = "type")]
    pub verb: Verb,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(super) enum Record {
    Response {
        id: String,
        command: Verb,
        success: bool,
        data: Option<Data>,
        error: Option<String>,
    },
    AgentStart,
    TurnStart,
    MessageStart,
    MessageUpdate {
        assistant_message_event: Update,
    },
    MessageEnd {
        message: Message,
    },
    TurnEnd {
        message: Message,
        tool_results: Vec<ToolResult>,
    },
    AgentEnd {
        messages: Vec<Message>,
        will_retry: bool,
    },
    AgentSettled {
        aborted: bool,
    },
    QueueUpdate {
        steering: Vec<String>,
        follow_up: Vec<String>,
    },
    ToolExecutionStart {
        tool_call_id: String,
        tool_name: String,
    },
    ToolExecutionUpdate {
        tool_call_id: String,
        tool_name: String,
    },
    ToolExecutionEnd {
        tool_call_id: String,
        tool_name: String,
        is_error: bool,
    },
    AutoRetryStart,
    AutoRetryEnd {
        success: bool,
    },
    SummarizationRetryScheduled,
    SummarizationRetryAttemptStart,
    SummarizationRetryFinished,
    CompactionStart,
    CompactionEnd {
        aborted: bool,
        will_retry: bool,
        error_message: Option<String>,
    },
    ExtensionUiRequest {
        method: String,
    },
    ExtensionError,
    BashExecutionUpdate,
    SessionInfoChanged,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Data {
    State(State),
    Input { disposition: Disposition },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Disposition {
    Started,
    Queued,
    Handled,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct State {
    pub session_id: String,
    pub session_file: String,
    pub model: Model,
    pub is_streaming: bool,
    pub is_compacting: bool,
    pub auto_compaction_enabled: bool,
    pub steering_mode: String,
    pub follow_up_mode: String,
    pub message_count: u64,
    pub pending_message_count: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Model {
    pub id: String,
    pub provider: String,
    pub base_url: String,
}

#[derive(Deserialize)]
pub(super) struct Update {
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "role",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Message {
    System,
    User { content: Text },
    Assistant { stop_reason: String },
    ToolResult(ToolResult),
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Text {
    Plain(String),
    Blocks([TextBlock; 1]),
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum TextBlock {
    Text { text: String },
}

impl Text {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Plain(text) | Self::Blocks([TextBlock::Text { text }]) => text,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolResult {
    pub tool_name: String,
    pub is_error: bool,
}
