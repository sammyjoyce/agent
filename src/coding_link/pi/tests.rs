use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex};
use tokio::time::{Instant, timeout_at};

use super::*;

type Client = PiRpc<DuplexStream>;
const PROMPT: &str = "private\nbrief\u{2028}one";
const FIX: &str = "private correction";

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

fn binding() -> Binding {
    Binding {
        cwd: "/work".into(),
        session_id: "fixture".into(),
        provider: "fixture".into(),
        model: "fake".into(),
        base_url: "http://127.0.0.1:9999/v1".into(),
        open: Open::Fresh {
            file: "/private/a.jsonl".into(),
        },
    }
}

fn state(streaming: bool) -> Value {
    json!({
        "sessionId":"fixture", "sessionFile":"/private/a.jsonl", "sessionName":"private name",
        "model":{"provider":"fixture", "id":"fake", "baseUrl":"http://127.0.0.1:9999/v1"},
        "isStreaming":streaming, "isCompacting":false, "autoCompactionEnabled":false,
        "steeringMode":"one-at-a-time", "followUpMode":"one-at-a-time",
        "messageCount":if streaming {2} else {0}, "pendingMessageCount":0,
    })
}

struct Peer {
    commands: BufReader<DuplexStream>,
    events: DuplexStream,
}

impl Peer {
    async fn command(&mut self, verb: &str) -> Value {
        let mut frame = String::new();
        timeout_at(deadline(), self.commands.read_line(&mut frame))
            .await
            .unwrap()
            .unwrap();
        let request: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(request["type"], verb);
        assert!(request["id"].is_string());
        request
    }

    async fn event(&mut self, event: Value) {
        self.events
            .write_all(format!("{event}\r\n").as_bytes())
            .await
            .unwrap();
    }

    async fn reply(&mut self, command: &Value, data: Value) {
        self.event(json!({"type":"response", "id":command["id"], "command":command["type"], "success":true, "data":data})).await;
    }

    async fn inspect(&mut self, data: Value) {
        let request = self.command("get_state").await;
        assert!(request.get("message").is_none());
        self.reply(&request, data).await;
    }

    async fn prompt(&mut self) -> Value {
        self.inspect(state(false)).await;
        let command = self.command("prompt").await;
        assert_eq!(command["message"], PROMPT);
        command
    }

    async fn no_more_commands(&mut self) {
        let mut rest = Vec::new();
        timeout_at(deadline(), self.commands.read_to_end(&mut rest))
            .await
            .unwrap()
            .unwrap();
        assert!(rest.is_empty());
    }
}

async fn connect(binding: Binding, initial: Value) -> (Result<Client, Fault>, Peer) {
    let (stdin, commands) = duplex(512);
    let (events, stdout) = duplex(2048);
    let mut peer = Peer {
        commands: BufReader::new(commands),
        events,
    };
    let (rpc, ()) = tokio::join!(
        PiRpc::connect(stdin, stdout, binding, Path::new("/work"), deadline()),
        peer.inspect(initial)
    );
    (rpc, peer)
}

async fn fresh() -> (Client, Peer) {
    let (rpc, peer) = connect(binding(), state(false)).await;
    (rpc.unwrap(), peer)
}

async fn observe(rpc: &mut Client, pred: impl Fn(Snapshot) -> bool) -> Snapshot {
    let end = deadline();
    let mut snapshot = rpc.snapshot();
    while !pred(snapshot) {
        snapshot = rpc.changed(end).await.unwrap();
    }
    snapshot
}

async fn active() -> (Client, Peer) {
    let (mut rpc, mut peer) = fresh().await;
    let (receipt, ()) = tokio::join!(rpc.send(Input::Prompt(PROMPT), deadline()), async {
        let command = peer.prompt().await;
        peer.reply(&command, json!({"disposition":"started"})).await;
        peer.event(json!({"type":"agent_start"})).await;
        peer.event(json!({"type":"turn_start"})).await;
        peer.event(json!({"type":"message_end", "message":{"role":"user", "content":[{"type":"text", "text":PROMPT}]}})).await;
    });
    assert_eq!(receipt, Ok(Receipt::Accepted));
    observe(&mut rpc, Snapshot::can_correct).await;
    (rpc, peer)
}

#[tokio::test]
async fn queue_before_receipt_then_pickup_and_settlement_are_separate() {
    let (mut rpc, mut peer) = active().await;
    let (receipt, ()) = tokio::join!(rpc.send(Input::Steer(FIX), deadline()), async {
        peer.inspect(state(true)).await;
        let command = peer.command("steer").await;
        assert_eq!(command["message"], FIX);
        peer.event(json!({"type":"queue_update", "steering":[FIX], "followUp":[]}))
            .await;
        peer.reply(&command, json!({"disposition":"queued"})).await;
    });
    assert_eq!(receipt, Ok(Receipt::Queued));
    assert_eq!(rpc.snapshot().queue, Queue::Steering);
    assert!(!rpc.snapshot().correction.picked_up);
    let assistant = json!({"role":"assistant", "stopReason":"stop"});
    let end = json!({"type":"turn_end", "message":assistant, "toolResults":[]});
    peer.event(end.clone()).await;
    peer.event(json!({"type":"turn_start"})).await;
    peer.event(json!({"type":"queue_update", "steering":[], "followUp":[]}))
        .await;
    assert!(
        !observe(&mut rpc, |s| s.queue == Queue::Removed)
            .await
            .correction
            .picked_up
    );
    peer.event(json!({"type":"message_end", "message":{"role":"user", "content":FIX}}))
        .await;
    peer.event(end).await;
    peer.event(json!({"type":"agent_end", "messages":[assistant], "willRetry":false}))
        .await;
    let ended = observe(&mut rpc, |s| s.phase == Phase::AgentEnded).await;
    assert!(ended.correction.picked_up);
    assert_eq!(
        rpc.send(Input::FollowUp(FIX), deadline()).await,
        Err(Fault::NotEligible)
    );
    peer.event(json!({"type":"agent_settled", "aborted":false}))
        .await;
    let settled = observe(&mut rpc, |s| s.phase == Phase::Settled { aborted: false }).await;
    assert_eq!(settled.hold, None);
    assert!(!format!("{settled:?}").contains("private"));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn one_explicit_follow_up_only_during_the_verified_turn() {
    let (mut rpc, mut peer) = fresh().await;
    assert_eq!(
        rpc.send(Input::FollowUp(FIX), deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
    let (mut rpc, mut peer) = active().await;
    let (receipt, ()) = tokio::join!(rpc.send(Input::FollowUp(FIX), deadline()), async {
        peer.inspect(state(true)).await;
        let command = peer.command("follow_up").await;
        peer.event(json!({"type":"queue_update", "steering":[], "followUp":[FIX]}))
            .await;
        peer.reply(&command, json!({"disposition":"queued"})).await;
    });
    assert_eq!(receipt, Ok(Receipt::Queued));
    assert_eq!(rpc.snapshot().queue, Queue::FollowUp);
    assert_eq!(
        rpc.send(Input::Steer(FIX), deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn handled_rejected_and_queued_do_not_grant_another_prompt() {
    for (kind, expected) in [
        ("handled", Receipt::Handled),
        ("rejected", Receipt::Rejected),
        ("queued", Receipt::Queued),
    ] {
        let (mut rpc, mut peer) = fresh().await;
        let (receipt, ()) = tokio::join!(rpc.send(Input::Prompt(PROMPT), deadline()), async {
            let command = peer.prompt().await;
            if kind == "rejected" {
                peer.event(json!({"type":"response", "command":"prompt", "id":command["id"], "success":false, "error":"private details"})).await;
            } else {
                peer.reply(&command, json!({"disposition":kind})).await;
            }
        });
        assert_eq!(receipt, Ok(expected));
        assert_eq!(rpc.snapshot().prompt.receipt, Some(expected));
        assert!(!format!("{:?}", rpc.snapshot()).contains("private"));
        assert_eq!(
            rpc.send(Input::Prompt(PROMPT), deadline()).await,
            Err(Fault::NotEligible)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn exact_binding_and_quiet_initial_state_are_mandatory() {
    let mut wrong = binding();
    wrong.cwd.push_str("-other");
    let result = PiRpc::connect(
        io::sink(),
        io::empty(),
        wrong,
        Path::new("/work"),
        deadline(),
    )
    .await;
    assert_eq!(result.err(), Some(Fault::Identity));
    for (key, value, fault) in [
        ("sessionId", json!("other"), Fault::Identity),
        (
            "sessionFile",
            json!("/private/other.jsonl"),
            Fault::Identity,
        ),
        ("sessionFile", Value::Null, Fault::Protocol),
        (
            "model",
            json!({"provider":"fixture", "id":"fake", "baseUrl":"different"}),
            Fault::Identity,
        ),
        ("autoCompactionEnabled", json!(true), Fault::Identity),
        ("isStreaming", json!(true), Fault::NotEligible),
        ("isCompacting", json!(true), Fault::NotEligible),
        ("pendingMessageCount", json!(1), Fault::NotEligible),
        ("messageCount", json!(2), Fault::NotEligible),
    ] {
        let mut initial = state(false);
        initial[key] = value;
        let (rpc, mut peer) = connect(binding(), initial).await;
        assert_eq!(rpc.err(), Some(fault), "{key}");
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn reopen_is_inspection_only_even_if_history_is_empty() {
    for messages in [0, 5] {
        let mut binding = binding();
        binding.open = Open::Observe {
            file: "/private/a.jsonl".into(),
            messages,
        };
        let mut initial = state(false);
        initial["messageCount"] = json!(messages);
        let (rpc, mut peer) = connect(binding, initial.clone()).await;
        let mut rpc = rpc.unwrap();
        let (inspection, ()) = tokio::join!(rpc.inspect(deadline()), peer.inspect(initial));
        assert_eq!(inspection.unwrap().messages, messages);
        assert_eq!(rpc.snapshot().hold, Some(Hold::ReadOnly));
        assert_eq!(
            rpc.send(Input::Prompt(PROMPT), deadline()).await,
            Err(Fault::NotEligible)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn create_pins_the_first_generated_file_without_accepting_siblings_or_aliases() {
    let create = || Binding {
        open: Open::Create {
            directory: "/private".into(),
        },
        ..binding()
    };
    let filename = "/private/2026-12-15T17-10-33-012Z_fixture.jsonl";
    for invalid in [
        filename.replace("/private/", "/private-old/"),
        filename.replace("/private/", "/private/nested/"),
        filename.replace("/private/", "/private/../private/"),
        filename.replace("fixture", "different"),
        filename.replace("2026-12", "2026-13"),
        filename.replace(".jsonl", ".jsonl.bak"),
    ] {
        let mut initial = state(false);
        initial["sessionFile"] = json!(invalid);
        let (rpc, _) = connect(create(), initial).await;
        assert_eq!(rpc.err(), Some(Fault::Identity));
    }
    let mut initial = state(false);
    initial["sessionFile"] = json!(filename);
    let (rpc, mut peer) = connect(create(), initial.clone()).await;
    let mut rpc = rpc.unwrap();
    assert_eq!(rpc.session_file().as_deref(), Some(filename));
    initial["sessionFile"] = json!(filename.replace("012Z", "013Z"));
    let (result, ()) = tokio::join!(
        rpc.send(Input::Prompt(PROMPT), deadline()),
        peer.inspect(initial)
    );
    assert_eq!(result, Err(Fault::Identity));
    assert_eq!(rpc.session_file().as_deref(), Some(filename));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn workspace_edit_needs_its_own_matching_result_and_is_not_settlement() {
    for (id, failed) in [("one", false), ("other", false), ("one", true)] {
        let (mut rpc, mut peer) = active().await;
        peer.event(json!({"type":"message_update", "assistantMessageEvent":{"type":"toolcall_start", "id":"one", "toolName":"workspace_edit"}})).await;
        peer.event(
            json!({"type":"message_end", "message":{"role":"assistant", "stopReason":"toolUse"}}),
        )
        .await;
        peer.event(
            json!({"type":"tool_execution_start", "toolName":"workspace_edit", "toolCallId":"one"}),
        )
        .await;
        let running = observe(&mut rpc, |s| s.workspace_edit == Activity::Active).await;
        assert!(!running.can_correct());
        peer.event(json!({"type":"tool_execution_end", "toolName":"workspace_edit", "toolCallId":id, "isError":failed})).await;
        let tool = json!({"role":"toolResult", "toolName":"workspace_edit", "toolCallId":id, "isError":failed});
        peer.event(json!({"type":"message_end", "message":tool}))
            .await;
        peer.event(json!({"type":"turn_end", "message":{"role":"assistant", "stopReason":"toolUse"}, "toolResults":[tool]})).await;
        let observed = observe(&mut rpc, |s| s.phase == Phase::BetweenTurns).await;
        if id == "other" {
            assert_eq!(observed.hold, Some(Hold::Child));
        } else if failed {
            assert_eq!(observed.failure, Some(Failure::Tool));
            assert_eq!(observed.workspace_edit, Activity::Failed);
        } else {
            assert_eq!(observed.hold, None);
            assert_eq!(observed.failure, None);
            assert_eq!(observed.workspace_edit, Activity::Finished);
            peer.event(json!({"type":"turn_start"})).await;
            observe(&mut rpc, Snapshot::can_correct).await;
        }
    }
}

#[tokio::test]
async fn preflight_refuses_a_changed_file_or_a_turn_that_finished_during_inspection() {
    for stale in [true, false] {
        let (mut rpc, mut peer) = active().await;
        let (result, ()) = tokio::join!(rpc.send(Input::Steer(FIX), deadline()), async {
            let command = peer.command("get_state").await;
            let mut data = state(true);
            if stale {
                data["sessionFile"] = json!("/private/other.jsonl");
            } else {
                peer.event(json!({"type":"turn_end", "message":{"role":"assistant", "stopReason":"stop"}, "toolResults":[]})).await;
                peer.event(json!({"type":"turn_start"})).await;
            }
            peer.reply(&command, data).await;
        });
        assert_eq!(
            result,
            Err(if stale {
                Fault::Identity
            } else {
                Fault::NotEligible
            })
        );
        assert_eq!(rpc.snapshot().correction.receipt, None);
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn wrong_command_id_disposition_or_queue_content_poison_the_connection() {
    for fault in ["command", "id", "disposition", "queue"] {
        let (mut rpc, mut peer) = active().await;
        let (result, ()) = tokio::join!(rpc.send(Input::Steer(FIX), deadline()), async {
            peer.inspect(state(true)).await;
            let mut command = peer.command("steer").await;
            match fault {
                "command" => command["type"] = json!("prompt"),
                "id" => command["id"] = json!("past"),
                "queue" => {
                    peer.event(json!({"type":"queue_update", "steering":["other"], "followUp":[]}))
                        .await;
                    return;
                }
                _ => (),
            }
            let disposition = if fault == "disposition" {
                "started"
            } else {
                "queued"
            };
            peer.reply(&command, json!({"disposition":disposition}))
                .await;
        });
        assert_eq!(result, Err(Fault::Protocol));
        assert_eq!(rpc.snapshot().correction.receipt, Some(Receipt::Unknown));
        assert_eq!(
            rpc.send(Input::Steer(FIX), deadline()).await,
            Err(Fault::Protocol)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn lost_receipt_keeps_queue_evidence_but_a_late_reply_cannot_reopen_the_writer() {
    let (mut rpc, mut peer) = active().await;
    let end = Instant::now() + Duration::from_millis(150);
    let (result, command) = tokio::join!(rpc.send(Input::Steer(FIX), end), async {
        peer.inspect(state(true)).await;
        let command = peer.command("steer").await;
        peer.event(json!({"type":"queue_update", "steering":[FIX], "followUp":[]}))
            .await;
        command
    });
    assert_eq!(result, Err(Fault::Deadline));
    peer.reply(&command, json!({"disposition":"queued"})).await;
    assert_eq!(rpc.snapshot().queue, Queue::Steering);
    assert_eq!(rpc.snapshot().correction.receipt, Some(Receipt::Unknown));
    assert_eq!(
        rpc.send(Input::Steer(FIX), deadline()).await,
        Err(Fault::Deadline)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn interrupted_correction_does_not_finish_a_backpressured_frame_on_a_later_turn() {
    let (mut rpc, mut peer) = active().await;
    let correction = "x".repeat(2048);
    let (result, ()) = tokio::join!(rpc.send(Input::Steer(&correction), deadline()), async {
        peer.inspect(state(true)).await;
        assert_eq!(peer.commands.read_u8().await.unwrap(), b'{');
        peer.event(json!({"type":"turn_end", "message":{"role":"assistant", "stopReason":"stop"}, "toolResults":[]})).await;
        peer.event(json!({"type":"turn_start"})).await;
    });
    assert_eq!(result, Err(Fault::Interrupted));
    assert_eq!(rpc.snapshot().correction.receipt, Some(Receipt::Unknown));
    assert_eq!(
        rpc.send(Input::Steer(FIX), deadline()).await,
        Err(Fault::Interrupted)
    );
    drop(rpc);
    let mut rest = Vec::new();
    peer.commands.read_to_end(&mut rest).await.unwrap();
    assert!(!rest.contains(&b'\n'));
}

#[tokio::test]
async fn duplicate_receipts_and_eof_cannot_authorize_a_second_write() {
    for duplicate in [true, false] {
        let (mut rpc, mut peer) = fresh().await;
        let (result, ()) = tokio::join!(rpc.send(Input::Prompt(PROMPT), deadline()), async {
            let command = peer.prompt().await;
            if duplicate {
                peer.reply(&command, json!({"disposition":"started"})).await;
                peer.reply(&command, json!({"disposition":"started"})).await;
            } else {
                peer.events.shutdown().await.unwrap();
            }
        });
        let fault = if duplicate {
            Fault::Protocol
        } else {
            Fault::Closed
        };
        let failed = observe(&mut rpc, |s| s.fault == Some(fault)).await;
        if duplicate {
            assert_eq!(result, Ok(Receipt::Accepted));
            assert_eq!(failed.prompt.receipt, Some(Receipt::Accepted));
        } else {
            assert_eq!(result, Err(Fault::Closed));
            assert_eq!(failed.prompt.receipt, Some(Receipt::Unknown));
        }
        assert_eq!(
            rpc.send(Input::Prompt(PROMPT), deadline()).await,
            Err(fault)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn invalid_or_expired_input_sends_nothing() {
    let (mut rpc, mut peer) = fresh().await;
    for text in ["  ", " /command", &"x".repeat(MAX_INPUT + 1)] {
        assert_eq!(
            rpc.send(Input::Prompt(text), deadline()).await,
            Err(Fault::InvalidInput)
        );
    }
    assert_eq!(
        rpc.send(Input::Prompt(PROMPT), Instant::now()).await,
        Err(Fault::Deadline)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn cancelling_a_partial_write_never_finishes_or_repeats_the_frame() {
    let (mut rpc, mut peer) = fresh().await;
    let long = "x".repeat(2048);
    tokio::select! {
        result = rpc.send(Input::Prompt(&long), deadline()) => panic!("unexpected {result:?}"),
        () = async {
            peer.inspect(state(false)).await;
            assert_eq!(peer.commands.read_u8().await.unwrap(), b'{');
        } => (),
    }
    assert_eq!(rpc.snapshot().prompt.receipt, Some(Receipt::Unknown));
    assert_eq!(
        rpc.send(Input::Prompt(&long), deadline()).await,
        Err(Fault::Cancelled)
    );
    drop(rpc);
    let mut rest = Vec::new();
    peer.commands.read_to_end(&mut rest).await.unwrap();
    assert!(!rest.contains(&b'\n'));
}

#[tokio::test]
async fn drains_idle_events_and_keeps_unsupported_questions_and_tool_failures_visible() {
    let (mut rpc, mut peer) = active().await;
    for _ in 0..200 {
        peer.event(json!({"type":"message_update", "assistantMessageEvent":{"type":"text_delta", "delta":"private text"}})).await;
    }
    peer.event(json!({"type":"tool_execution_start", "toolName":"private", "toolCallId":"test"}))
        .await;
    observe(&mut rpc, |s| s.hold == Some(Hold::Child)).await;
    peer.event(json!({"type":"tool_execution_end", "toolName":"private", "toolCallId":"test", "isError":true}))
        .await;
    peer.event(json!({"type":"extension_ui_request", "id":"private", "method":"confirm", "message":"private question"})).await;
    let snapshot = observe(&mut rpc, |s| s.hold == Some(Hold::UnsupportedQuestion)).await;
    assert_eq!(snapshot.failure, Some(Failure::Tool));
    assert!(!format!("{snapshot:?}").contains("private"));
    assert_eq!(
        rpc.send(Input::Steer(FIX), deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn retries_compaction_and_failed_assistant_survive_aborted_settlement() {
    let (mut rpc, mut peer) = active().await;
    peer.event(json!({"type":"message_end", "message":{"role":"assistant", "stopReason":"error", "errorMessage":"private"}})).await;
    peer.event(json!({"type":"agent_end", "messages":[], "willRetry":true}))
        .await;
    observe(&mut rpc, |s| s.retry == Activity::Active).await;
    peer.event(json!({"type":"auto_retry_start"})).await;
    peer.event(json!({"type":"auto_retry_end", "success":false, "finalError":"private"}))
        .await;
    peer.event(json!({"type":"compaction_start"})).await;
    observe(&mut rpc, |s| s.compaction == Activity::Active).await;
    peer.event(json!({"type":"compaction_end", "aborted":false, "willRetry":false, "errorMessage":"private"})).await;
    peer.event(json!({"type":"agent_settled", "aborted":true}))
        .await;
    let snapshot = observe(&mut rpc, |s| s.phase == Phase::Settled { aborted: true }).await;
    assert_eq!(snapshot.failure, Some(Failure::Assistant));
    assert_eq!(snapshot.retry, Activity::Failed);
    assert_eq!(snapshot.compaction, Activity::Failed);
    assert!(!snapshot.can_correct());
    assert!(!format!("{snapshot:?}").contains("private"));
}

#[tokio::test]
async fn malformed_oversized_or_truncated_frames_and_eof_close_admission() {
    for (frame, fault) in [
        (b"not json\n".to_vec(), Fault::Protocol),
        (br#"{"type":"agent_start"}"#.to_vec(), Fault::Protocol),
        (vec![b'x'; MAX_RECORD + 1], Fault::FrameTooLarge),
        (Vec::new(), Fault::Closed),
    ] {
        let (mut rpc, mut peer) = fresh().await;
        peer.events.write_all(&frame).await.unwrap();
        peer.events.shutdown().await.unwrap();
        observe(&mut rpc, |s| s.fault == Some(fault)).await;
        assert_eq!(
            rpc.send(Input::Prompt(PROMPT), deadline()).await,
            Err(fault)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}
