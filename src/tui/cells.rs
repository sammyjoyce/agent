//! Codex 0.165 presentation conventions, applied to Agent's shared native cells.
//! Source: openai/codex rust-v0.165.0, tui/src/history_cell/messages.rs and exec_cell/render.rs.
//! Metadata chooses headings; payload text never has to masquerade as a heading.

use crate::{
    protocol::{
        ActionCard, ActionCardState, ActionDecision, AgentAction, AgentActivityState, AgentState,
        MediaOperation, MessagePresentation, ReversalKind, ReviewStage, ToolStatus,
        WebSearchAction,
    },
    tui::{AttachmentLabel, InputDelivery, MessageKind, Role, markdown, transcript::CachedText},
};
use ratatui::{
    style::{Color, Modifier, Style},
    text::{Line, Span},
};

pub(super) struct Content<'a> {
    pub(super) role: Role,
    pub(super) text: &'a str,
    pub(super) kind: &'a MessageKind,
    pub(super) presentation: Option<&'a MessagePresentation>,
    pub(super) notice_title: Option<&'a str>,
    pub(super) action_card: Option<&'a ActionCard>,
    pub(super) tool_name: &'a str,
    pub(super) attachments: &'a [AttachmentLabel],
    pub(super) cwd: Option<&'a str>,
}

pub(super) fn render(message: Content<'_>) -> CachedText {
    let mut rendered = if message.role == Role::User {
        CachedText::prompt(message.text)
    } else if let Some(presentation) = message.presentation {
        presented(&message, presentation)
    } else if let MessageKind::Tool { status, .. } = message.kind {
        tool(&message, heading(None, message.tool_name, *status), *status)
    } else {
        let style = if message.role == Role::Thinking {
            Style::default().add_modifier(Modifier::DIM | Modifier::ITALIC)
        } else {
            Style::default()
        };
        let body = if message.role == Role::Failure {
            format!("Error: {}", message.text)
        } else {
            message.text.to_owned()
        };
        let marker = Span::styled(
            if message.role == Role::Failure {
                "■ "
            } else {
                "• "
            },
            if message.role == Role::Failure {
                Style::default().fg(Color::Red).add_modifier(Modifier::BOLD)
            } else {
                Style::default().add_modifier(Modifier::DIM)
            },
        );
        if let Some(title) = message
            .notice_title
            .filter(|title| message.role == Role::Notice && !title.trim().is_empty())
        {
            CachedText::markdown_heading(
                Line::styled(
                    markdown::plain(title),
                    Style::default().add_modifier(Modifier::BOLD),
                ),
                marker,
                &body,
                style,
            )
        } else {
            CachedText::markdown(marker, &body, style)
        }
    };
    if let MessageKind::Input {
        mode,
        delivery,
        work,
        ..
    } = message.kind
    {
        let state = crate::tui::input_work_label(work.as_ref()).or(match (*mode, delivery) {
            (_, InputDelivery::Submitting) => Some("sending…"),
            (_, InputDelivery::Uncertain) => Some("delivery unconfirmed; not resent"),
            (crate::protocol::InputMode::Steer, InputDelivery::Waiting) => {
                Some("steering, waiting…")
            }
            (crate::protocol::InputMode::FollowUp, InputDelivery::Waiting) => Some("queued"),
            (_, InputDelivery::Placed { .. }) => None,
        });
        if let Some(state) = state {
            rendered.append_line(Line::styled(state, dim()));
        }
    }
    if message.role == Role::PartialAnswer {
        rendered.append_line(Line::styled("Response incomplete", dim()));
    }
    if message.role == Role::Notice
        && let Some(card) = message.action_card
    {
        for line in card_lines(card) {
            rendered.append_line(line);
        }
    }
    if !rendered.is_tool_preview() {
        for file in message.attachments {
            rendered.append_line(Line::styled(attachment(file), dim()));
        }
    }
    rendered
}

/// The key that makes `decision` in the decision mode Ctrl+O opens.
pub(super) fn decision_key(decision: ActionDecision) -> char {
    match decision {
        ActionDecision::Approve => 'a',
        ActionDecision::Deny => 'd',
        ActionDecision::Confirm => 'y',
        ActionDecision::Cancel => 'n',
        ActionDecision::Undo => 'u',
    }
}

fn decision_word(decision: ActionDecision) -> &'static str {
    match decision {
        ActionDecision::Approve => "approve",
        ActionDecision::Deny => "deny",
        ActionDecision::Confirm => "confirm",
        ActionDecision::Cancel => "cancel",
        ActionDecision::Undo => "undo",
    }
}

/// "a approve · d deny": the keys for the decisions a card allows.
pub(super) fn decision_hints(decisions: &[ActionDecision]) -> String {
    decisions
        .iter()
        .map(|decision| format!("{} {}", decision_key(*decision), decision_word(*decision)))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn card_state(state: ActionCardState) -> &'static str {
    match state {
        ActionCardState::Paused => "waiting on you",
        ActionCardState::QueuedForOrion => "queued for Orion",
        ActionCardState::Executing => "in progress",
        ActionCardState::Completed => "completed",
        ActionCardState::Undone => "undone",
        ActionCardState::Cancelled => "cancelled",
        ActionCardState::Failed => "failed",
    }
}

/// The card under its notice: its state and what happened, then how to decide or undo it.
fn card_lines(card: &ActionCard) -> Vec<Line<'static>> {
    let mut status = vec![card_state(card.state).to_owned()];
    if let Some(host) = &card.host {
        status.push(markdown::plain(host));
    }
    if let Some(delivery) = &card.delivery_status {
        status.push(markdown::plain(delivery));
    }
    if let Some(budget) = &card.rate_budget {
        status.push(markdown::plain(budget));
    }
    let style = match card.state {
        ActionCardState::Paused | ActionCardState::QueuedForOrion => Style::default()
            .fg(Color::Yellow)
            .add_modifier(Modifier::BOLD),
        ActionCardState::Completed => Style::default().fg(Color::Green),
        ActionCardState::Failed => Style::default().fg(Color::Red),
        _ => dim(),
    };
    let mut lines = vec![Line::styled(format!("└ {}", status.join(" · ")), style)];
    let reversal = match &card.reversal {
        ReversalKind::Undo { label } => Some(markdown::plain(label)),
        ReversalKind::Retract { label, caveat } => Some(format!(
            "{} ({})",
            markdown::plain(label),
            markdown::plain(caveat)
        )),
        ReversalKind::NoUndo => None,
    };
    let footer = if card.decisions.is_empty() {
        reversal.map_or_else(
            || card.audit_id.clone(),
            |label| format!("{} · {label}", card.audit_id),
        )
    } else {
        format!(
            "{} · ctrl+o then {}",
            card.audit_id,
            decision_hints(&card.decisions)
        )
    };
    lines.push(Line::styled(format!("  {footer}"), dim()));
    lines
}

/// One line for a card whose notice is already in terminal scrollback and cannot change.
pub(super) fn card_update(card: &ActionCard) -> String {
    let mut text = format!("{} is {}", card.title, card_state(card.state));
    if let Some(delivery) = &card.delivery_status {
        text.push_str(&format!(": {delivery}"));
    }
    if !card.decisions.is_empty() {
        text.push_str(&format!(
            " (ctrl+o then {})",
            decision_hints(&card.decisions)
        ));
    }
    text
}

fn attachment(file: &AttachmentLabel) -> String {
    format!(
        "Attachment: {} · {} bytes",
        markdown::plain(&file.name),
        file.size_bytes
    )
}

fn dim() -> Style {
    Style::default().add_modifier(Modifier::DIM)
}

fn marker(status: ToolStatus) -> Span<'static> {
    Span::styled(
        "• ",
        match status {
            ToolStatus::Finished => Style::default()
                .fg(Color::Green)
                .add_modifier(Modifier::BOLD),
            ToolStatus::Failed => Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
            _ => dim(),
        },
    )
}

fn presented(message: &Content<'_>, presentation: &MessagePresentation) -> CachedText {
    let status = match message.kind {
        MessageKind::Tool { status, .. } => *status,
        _ => ToolStatus::Unknown,
    };
    let title = heading(Some(presentation), message.tool_name, status);
    if (message.role == Role::Tool || matches!(message.kind, MessageKind::Tool { .. }))
        && !matches!(
            presentation,
            MessagePresentation::Plan
                | MessagePresentation::Review { .. }
                | MessagePresentation::HookPrompt
        )
    {
        tool(message, title, status)
    } else {
        CachedText::markdown_heading(
            title,
            Span::styled("• ", dim()),
            message.text,
            Style::default(),
        )
    }
}

fn verb(
    status: ToolStatus,
    running: &'static str,
    finished: &'static str,
    neutral: &'static str,
) -> &'static str {
    match status {
        ToolStatus::Running => running,
        ToolStatus::Finished => finished,
        _ => neutral,
    }
}

fn heading(
    presentation: Option<&MessagePresentation>,
    name: &str,
    status: ToolStatus,
) -> Line<'static> {
    let (action, detail) = match presentation {
        Some(MessagePresentation::Command {
            command, exit_code, ..
        }) => (
            if status == ToolStatus::Failed && exit_code.is_some() {
                "Ran"
            } else {
                verb(status, "Running", "Ran", "Command")
            },
            command.as_deref().unwrap_or(name).to_owned(),
        ),
        Some(MessagePresentation::FileChanges { changes }) => (
            verb(status, "Updating", "Updated", "File changes"),
            changes
                .iter()
                .map(|change| change.path.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        ),
        Some(MessagePresentation::Tool { namespace }) => (
            verb(status, "Calling", "Called", "Tool"),
            namespace.as_ref().map_or_else(
                || name.to_owned(),
                |namespace| format!("{namespace}.{name}"),
            ),
        ),
        Some(MessagePresentation::AgentCoordination {
            action,
            receiver_thread_ids,
            agents,
            ..
        }) => (
            match action {
                Some(AgentAction::Spawn) => {
                    verb(status, "Spawning agent", "Spawned agent", "Agent spawn")
                }
                Some(AgentAction::SendInput | AgentAction::SendMessage) => verb(
                    status,
                    "Sending input to",
                    "Sent input to",
                    "Agent input for",
                ),
                Some(AgentAction::Followup) => verb(
                    status,
                    "Queueing input for",
                    "Queued input for",
                    "Agent input for",
                ),
                Some(AgentAction::Resume) => {
                    verb(status, "Resuming agent", "Resumed agent", "Agent resume")
                }
                Some(AgentAction::Wait) => verb(
                    status,
                    "Waiting for agents",
                    "Finished waiting",
                    "Agent wait",
                ),
                Some(AgentAction::Close) => {
                    verb(status, "Closing agent", "Closed agent", "Agent close")
                }
                Some(AgentAction::Interrupt) => verb(
                    status,
                    "Interrupting agent",
                    "Interrupted agent",
                    "Agent interrupt",
                ),
                Some(AgentAction::List) => {
                    verb(status, "Listing agents", "Listed agents", "Agent list")
                }
                Some(AgentAction::Report) => verb(
                    status,
                    "Reporting result",
                    "Reported result",
                    "Agent report",
                ),
                None => "Agent operation",
            },
            receiver_thread_ids
                .iter()
                .filter_map(|id| agents.iter().find(|agent| &agent.thread_id == id))
                .filter_map(|agent| agent.name.as_deref())
                .filter(|name| !name.trim().is_empty())
                .collect::<Vec<_>>()
                .join(", "),
        ),
        Some(MessagePresentation::AgentActivity {
            agent_path, state, ..
        }) => (
            match state {
                Some(AgentActivityState::Started) => "Agent started",
                Some(AgentActivityState::Interacted) => "Interacted with agent",
                Some(AgentActivityState::Interrupted) => "Agent interrupted",
                Some(AgentActivityState::Completed) => "Agent completed",
                None => "Agent activity",
            },
            agent_path.to_owned(),
        ),
        Some(MessagePresentation::WebSearch { query, action }) => (
            match action {
                Some(WebSearchAction::OpenPage) => {
                    verb(status, "Opening page", "Opened page", "Page open")
                }
                Some(WebSearchAction::FindInPage) => {
                    verb(status, "Searching page", "Searched page", "Page search")
                }
                _ => verb(status, "Searching web", "Searched web", "Web search"),
            },
            query.to_owned(),
        ),
        Some(MessagePresentation::Media {
            operation,
            path,
            status: media_status,
        }) => (
            match operation {
                MediaOperation::View => "Image view",
                MediaOperation::Generate => match media_status.as_deref() {
                    Some("inProgress" | "running") => "Generating image",
                    Some("completed" | "finished") => "Generated image",
                    Some("failed") => "Image generation failed",
                    Some("declined") => "Image generation declined",
                    Some("interrupted") => "Image generation interrupted",
                    _ => "Image generation",
                },
                MediaOperation::Attachment => "Media attachment",
            },
            path.clone().unwrap_or_default(),
        ),
        Some(MessagePresentation::Sleep { duration_ms }) => (
            verb(status, "Waiting", "Waited", "Wait"),
            duration_ms.map_or_else(String::new, |value| format!("{value}ms")),
        ),
        Some(MessagePresentation::Plan) => (
            verb(status, "Updating plan", "Updated plan", "Plan"),
            String::new(),
        ),
        Some(MessagePresentation::Review { stage }) => (
            match stage {
                ReviewStage::Started => "Review started",
                ReviewStage::Finished => "Review finished",
            },
            String::new(),
        ),
        Some(MessagePresentation::HookPrompt) => ("Historical hook prompt", "inert".to_owned()),
        Some(MessagePresentation::Compaction) => ("Context compaction", String::new()),
        Some(MessagePresentation::Unknown { kind }) => ("Unknown history item", kind.to_owned()),
        Some(MessagePresentation::Unavailable { kind }) => {
            ("Original unavailable", kind.to_owned())
        }
        None => (verb(status, "Calling", "Called", "Tool"), name.to_owned()),
    };
    let detail = if detail.is_empty()
        && matches!(
            presentation,
            Some(MessagePresentation::AgentCoordination {
                action: Some(
                    AgentAction::SendInput | AgentAction::SendMessage | AgentAction::Followup
                ),
                ..
            })
        ) {
        "agent".to_owned()
    } else {
        detail
    };
    Line::from(vec![
        Span::styled(action, Style::default().add_modifier(Modifier::BOLD)),
        Span::raw(if detail.is_empty() {
            String::new()
        } else {
            format!(" {}", markdown::plain(&detail))
        }),
    ])
}

fn tool(message: &Content<'_>, title: Line<'static>, status: ToolStatus) -> CachedText {
    let mut lines = vec![title];
    if let Some(MessagePresentation::Command {
        command: Some(command),
        ..
    }) = message.presentation
    {
        let script = crate::tui::shell::command_lines(command);
        if let Some(first) = script.first() {
            lines[0].spans.truncate(1);
            lines[0].spans.push(Span::raw(" "));
            lines[0].spans.extend(first.spans.clone());
            for line in script.iter().skip(1).take(2) {
                let mut spans = vec![Span::raw("  ")];
                spans.extend(line.spans.clone());
                lines.push(Line::from(spans));
            }
            if script.len() > 3 {
                lines.push(Line::styled("  … more lines (ctrl+t to expand)", dim()));
            }
        }
    }
    if let Some(MessagePresentation::AgentCoordination { agents, action, .. }) =
        message.presentation
    {
        for (index, agent) in agents.iter().take(4).enumerate() {
            if matches!(
                action,
                Some(
                    AgentAction::Spawn
                        | AgentAction::SendInput
                        | AgentAction::SendMessage
                        | AgentAction::Followup
                )
            ) {
                // A delivery receipt names the recipient in the heading; it is
                // not a second activity or a completed task.
                continue;
            }
            let state = match agent.state.as_ref() {
                Some(AgentState::Pending) => " · pending",
                Some(AgentState::Running) => " · running",
                Some(AgentState::Interrupted) => " · interrupted",
                Some(AgentState::Completed) => " · completed",
                Some(AgentState::Failed) => " · failed",
                Some(AgentState::Shutdown) => " · closed",
                Some(AgentState::NotFound) => " · not found",
                None => "",
            };
            lines.push(Line::styled(
                format!(
                    "{}{}{state}",
                    if index == 0 { "└ " } else { "  " },
                    agent
                        .name
                        .as_deref()
                        .map(markdown::plain)
                        .unwrap_or_else(|| format!("Agent {}", index + 1))
                ),
                dim(),
            ));
        }
        if agents.len() > 4 {
            lines.push(Line::styled("  … more agents (ctrl+t to expand)", dim()));
        }
    }
    if let Some(MessagePresentation::FileChanges { changes }) = message.presentation {
        let mut seen = Vec::with_capacity(changes.len());
        for change in changes {
            let resolved = resolve_artifact_path(message.cwd, &change.path);
            if !resolved.is_empty() && !seen.contains(&resolved) {
                lines.push(Line::styled(format!("└ {resolved}"), dim()));
                seen.push(resolved);
            }
        }
    }
    if let Some(MessagePresentation::Media {
        status: state,
        path,
        ..
    }) = message.presentation
    {
        if let Some(state) = state {
            lines.push(Line::styled(format!("└ {}", markdown::plain(state)), dim()));
        }
        if let Some(path) = path {
            let resolved = resolve_artifact_path(message.cwd, path);
            if !resolved.is_empty() {
                lines.push(Line::styled(format!("└ {resolved}"), dim()));
            }
        }
    }
    let body_start = lines.len();
    for (index, line) in message.text.lines().take(6).enumerate() {
        let style = if matches!(
            message.presentation,
            Some(MessagePresentation::FileChanges { .. })
        ) {
            match line.chars().next() {
                Some('+') => Style::default().fg(Color::Green),
                Some('-') => Style::default().fg(Color::Red),
                _ => dim(),
            }
        } else {
            dim()
        };
        lines.push(Line::from(vec![
            Span::styled(if index == 0 { "└ " } else { "  " }, dim()),
            Span::styled(markdown::plain(line), style),
        ]));
    }
    let body_end = lines.len();
    let notice = lines.len();
    lines.push(Line::styled("  … more lines (ctrl+t to expand)", dim()));
    let terminal = match status {
        ToolStatus::Failed => Some("Failed"),
        ToolStatus::Declined => Some("Declined"),
        ToolStatus::Interrupted => Some("Interrupted"),
        _ => None,
    };
    if let Some(terminal) = terminal {
        lines.push(Line::styled(format!("└ {terminal}"), dim()));
    }
    if let Some(MessagePresentation::Command {
        exit_code: Some(code),
        ..
    }) = message.presentation
        && *code != 0
    {
        lines.push(Line::styled(
            format!("└ Process exited with code {code}"),
            dim(),
        ));
    }
    if status == ToolStatus::Unknown && matches!(message.kind, MessageKind::Tool { .. }) {
        lines.push(Line::styled("└ Status unavailable", dim()));
    }
    for file in message.attachments {
        lines.push(Line::styled(format!("└ {}", attachment(file)), dim()));
    }
    lines.push(Line::default());
    CachedText::tool_preview(lines, marker(status), body_start..body_end, notice)
}

fn resolve_artifact_path(cwd: Option<&str>, raw: &str) -> String {
    let cleaned = markdown::plain(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let path = std::path::Path::new(trimmed);
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(dir) = cwd
        .map(str::trim)
        .filter(|dir| !dir.is_empty() && std::path::Path::new(dir).is_absolute())
    {
        std::path::Path::new(dir).join(path)
    } else {
        return trimmed.to_owned();
    };
    normalize_path(&joined)
}

fn normalize_path(path: &std::path::Path) -> String {
    use std::path::{Component, PathBuf};
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized.display().to_string()
}

#[cfg(test)]
mod tests {
    use crate::{
        protocol::{
            AgentAction, HistoryMessage, HistoryRole, MediaOperation, MessagePresentation,
            RuntimeEventKind, ToolHistory, ToolStatus,
        },
        tui::{State, TuiInfo},
    };
    use ratatui::{Terminal, backend::TestBackend};

    fn draw(
        presentation: MessagePresentation,
        status: Option<ToolStatus>,
        body: &str,
        width: u16,
    ) -> (State, String) {
        let mut state = State::new(TuiInfo {
            title: "Fixture".into(),
            model: Some(crate::models::ModelSelection::default()),
            cwd: "/example".into(),
        });
        state.event(RuntimeEventKind::Message {
            message: HistoryMessage {
                action_card: None,
                notice_details: None,
                notice_origin: None,
                entry_id: "entry".into(),
                role: HistoryRole::Tool,
                text: body.into(),
                continuation: false,
                final_chunk: true,
                presentation: Some(Box::new(presentation)),
                attachments: None,
                reply_to: None,
                tool: status.map(|status| ToolHistory {
                    call_id: "call".into(),
                    name: "exec".into(),
                    status,
                }),
            },
        });
        let mut terminal = Terminal::new(TestBackend::new(width, 24)).unwrap();
        terminal.draw(|frame| state.draw(frame)).unwrap();
        let text = (0..24)
            .map(|y| {
                (0..width)
                    .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        (state, text)
    }

    #[test]
    fn headings_never_infer_completion_from_unknown_declined_or_failed_status() {
        for status in [ToolStatus::Unknown, ToolStatus::Declined] {
            let (_, text) = draw(
                MessagePresentation::Command {
                    command: Some("printf fixture".into()),
                    exit_code: None,
                    duration_ms: None,
                },
                Some(status),
                "",
                100,
            );
            assert!(
                text.contains("Command printf fixture") && !text.contains("Ran printf"),
                "{text}"
            );
            assert!(
                text.contains(if status == ToolStatus::Unknown {
                    "Status unavailable"
                } else {
                    "Declined"
                }),
                "{text}"
            );
        }
        let (_, files) = draw(
            MessagePresentation::FileChanges { changes: vec![] },
            Some(ToolStatus::Unknown),
            "",
            100,
        );
        assert!(
            files.contains("File changes")
                && files.contains("Status unavailable")
                && !files.contains("Updated"),
            "{files}"
        );
        for (status, action, expected, forbidden) in [
            (
                ToolStatus::Running,
                AgentAction::List,
                "Listing agents",
                "Listed agents",
            ),
            (
                ToolStatus::Failed,
                AgentAction::Spawn,
                "Agent spawn",
                "Spawned agent",
            ),
        ] {
            let (_, text) = draw(
                MessagePresentation::AgentCoordination {
                    action: Some(action),
                    sender_thread_id: None,
                    receiver_thread_ids: vec![],
                    agents: vec![],
                },
                Some(status),
                "",
                100,
            );
            assert!(
                text.contains(expected) && !text.contains(forbidden),
                "{text}"
            );
        }
        for (status, expected, forbidden) in [
            (Some("inProgress"), "Generating image", "Generated image"),
            (None, "Image generation", "Generated image"),
        ] {
            let (_, text) = draw(
                MessagePresentation::Media {
                    operation: MediaOperation::Generate,
                    status: status.map(str::to_owned),
                    path: None,
                },
                None,
                "",
                100,
            );
            assert!(
                text.contains(expected) && !text.contains(forbidden),
                "{text}"
            );
        }
    }

    #[test]
    fn delegation_receipts_hide_machine_ids_and_wait_completion_is_not_task_completion() {
        let (_, queued) = draw(
            MessagePresentation::AgentCoordination {
                action: Some(AgentAction::Followup),
                sender_thread_id: None,
                receiver_thread_ids: vec!["894912".into()],
                agents: vec![],
            },
            Some(ToolStatus::Finished),
            "",
            100,
        );
        assert!(queued.contains("Queued input for agent"), "{queued}");
        assert!(!queued.contains("894912"), "{queued}");
        let (_, waited) = draw(
            MessagePresentation::AgentCoordination {
                action: Some(AgentAction::Wait),
                sender_thread_id: None,
                receiver_thread_ids: vec![],
                agents: vec![],
            },
            Some(ToolStatus::Finished),
            "",
            100,
        );
        assert!(waited.contains("Finished waiting"), "{waited}");
        assert!(!waited.contains("Agent completed"), "{waited}");
    }

    #[test]
    fn shell_invocations_render_the_script_without_wrapper_escaping() {
        let (_, text) = draw(
            MessagePresentation::Command {
                command: Some("sh -c 'printf '\\''two words'\\'' | cat\nprintf done'".into()),
                exit_code: Some(0),
                duration_ms: None,
            },
            Some(ToolStatus::Finished),
            "two wordsdone",
            100,
        );
        assert!(text.contains("Ran printf 'two words' | cat"), "{text}");
        assert!(text.contains("printf done"), "{text}");
        assert!(!text.contains("sh -c") && !text.contains("'\\''"), "{text}");
    }

    #[test]
    fn tool_preview_is_bounded_in_native_rows_even_for_one_long_line_and_resize() {
        let body = "BODY".repeat(1000);
        let (mut state, narrow) = draw(
            MessagePresentation::Command {
                command: Some("printf fixture".into()),
                exit_code: Some(0),
                duration_ms: Some(1),
            },
            Some(ToolStatus::Finished),
            &body,
            24,
        );
        assert!(
            narrow.contains("Ran printf fixture") && narrow.contains("more lines"),
            "{narrow}"
        );
        assert_eq!(
            narrow.lines().position(|line| line.contains("… more")),
            Some(6),
            "{narrow}"
        );
        let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
        terminal.draw(|frame| state.draw(frame)).unwrap();
        let wide = (0..24)
            .map(|y| {
                (0..100)
                    .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            wide.lines().position(|line| line.contains("… more")),
            Some(6),
            "{wide}"
        );
        assert_eq!(
            state.messages[0].text, body,
            "The preview must not alter retained tool output"
        );
    }

    #[test]
    fn file_changes_and_media_emit_clean_standalone_absolute_artifact_paths() {
        use crate::protocol::FileChangePresentation;
        let (_, files_text) = draw(
            MessagePresentation::FileChanges {
                changes: vec![
                    FileChangePresentation {
                        path: "src/./main.rs".into(),
                        operation: None,
                    },
                    FileChangePresentation {
                        path: "docs/../README.md".into(),
                        operation: None,
                    },
                ],
            },
            Some(ToolStatus::Finished),
            "+line",
            100,
        );
        assert!(
            files_text.contains("└ /example/src/main.rs"),
            "{files_text}"
        );
        assert!(files_text.contains("└ /example/README.md"), "{files_text}");

        assert_eq!(
            super::resolve_artifact_path(Some("/workspace/app"), "src/./tui/../main.rs"),
            "/workspace/app/src/main.rs"
        );
        assert_eq!(
            super::resolve_artifact_path(Some("/workspace/app"), "/tmp/screen shot.png"),
            "/tmp/screen shot.png"
        );
    }
}
