use std::time::Duration;

use serde_json::Value;
use tokio::io::{
    AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex, split,
};
use tokio::time::timeout;

use super::synthetic::{Decision, Kind, Question, Stop, Turn};
use super::*;

type Peer = BufReader<DuplexStream>;
const WAIT: Duration = Duration::from_secs(3);

fn deadline() -> Instant {
    Instant::now() + WAIT
}

fn pair() -> (DuplexStream, Peer) {
    let (client, server) = duplex(128 * 1024);
    (client, BufReader::new(server))
}

fn bind(client: DuplexStream) -> AgyAcp<impl AsyncRead + Unpin, impl AsyncWrite + Unpin> {
    let (read, write) = split(client);
    let cwd = Path::new("/fixture");
    AgyAcp::bind(write, read, cwd, cwd, EXECUTABLE_SHA256, deadline()).unwrap()
}

async fn receive(peer: &mut Peer) -> Value {
    let mut line = String::new();
    timeout(WAIT, peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let value: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(value["jsonrpc"], "2.0");
    value
}

async fn send(peer: &mut Peer, frame: Value) {
    let line = format!("{frame}\n");
    peer.get_mut().write_all(line.as_bytes()).await.unwrap();
}

async fn assert_quiet(mut peer: Peer) {
    let mut bytes = Vec::new();
    assert_eq!(
        timeout(WAIT, peer.read_to_end(&mut bytes))
            .await
            .unwrap()
            .unwrap(),
        0
    );
}

fn initialized(id: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":1,
        "agentInfo":{"name":"Antigravity ACP Server","version":"1.5.30"},
        "agentCapabilities":{"sessionCapabilities":{"resume":{}}}}})
}

async fn handshake(peer: &mut Peer) -> Value {
    let init = receive(peer).await;
    assert_eq!(init["method"], "initialize");
    assert_eq!(init["params"]["protocolVersion"], 1);
    assert_eq!(init["params"]["clientCapabilities"], json!({}));
    send(peer, initialized(init["id"].clone())).await;
    let new = receive(peer).await;
    assert_eq!(new["method"], "session/new");
    assert_eq!(new["params"], json!({"cwd":"/fixture","mcpServers":[]}));
    assert_ne!(new["id"], init["id"]);
    new["id"].clone()
}

#[test]
fn rejects_bad_binding_and_unqualified_verbs() {
    for (expected, observed, digest) in [
        ("/a", "/b", EXECUTABLE_SHA256),
        ("/a", "/a", "other"),
        ("/a/../b", "/a/../b", EXECUTABLE_SHA256),
        ("x", "x", EXECUTABLE_SHA256),
    ] {
        let (read, write) = duplex(32);
        assert!(matches!(
            AgyAcp::bind(
                write,
                read,
                Path::new(expected),
                Path::new(observed),
                digest,
                deadline()
            ),
            Err(Fault::Identity)
        ));
    }
    for verb in [
        Verb::Start,
        Verb::Resume,
        Verb::ObserveSession,
        Verb::Prompt,
        Verb::Correct,
        Verb::Permission,
        Verb::Stop,
    ] {
        assert_eq!(verb.require_supported(), Err(Fault::Unverified));
    }
}

#[tokio::test]
async fn probe_is_one_shot_even_on_unexpected_success_or_other_error() {
    for (body, expected) in [
        (
            json!({"error":{"code":-32000,"message":"Authentication required"}}),
            ProbeResult::AuthenticationRequired,
        ),
        (
            json!({"error":{"code":-32000,"message":"private error"}}),
            ProbeResult::OtherError,
        ),
        (
            json!({"error":{"code":-32001,"message":"Authentication required"}}),
            ProbeResult::OtherError,
        ),
        (
            json!({"result":{"sessionId":"private session"}}),
            ProbeResult::UnexpectedSession,
        ),
    ] {
        let (client, mut peer) = pair();
        let mut rpc = bind(client);
        assert_eq!(rpc.probe_signed_out().await, Err(Fault::NotEligible));
        let (response, ()) = tokio::join!(
            async {
                rpc.initialize().await.unwrap();
                rpc.probe_signed_out().await
            },
            async {
                let mut response = body;
                response["id"] = handshake(&mut peer).await;
                response["jsonrpc"] = json!("2.0");
                send(&mut peer, response).await;
            }
        );
        assert_eq!(response, Ok(expected));
        let view = rpc.snapshot();
        assert!(view.negotiated);
        assert_eq!(view.new_session, Delivery::Replied);
        assert!(!format!("{view:?}").contains("private"));
        assert_eq!(rpc.probe_signed_out().await, Err(Fault::NotEligible));
        assert_eq!(rpc.initialize().await, Err(Fault::NotEligible));
        drop(rpc);
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn wrong_runtime_schema_id_or_ambiguous_reply_never_enables_session_new() {
    for (field, value, fault) in [
        (
            "/result/agentInfo/version",
            json!("1.5.31"),
            Fault::Identity,
        ),
        ("/result/agentInfo/name", json!("other"), Fault::Identity),
        ("/result/protocolVersion", json!(2), Fault::Identity),
        ("/result/agentCapabilities", json!(false), Fault::Protocol),
        ("/jsonrpc", json!("1.0"), Fault::Protocol),
        ("/id", json!("0"), Fault::Protocol),
        (
            "/error",
            json!({"code":0,"message":"private"}),
            Fault::Protocol,
        ),
    ] {
        let (client, mut peer) = pair();
        let mut rpc = bind(client);
        let (result, ()) = tokio::join!(rpc.initialize(), async {
            let init = receive(&mut peer).await;
            let mut reply = initialized(init["id"].clone());
            if field == "/error" {
                reply["error"] = value;
            } else {
                *reply.pointer_mut(field).unwrap() = value;
            }
            send(&mut peer, reply).await;
        });
        assert_eq!(result, Err(fault));
        assert_eq!(rpc.probe_signed_out().await, Err(Fault::NotEligible));
        drop(rpc);
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn mismatched_id_and_positional_error_are_not_refusal_evidence() {
    for wrong_id in [true, false] {
        let (client, mut peer) = pair();
        let mut rpc = bind(client);
        let (result, ()) = tokio::join!(
            async {
                rpc.initialize().await.unwrap();
                rpc.probe_signed_out().await
            },
            async {
                let id = handshake(&mut peer).await.as_u64().unwrap();
                let reply = if wrong_id {
                    json!({"jsonrpc":"2.0","id":id+1,"error":{"code":-32000,"message":"Authentication required"}})
                } else {
                    json!({"jsonrpc":"2.0","id":id,"error":[-32000,"Authentication required"]})
                };
                send(&mut peer, reply).await;
            }
        );
        assert_eq!(result, Err(Fault::Protocol));
        assert_eq!(rpc.snapshot().new_session, Delivery::MaybeDelivered);
        assert_eq!(rpc.snapshot().result, None);
        assert_eq!(rpc.probe_signed_out().await, Err(Fault::NotEligible));
        drop(rpc);
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn cancellation_after_new_write_freezes_delivery_despite_late_refusal() {
    let (client, mut peer) = pair();
    let mut rpc = bind(client);
    let id = tokio::select! {
        _ = async {rpc.initialize().await.unwrap();rpc.probe_signed_out().await} => panic!("unexpected reply"),
        id = handshake(&mut peer) => id,
    };
    send(&mut peer,json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"Authentication required"}})).await;
    assert_eq!(rpc.snapshot().new_session, Delivery::MaybeDelivered);
    assert_eq!(rpc.snapshot().fault, Some(Fault::Cancelled));
    assert_eq!(rpc.probe_signed_out().await, Err(Fault::NotEligible));
    drop(rpc);
    assert_quiet(peer).await;
}

#[tokio::test]
async fn truncated_oversized_or_missing_reply_is_not_authentication_evidence() {
    for (bytes, fault) in [
        (vec![], Fault::Closed),
        (vec![b'{'], Fault::Protocol),
        (vec![b'x'; 65537], Fault::FrameTooLarge),
    ] {
        let (client, mut peer) = pair();
        let mut rpc = bind(client);
        let (result, ()) = tokio::join!(
            async {
                rpc.initialize().await.unwrap();
                rpc.probe_signed_out().await
            },
            async {
                handshake(&mut peer).await;
                peer.get_mut().write_all(&bytes).await.unwrap();
                peer.get_mut().shutdown().await.unwrap();
            }
        );
        assert_eq!(result, Err(fault));
        assert_eq!(rpc.snapshot().new_session, Delivery::MaybeDelivered);
        assert_eq!(rpc.snapshot().result, None);
    }
}

#[tokio::test]
async fn stalled_partial_write_expires_without_replay() {
    let (client, mut peer) = duplex(1);
    let (read, write) = split(client);
    let cwd = Path::new("/fixture");
    let mut rpc = AgyAcp::bind(
        write,
        read,
        cwd,
        cwd,
        EXECUTABLE_SHA256,
        Instant::now() + Duration::from_millis(50),
    )
    .unwrap();
    assert_eq!(rpc.initialize().await, Err(Fault::Deadline));
    assert_eq!(rpc.snapshot().initialize, Delivery::MaybeDelivered);
    assert_eq!(rpc.initialize().await, Err(Fault::NotEligible));
    drop(rpc);
    assert_eq!(peer.read_u8().await.unwrap(), b'{');
    assert_quiet(BufReader::new(peer)).await;
}

fn session(id: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":{"sessionId":"synthetic","modes":{"currentModeId":"plan","availableModes":[{"id":"plan","name":"Plan"}]}}})
}

async fn turn() -> (Turn, Peer, Value) {
    let (client, mut peer) = pair();
    let (turn, id) = tokio::join!(
        Turn::start(client, "synthetic", "Fixture", deadline()),
        async {
            let id = handshake(&mut peer).await;
            send(&mut peer, session(id)).await;
            let prompt = receive(&mut peer).await;
            assert_eq!(prompt["method"], "session/prompt");
            assert_eq!(
                prompt["params"],
                json!({"sessionId":"synthetic","prompt":[{"type":"text","text":"Fixture"}]})
            );
            prompt["id"].clone()
        }
    );
    (turn.unwrap(), peer, id)
}

fn update(body: Value) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"synthetic","update":body}})
}

fn tool() -> Value {
    update(
        json!({"sessionUpdate":"tool_call","toolCallId":"a","title":"Pick","kind":"other","status":"pending"}),
    )
}

fn status(status: &str) -> Value {
    update(json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":status}))
}

fn offer() -> Value {
    json!({"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"synthetic","toolCall":{"toolCallId":"a","title":"Pick"},
        "options":[{"optionId":"blue","name":"Blue","kind":"allow_once"},{"optionId":"no","name":"Decline","kind":"reject_once"}]}})
}

fn terminal(id: Value, reason: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":reason}})
}

async fn observe(turn: &mut Turn, peer: &mut Peer, event: Value) {
    send(peer, event).await;
    turn.advance().await.unwrap();
}

async fn asked() -> (Turn, Peer, Value, Question) {
    let (mut turn, mut peer, id) = turn().await;
    observe(&mut turn, &mut peer, tool()).await;
    observe(&mut turn, &mut peer, offer()).await;
    let question = turn.question().unwrap();
    (turn, peer, id, question)
}

async fn finish(turn: &mut Turn, peer: &mut Peer, event: Value) {
    observe(turn, peer, event).await;
    assert!(!turn.evidence().clean_terminal());
    peer.get_mut().shutdown().await.unwrap();
    turn.advance().await.unwrap();
}

#[tokio::test]
async fn synthetic_checks_exact_session_and_effective_mode_before_prompt() {
    for path in [
        "/result/sessionId",
        "/result/modes/currentModeId",
        "/result/modes/availableModes/0/id",
    ] {
        let (client, mut peer) = pair();
        let (result, ()) = tokio::join!(
            Turn::start(client, "synthetic", "Fixture", deadline()),
            async {
                let mut reply = session(handshake(&mut peer).await);
                *reply.pointer_mut(path).unwrap() = json!("other");
                send(&mut peer, reply).await;
            }
        );
        assert!(matches!(result, Err(Fault::Identity)));
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn synthetic_exact_once_choice_and_clean_terminal() {
    let (mut turn, mut peer, id, q) = asked().await;
    let (_, _, _, foreign) = asked().await;
    assert_eq!(q.tool(), ("a", "Pick"));
    let selected = &q.options()[0];
    assert_eq!(selected.option_id, "blue");
    assert_eq!(selected.name, "Blue");
    assert!(selected.kind == Kind::AllowOnce);
    let mut changed = selected.clone();
    changed.kind = Kind::RejectOnce;
    assert_eq!(
        turn.answer(&q, Decision::Select(&changed), deadline())
            .await,
        Err(Fault::NotEligible)
    );
    changed.option_id = "unknown".into();
    assert_eq!(
        turn.answer(&q, Decision::Select(&changed), deadline())
            .await,
        Err(Fault::NotEligible)
    );
    assert_eq!(
        turn.answer(&foreign, Decision::Select(selected), deadline())
            .await,
        Err(Fault::NotEligible)
    );
    assert_eq!(
        turn.answer(&q, Decision::Select(selected), Instant::now())
            .await,
        Err(Fault::NotEligible)
    );
    turn.answer(&q, Decision::Select(selected), deadline())
        .await
        .unwrap();
    assert_eq!(
        receive(&mut peer).await,
        json!({"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"selected","optionId":"blue"}}})
    );
    assert_eq!(
        turn.answer(&q, Decision::Cancel, deadline()).await,
        Err(Fault::NotEligible)
    );
    observe(&mut turn, &mut peer, status("in_progress")).await;
    observe(&mut turn, &mut peer, status("completed")).await;
    observe(&mut turn,&mut peer,update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"private"}}))).await;
    finish(&mut turn, &mut peer, terminal(id, "end_turn")).await;
    let evidence = turn.evidence();
    assert!(evidence.clean_terminal() && evidence.message_seen);
    assert_eq!(evidence.prompt, Delivery::Replied);
    assert_eq!(evidence.answer, Delivery::MaybeDelivered);
    assert!(!format!("{evidence:?}").contains("private"));
    drop(turn);
    assert_quiet(peer).await;
}

#[tokio::test]
async fn synthetic_wrong_scope_duplicate_and_persistent_choices_fail_closed() {
    for (path, value) in [
        ("/params/toolCall/toolCallId", json!("b")),
        ("/params/toolCall/title", json!("Other")),
        ("/params/sessionId", json!("other")),
        ("/params/options/1/optionId", json!("blue")),
        ("/params/options/0/kind", json!("allow_always")),
        ("/id", Value::Null),
        ("/params/options", json!([])),
    ] {
        let (mut turn, mut peer, _) = turn().await;
        observe(&mut turn, &mut peer, tool()).await;
        let mut ask = offer();
        *ask.pointer_mut(path).unwrap() = value;
        send(&mut peer, ask).await;
        assert_eq!(turn.advance().await, Err(Fault::Protocol));
        assert!(turn.question().is_none());
        drop(turn);
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn synthetic_pending_stop_and_permission_cancel_have_distinct_frames() {
    for stop in [true, false] {
        let (mut turn, mut peer, id, q) = asked().await;
        if stop {
            turn.cancel(deadline()).await.unwrap();
            assert_eq!(
                receive(&mut peer).await,
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"synthetic"}})
            );
            assert_eq!(turn.cancel(deadline()).await, Err(Fault::NotEligible));
        } else {
            turn.answer(&q, Decision::Cancel, deadline()).await.unwrap();
            assert_eq!(
                receive(&mut peer).await,
                json!({"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"cancelled"}}})
            );
        }
        finish(&mut turn, &mut peer, terminal(id, "cancelled")).await;
        assert_eq!(turn.evidence().stop, Some(Stop::Cancelled));
        assert_eq!(
            turn.answer(&q, Decision::Cancel, deadline()).await,
            Err(Fault::NotEligible)
        );
        assert!(!turn.evidence().clean_terminal());
        drop(turn);
        assert_quiet(peer).await;
    }
}

#[tokio::test]
async fn synthetic_refusal_limits_and_remote_error_are_not_clean_turns() {
    for (reason, stop) in [
        ("refusal", Stop::Refusal),
        ("max_tokens", Stop::MaxTokens),
        ("max_turn_requests", Stop::MaxTurnRequests),
    ] {
        let (mut turn, mut peer, id) = turn().await;
        finish(&mut turn, &mut peer, terminal(id, reason)).await;
        assert_eq!(turn.evidence().stop, Some(stop));
        assert!(!turn.evidence().clean_terminal());
    }
    let (mut turn, mut peer, id) = turn().await;
    finish(
        &mut turn,
        &mut peer,
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-1,"message":"private"}}),
    )
    .await;
    assert!(turn.evidence().remote_error && !turn.evidence().clean_terminal());
    assert_eq!(turn.evidence().prompt, Delivery::Replied);
}

#[tokio::test]
async fn synthetic_denied_failed_incomplete_and_waiting_survive_end_turn() {
    for case in ["denied", "failed", "pending", "waiting", "execute"] {
        let (mut turn, mut peer, id) = turn().await;
        let mut call = tool();
        if case == "execute" {
            call["params"]["update"]["kind"] = json!("execute");
        }
        observe(&mut turn, &mut peer, call).await;
        if case == "denied" {
            observe(&mut turn, &mut peer, offer()).await;
            let q = turn.question().unwrap();
            turn.answer(&q, Decision::Select(&q.options()[1]), deadline())
                .await
                .unwrap();
            assert_eq!(
                receive(&mut peer).await["result"]["outcome"]["optionId"],
                "no"
            );
        }
        if case != "pending" {
            let mut event = status(if case == "failed" {
                "failed"
            } else {
                "completed"
            });
            if case == "waiting" {
                event["params"]["update"]["rawOutput"] = json!({"status":"WAITING"});
            }
            observe(&mut turn, &mut peer, event).await;
        }
        finish(&mut turn, &mut peer, terminal(id, "end_turn")).await;
        let view = turn.evidence();
        assert!(!view.clean_terminal());
        assert_eq!(view.failed_tool, case == "failed");
        assert_eq!(view.denied, case == "denied");
        assert_eq!(
            view.background_unverified,
            matches!(case, "waiting" | "execute")
        );
        assert_eq!(view.active_tools, usize::from(case == "pending"));
    }
}

#[tokio::test]
async fn synthetic_queued_terminal_preempts_answer_and_loss_never_resends() {
    let (mut first, mut peer, id, q) = asked().await;
    send(&mut peer, terminal(id, "cancelled")).await;
    assert_eq!(
        first.answer(&q, Decision::Cancel, deadline()).await,
        Err(Fault::Interrupted)
    );
    assert_eq!(first.evidence().answer, Delivery::NotSent);
    drop(first);
    assert_quiet(peer).await;

    let (mut turn, mut peer, _, q) = asked().await;
    turn.answer(&q, Decision::Select(&q.options()[0]), deadline())
        .await
        .unwrap();
    receive(&mut peer).await;
    observe(&mut turn, &mut peer, status("completed")).await;
    peer.get_mut().shutdown().await.unwrap();
    assert_eq!(turn.advance().await, Err(Fault::Closed));
    assert_eq!(turn.evidence().answer, Delivery::MaybeDelivered);
    assert_eq!(turn.evidence().prompt, Delivery::MaybeDelivered);
    assert_eq!(
        turn.answer(&q, Decision::Cancel, deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(turn);
    assert_quiet(peer).await;
}

#[tokio::test]
async fn synthetic_reused_request_id_cannot_authorize_a_different_tool() {
    let (mut turn, mut peer, _, q) = asked().await;
    turn.answer(&q, Decision::Select(&q.options()[0]), deadline())
        .await
        .unwrap();
    receive(&mut peer).await;
    observe(&mut turn, &mut peer, status("completed")).await;
    let mut next = tool();
    next["params"]["update"]["toolCallId"] = json!("b");
    observe(&mut turn, &mut peer, next).await;
    let mut reused = offer();
    reused["params"]["toolCall"]["toolCallId"] = json!("b");
    send(&mut peer, reused).await;
    assert_eq!(turn.advance().await, Err(Fault::Protocol));
    assert!(turn.question().is_none());
    drop(turn);
    assert_quiet(peer).await;
}

#[tokio::test]
async fn synthetic_tool_limit_and_oversized_frame_fault_by_cause() {
    let (mut first, mut peer, _) = turn().await;
    for i in 0..32 {
        let mut call = tool();
        call["params"]["update"]["toolCallId"] = json!(format!("tool-{i}"));
        observe(&mut first, &mut peer, call).await;
    }
    let mut overflow = tool();
    overflow["params"]["update"]["toolCallId"] = json!("tool-32");
    send(&mut peer, overflow).await;
    assert_eq!(first.advance().await, Err(Fault::ToolLimit));
    assert_eq!(first.evidence().prompt, Delivery::MaybeDelivered);
    assert_eq!(first.cancel(deadline()).await, Err(Fault::ToolLimit));
    drop(first);
    assert_quiet(peer).await;

    let (mut second, mut peer, _) = turn().await;
    peer.get_mut().write_all(&vec![b'x'; 65537]).await.unwrap();
    peer.get_mut().shutdown().await.unwrap();
    assert_eq!(second.advance().await, Err(Fault::FrameTooLarge));
    assert_eq!(second.evidence().prompt, Delivery::MaybeDelivered);
    assert_eq!(second.cancel(deadline()).await, Err(Fault::FrameTooLarge));
    drop(second);
    assert_quiet(peer).await;
}

#[tokio::test]
async fn synthetic_early_foreign_duplicate_and_late_events_poison_the_turn() {
    let mut foreign = tool();
    foreign["params"]["sessionId"] = json!("other");
    for event in [
        foreign,
        offer(),
        status("completed"),
        terminal(json!("other"), "end_turn"),
        update(json!({"sessionUpdate":"current_mode_update","currentModeId":"other"})),
    ] {
        let (mut turn, mut peer, _) = turn().await;
        send(&mut peer, event).await;
        assert!(turn.advance().await.is_err());
        assert!(turn.evidence().fault.is_some());
    }
    let (mut turn, mut peer, id) = turn().await;
    observe(&mut turn, &mut peer, terminal(id.clone(), "end_turn")).await;
    send(&mut peer, terminal(id, "end_turn")).await;
    assert_eq!(turn.advance().await, Err(Fault::Protocol));
    assert!(!turn.evidence().clean_terminal());
}

#[tokio::test]
async fn synthetic_long_healthy_turn_exceeds_old_frame_and_byte_totals() {
    let (mut turn, mut peer, id) = turn().await;
    let chunk = update(json!({
        "sessionUpdate": "agent_message_chunk",
        "content": {"type": "text", "text": "a".repeat(4096)},
    }));
    let wire_len = format!("{chunk}\n").len();
    let total_frames = 400usize;
    assert!(total_frames > 256);
    assert!(total_frames * wire_len > 1024 * 1024);

    for _ in 0..total_frames {
        observe(&mut turn, &mut peer, chunk.clone()).await;
    }
    finish(&mut turn, &mut peer, terminal(id, "end_turn")).await;
    let evidence = turn.evidence();
    assert!(evidence.clean_terminal() && evidence.message_seen);
    assert_eq!(evidence.prompt, Delivery::Replied);
    drop(turn);
    assert_quiet(peer).await;
}
