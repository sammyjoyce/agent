use crate::{
    protocol::{
        ActionCard, ActionCardState, ActionDecision, ActionKind, HistoryMessage, HistoryRole,
        ReversalKind, RuntimeEventKind,
    },
    tui::{Role, TuiInput, inline::CellOutput},
};
use crossterm::event::{KeyCode, KeyModifiers};

const AUDIT: &str = "aud_0123456789abcdef0123456789abcdef";

fn card(revision: u32, state: ActionCardState, decisions: &[ActionDecision]) -> ActionCard {
    ActionCard {
        audit_id: AUDIT.into(),
        revision,
        action_kind: ActionKind::HumanLayerApproval,
        state,
        title: "Bash in example · \"Fix the flaky test\"".into(),
        summary: "npm test".into(),
        host: Some("desktop".into()),
        delivery_status: (state == ActionCardState::Completed)
            .then(|| "Approved from the iPhone or iPad app".into()),
        rate_budget: None,
        reversal: ReversalKind::NoUndo,
        expires_at: None,
        decisions: decisions.to_vec(),
        voice_refusal: None,
    }
}

fn notice(entry: &str, card: Option<ActionCard>) -> HistoryMessage {
    HistoryMessage {
        action_card: card.map(Box::new),
        notice_details: None,
        notice_origin: None,
        entry_id: entry.into(),
        role: HistoryRole::Notice,
        text: "HumanLayer needs your approval: Bash\n```\nnpm test\n```".into(),
        continuation: false,
        final_chunk: true,
        presentation: None,
        tool: None,
        attachments: None,
        reply_to: None,
    }
}

fn notices(view: &super::State) -> Vec<(Option<u32>, String)> {
    view.messages
        .iter()
        .filter(|message| message.role == Role::Notice)
        .map(|message| {
            (
                message.action_card.as_ref().map(|card| card.revision),
                message.text.clone(),
            )
        })
        .collect()
}

#[test]
fn a_card_merges_into_its_notice_by_revision_and_a_plain_copy_of_the_notice_adds_no_row() {
    let mut view = super::state();
    view.event(RuntimeEventKind::History {
        conversation_id: "1".into(),
        messages: vec![notice(
            "41",
            Some(card(
                1,
                ActionCardState::Paused,
                &[ActionDecision::Approve, ActionDecision::Deny],
            )),
        )],
        next_cursor: None,
        page_complete: true,
    });
    assert_eq!(notices(&view).len(), 1);
    assert!(
        super::rendered(&mut view, 100, 30).contains("ctrl+o then a approve · d deny"),
        "A waiting card shows its keys"
    );
    view.event(RuntimeEventKind::Message {
        message: notice("41", Some(card(3, ActionCardState::Completed, &[]))),
    });
    view.event(RuntimeEventKind::Message {
        message: notice("41", Some(card(2, ActionCardState::Executing, &[]))),
    });
    view.event(RuntimeEventKind::Message {
        message: notice("41", None),
    });
    let shown = notices(&view);
    assert_eq!(
        shown
            .iter()
            .map(|(revision, _)| *revision)
            .collect::<Vec<_>>(),
        vec![Some(3)],
        "One row, at the highest revision: {shown:?}"
    );
    let text = super::rendered(&mut view, 100, 30);
    assert!(
        text.contains("completed · desktop · Approved from the iPhone or iPad app"),
        "{text}"
    );
    assert!(!text.contains("ctrl+o then"), "{text}");
}

#[test]
fn ctrl_o_chooses_the_newest_waiting_card_and_its_key_decides_it_once() {
    let mut view = super::state();
    assert_eq!(
        view.input(super::key(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        None
    );
    assert!(
        notices(&view)
            .iter()
            .any(|(_, text)| text == "No action card is waiting on a decision.")
    );
    view.event(RuntimeEventKind::Message {
        message: notice(
            "42",
            Some(card(
                1,
                ActionCardState::Paused,
                &[ActionDecision::Approve, ActionDecision::Deny],
            )),
        ),
    });
    assert_eq!(
        view.input(super::key(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        None
    );
    assert!(
        super::rendered(&mut view, 120, 30)
            .contains("a approve · d deny · ctrl+o next card · esc to leave"),
        "The hint names the chosen card's keys"
    );
    assert_eq!(
        view.input(super::key(KeyCode::Char('a'), KeyModifiers::NONE)),
        Some(TuiInput::ResolveActionCard {
            audit_id: AUDIT.into(),
            decision: ActionDecision::Approve,
        })
    );
    assert_eq!(view.deciding, None, "A decision leaves the mode");
    // A key the card does not take leaves the mode and decides nothing; neither reaches the composer.
    assert_eq!(
        view.input(super::key(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        None
    );
    assert_eq!(
        view.input(super::key(KeyCode::Char('x'), KeyModifiers::NONE)),
        None
    );
    assert_eq!(view.deciding, None);
    assert!(view.editor.lines().iter().all(String::is_empty));
}

#[test]
fn a_change_to_a_card_already_in_scrollback_prints_one_line_and_settles_the_decision_mode() {
    let mut view = super::state();
    view.event(RuntimeEventKind::Message {
        message: notice(
            "43",
            Some(card(
                1,
                ActionCardState::Paused,
                &[ActionDecision::Approve, ActionDecision::Deny],
            )),
        ),
    });
    view.messages[0].output = CellOutput::Printed;
    assert_eq!(
        view.input(super::key(KeyCode::Char('o'), KeyModifiers::CONTROL)),
        None
    );
    view.event(RuntimeEventKind::Message {
        message: notice("43", Some(card(2, ActionCardState::Executing, &[]))),
    });
    assert_eq!(notices(&view).len(), 1, "A passing state prints nothing");
    view.event(RuntimeEventKind::Message {
        message: notice("43", Some(card(3, ActionCardState::Completed, &[]))),
    });
    let shown = notices(&view);
    assert_eq!(shown.len(), 2, "{shown:?}");
    assert_eq!(
        shown[1].1,
        "Bash in example · \"Fix the flaky test\" is completed: Approved from the iPhone or iPad app"
    );
    assert_eq!(
        view.deciding, None,
        "A card with nothing left to decide leaves the mode"
    );
}
