use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex};
use tokio::time::{Instant, timeout_at};

use super::binding::{CLIENT_NAME, CLIENT_VERSION};
use super::*;

type Client = CodexRpc<DuplexStream>;
const THREAD: &str = "thread-1";
const TURN: &str = "turn-1";
const PROMPT_ID: &str = "client-primary-1";
const STEER_ID: &str = "client-steer-2";
const PROMPT: &str = "LAB_PRIMARY";
const CORRECTION: &str = "LAB_CORRECTION";
const QUESTION_ID: &str = "fixture_color";

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

fn fresh_binding() -> Binding {
    Binding {
        executable_sha256: EXECUTABLE_SHA256.into(),
        schema_sha256: SCHEMA_SHA256.into(),
        cwd: "/work".into(),
        model: "fake".into(),
        provider: "fixture".into(),
        codex_home: "/lab/codex".into(),
        open: Open::Fresh,
    }
}

fn init_result() -> Value {
    json!({
        "userAgent": format!(
            "{CLIENT_NAME}/{RUNTIME} (Linux Unknown; x86_64) dumb ({CLIENT_NAME}; {CLIENT_VERSION})"
        ),
        "codexHome": "/lab/codex",
        "platformFamily": "unix",
        "platformOs": "linux",
    })
}

fn meta(id: &str, status: Value) -> Value {
    json!({
        "id": id,
        "sessionId": id,
        "canAcceptDirectInput":true,"attachedToThreadId":null,"parentThreadId":null,"forkedFromId":null,"turns":[],
        "environments":[{"environmentId":"local","cwd":"/work","runtimeWorkspaceRoots":["/work"]}],
        "model": "fake",
        "modelProvider": "fixture",
        "cwd": "/work",
        "cliVersion": RUNTIME,
        "ephemeral": false,
        "path": format!("/lab/codex/sessions/2026/12/15/rollout-fixture-{id}.jsonl"),
        "status": status,
    })
}

fn envelope(id: &str, status: Value) -> Value {
    json!({
        "thread": meta(id, status),
        "model": "fake",
        "modelProvider": "fixture",
        "cwd": "/work",
        "approvalPolicy": "on-request", "approvalsReviewer":"user", "runtimeWorkspaceRoots":["/work"],
        "sandbox": {"type": "readOnly", "networkAccess": false},
    })
}

fn thread_read(id: &str, status: Value) -> Value {
    json!({"thread": meta(id, status)})
}

fn idle() -> Value {
    json!({"type": "idle"})
}

fn active_status(waiting: bool) -> Value {
    let flags = if waiting {
        json!(["waitingOnUserInput"])
    } else {
        json!([])
    };
    json!({"type": "active", "activeFlags": flags})
}

fn turns_page(rows: &[(&str, &str)]) -> Value {
    json!({
        "data": rows
            .iter()
            .map(|(id, status)| json!({"id": id,"rootTurnId":id,"items":[], "status": status, "error": null}))
            .collect::<Vec<_>>(),
        "nextCursor": null,
    })
}

fn turn_start_result(turn_id: &str) -> Value {
    json!({
        "turn": {
            "id": turn_id, "rootTurnId":turn_id,"items":[],
            "status": "inProgress",
            "error": null,
        }
    })
}

fn status_changed(thread_id: &str, status: Value) -> Value {
    json!({
        "method": "thread/status/changed",
        "params": {"threadId": thread_id, "status": status},
        "emittedAtMs": 1,
    })
}

fn turn_started(thread_id: &str, turn_id: &str) -> Value {
    json!({
        "method": "turn/started",
        "params": {
            "threadId": thread_id,
            "turn": {"id": turn_id, "rootTurnId":turn_id,"items":[], "status": "inProgress", "error": null},
        },
        "emittedAtMs": 1,
    })
}

fn turn_completed(thread_id: &str, turn_id: &str, status: &str, error: Option<Value>) -> Value {
    json!({
        "method": "turn/completed",
        "params": {
            "threadId": thread_id,
            "turn": {"id": turn_id, "rootTurnId":turn_id,"items":[], "status": status, "error": error},
        },
        "emittedAtMs": 1,
    })
}

fn item_user(
    event: &str,
    thread_id: &str,
    turn_id: &str,
    item_id: &str,
    client_id: &str,
    text: &str,
) -> Value {
    json!({
        "method": format!("item/{event}"),
        "params": {
            "threadId": thread_id,
            "turnId": turn_id,
            "item": {
                "id": item_id,
                "type": "userMessage",
                "clientId": client_id,
                "content": [{"type": "text", "text": text}],
            },
        },
        "emittedAtMs": 1,
    })
}

fn item_agent(event: &str, thread_id: &str, turn_id: &str, item_id: &str) -> Value {
    json!({
        "method": format!("item/{event}"),
        "params": {
            "threadId": thread_id,
            "turnId": turn_id,
            "item": {"id": item_id, "type": "agentMessage", "text": "LAB_AFTER_STEER"},
        },
        "emittedAtMs": 1,
    })
}

fn item_tool(event: &str, thread_id: &str, turn_id: &str, item_id: &str, status: &str) -> Value {
    json!({
        "method": format!("item/{event}"),
        "params": {
            "threadId": thread_id,
            "turnId": turn_id,
            "item": {"id": item_id, "type": "commandExecution", "status": status},
        },
        "emittedAtMs": 1,
    })
}

fn question(id: Value, questions: Value) -> Value {
    json!({
        "id": id,
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": THREAD,
            "turnId": TURN,
            "itemId": "call_fixture",
            "questions": questions,
            "isBlocking": true,
            "autoResolutionMs": null,
        },
    })
}

fn offered() -> Value {
    json!([{
        "id": QUESTION_ID,
        "header": "Color",
        "question": "Which fixture color?",
        "isOther": true,
        "isSecret": false,
        "options": [
            {"label": "Blue", "description": "Blue fixture"},
            {"label": "Green", "description": "Green fixture"},
        ],
    }])
}

fn resolved(thread_id: &str, request_id: Value) -> Value {
    json!({
        "method": "serverRequest/resolved",
        "params": {"threadId": thread_id, "requestId": request_id},
        "emittedAtMs": 1,
    })
}

fn native_error(thread_id: &str, turn_id: &str, will_retry: bool) -> Value {
    json!({
        "method": "error",
        "params": {
            "error": {
                "message": "private failure detail",
                "codexErrorInfo": "other",
                "additionalDetails": null,
                "misalignment": null,
            },
            "willRetry": will_retry,
            "threadId": thread_id,
            "turnId": turn_id,
        },
        "emittedAtMs": 1,
    })
}

struct Peer {
    commands: BufReader<DuplexStream>,
    events: DuplexStream,
    ids: Vec<String>,
}

impl Peer {
    fn new(commands: DuplexStream, events: DuplexStream) -> Self {
        Self {
            commands: BufReader::new(commands),
            events,
            ids: Vec::new(),
        }
    }

    async fn next(&mut self) -> Value {
        let mut line = String::new();
        let read = timeout_at(deadline(), self.commands.read_line(&mut line))
            .await
            .expect("command timeout")
            .expect("command read");
        assert_ne!(read, 0, "unexpected EOF");
        serde_json::from_str(&line).expect("command json")
    }

    async fn request(&mut self, method: &str) -> Value {
        let frame = self.next().await;
        assert_eq!(frame["method"], method, "unexpected method {frame}");
        let id = frame["id"].as_str().expect("string request id").to_owned();
        assert!(!self.ids.contains(&id), "request id reused");
        self.ids.push(id);
        frame
    }

    async fn notification(&mut self, method: &str) -> Value {
        let frame = self.next().await;
        assert_eq!(frame["method"], method);
        assert!(frame.get("id").is_none());
        frame
    }

    async fn send(&mut self, value: Value) {
        self.events
            .write_all(format!("{value}\n").as_bytes())
            .await
            .unwrap();
    }

    async fn reply(&mut self, request: &Value, result: Value) {
        self.send(json!({"id": request["id"], "result": result}))
            .await;
    }

    async fn error(&mut self, request: &Value, code: i64) {
        self.send(json!({
            "id": request["id"],
            "error": {"code": code, "message": "private failure detail"},
        }))
        .await;
    }

    async fn raw(&mut self, bytes: &[u8]) {
        self.events.write_all(bytes).await.unwrap();
    }

    async fn no_more_commands(&mut self) {
        let mut rest = Vec::new();
        timeout_at(deadline(), self.commands.read_to_end(&mut rest))
            .await
            .unwrap()
            .unwrap();
        assert!(rest.is_empty(), "unexpected commands: {rest:?}");
    }
}

async fn handshake(peer: &mut Peer, initialize: Value) {
    let init = peer.request("initialize").await;
    assert_eq!(init["params"]["clientInfo"]["name"], CLIENT_NAME);
    assert_eq!(init["params"]["clientInfo"]["version"], CLIENT_VERSION);
    assert_eq!(init["params"]["capabilities"]["experimentalApi"], true);
    peer.reply(&init, initialize).await;
    peer.notification("initialized").await;
}

async fn fresh_connect() -> (Result<Client, Fault>, Peer) {
    let (stdin, commands) = duplex(64 * 1024);
    let (events, stdout) = duplex(64 * 1024);
    let mut peer = Peer::new(commands, events);
    let (result, ()) = tokio::join!(
        CodexRpc::connect(stdin, stdout, fresh_binding(), deadline()),
        async {
            handshake(&mut peer, init_result()).await;
            let start = peer.request("thread/start").await;
            assert_eq!(
                start["params"],
                json!({
                    "cwd": "/work",
                    "model": "fake",
                    "modelProvider": "fixture",
                    "sandbox": "read-only",
                    "approvalPolicy": "on-request",
                    "ephemeral": false,
                    "allowProviderModelFallback": false,
                })
            );
            peer.reply(&start, envelope(THREAD, idle())).await;
            let read = peer.request("thread/read").await;
            assert_eq!(
                read["params"],
                json!({"threadId": THREAD, "includeTurns": false})
            );
            peer.reply(&read, thread_read(THREAD, idle())).await;
        }
    );
    (result, peer)
}

async fn fresh() -> (Client, Peer) {
    let (rpc, peer) = fresh_connect().await;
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
    let (receipt, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
        let start = peer.request("turn/start").await;
        assert_eq!(
            start["params"],
            json!({
                "threadId": THREAD,
                "clientUserMessageId": PROMPT_ID,
                "input": [{"type": "text", "text": PROMPT}],
                "collaborationMode": {"mode": "plan", "settings": {"model": "fake"}},
            })
        );
        peer.reply(&start, turn_start_result(TURN)).await;
        peer.send(status_changed(THREAD, active_status(false)))
            .await;
        peer.send(turn_started(THREAD, TURN)).await;
        peer.send(item_user(
            "started",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
        peer.send(item_user(
            "completed",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
    });
    let receipt = receipt.unwrap();
    assert_eq!(receipt.receipt, Receipt::Accepted);
    assert_eq!(receipt.turn_id.as_deref(), Some(TURN));
    observe(&mut rpc, Snapshot::can_correct).await;
    (rpc, peer)
}

async fn auto_connect(
    binding: Binding,
    mutate: impl Fn(&str, &mut Value) + Send + 'static,
) -> Result<Client, Fault> {
    let (stdin, commands) = duplex(4096);
    let (events, stdout) = duplex(4096);
    let task = tokio::spawn(async move {
        let mut peer = Peer::new(commands, events);
        let mut line = String::new();
        while peer.commands.read_line(&mut line).await.unwrap() != 0 {
            let frame: Value = serde_json::from_str(&line).unwrap();
            line.clear();
            let method = frame["method"].as_str().unwrap();
            let mut result = match method {
                "initialize" => init_result(),
                "initialized" => continue,
                "thread/start" => envelope(THREAD, idle()),
                "thread/resume" => {
                    assert_eq!(frame["params"]["threadId"], THREAD);
                    assert_eq!(frame["params"]["excludeTurns"], true);
                    envelope(THREAD, idle())
                }
                "thread/read" => thread_read(THREAD, idle()),
                "thread/turns/list" => {
                    assert_eq!(
                        frame["params"],
                        json!({"threadId":THREAD,"limit":2,"itemsView":"notLoaded"})
                    );
                    turns_page(&[(TURN, "completed")])
                }
                "thread/items/list" => {
                    assert_eq!(
                        frame["params"],
                        json!({"threadId":THREAD,"turnId":TURN,"limit":8})
                    );
                    json!({"data":[{"turnId":TURN,"item":{"id":"a","type":"userMessage","clientId":PROMPT_ID,"content":[{"type":"text","text":PROMPT}]}},{"turnId":TURN,"item":{"id":"b","type":"agentMessage"}}],"nextCursor":null})
                }
                other => panic!("unexpected method {other}"),
            };
            mutate(method, &mut result);
            peer.reply(&frame, result).await;
        }
    });
    let result = CodexRpc::connect(stdin, stdout, binding, deadline()).await;
    if result.is_err() {
        timeout_at(deadline(), task).await.unwrap().unwrap();
    }
    result
}

#[tokio::test]
async fn initialize_fresh_thread_and_exact_read_are_pinned() {
    let (rpc, mut peer) = fresh_connect().await;
    let rpc = rpc.unwrap();
    let snapshot = rpc.snapshot();
    assert_eq!(snapshot.phase, Phase::Ready);
    assert_eq!(snapshot.thread, ThreadState::Idle);
    assert_eq!(snapshot.prompt.receipt, None);
    assert_eq!(snapshot.fault, None);
    assert_eq!(snapshot.hold, None);
    assert!(snapshot.can_start_turn());
    assert_eq!(rpc.thread_id().as_deref(), Some(THREAD));
    assert!(rpc.question().is_none());
    assert!(!format!("{:?}", snapshot).contains("LAB_PRIMARY"));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn initialize_and_thread_mismatches_fail_closed() {
    for (stage, fault) in [
        ("initialize", Fault::Identity),
        ("thread/start", Fault::Identity),
        ("thread/read", Fault::Identity),
    ] {
        let result = auto_connect(fresh_binding(), move |stage_name, value| {
            if stage_name != stage {
                return;
            }
            match stage_name {
                "initialize" => value["codexHome"] = json!("/lab/other"),
                "thread/start" => value["model"] = json!("other"),
                _ => value["thread"]["cwd"] = json!("/other"),
            }
        })
        .await;
        assert_eq!(result.err(), Some(fault), "{stage}");
    }
    let result = auto_connect(fresh_binding(), |stage, value| {
        if stage == "initialize" {
            value["userAgent"] = json!("other/runtime");
        }
    })
    .await;
    assert_eq!(result.err(), Some(Fault::Identity));
    let result = auto_connect(fresh_binding(), |stage, value| {
        if stage == "thread/start" {
            value["thread"]["cliVersion"] = json!("0.177.0");
        }
    })
    .await;
    assert_eq!(result.err(), Some(Fault::Identity));
    let result = auto_connect(fresh_binding(), |stage, value| {
        if stage == "thread/start" {
            value["thread"]["path"] = json!("/lab/other/sessions/rollout-fixture-thread-1.jsonl");
        }
    })
    .await;
    assert_eq!(result.err(), Some(Fault::Identity));
    let result = auto_connect(fresh_binding(), |stage, value| {
        if stage == "thread/start" {
            value["thread"]["status"] = active_status(false);
        }
    })
    .await;
    assert_eq!(result.err(), Some(Fault::NotEligible));
}

#[tokio::test]
async fn exact_resume_and_read_only_observation_do_not_resend_or_write() {
    let binding = || Binding {
        open: Open::Resume {
            thread_id: THREAD.into(),
            turn_id: TURN.into(),
            primary_id: PROMPT_ID.into(),
            correction_id: None,
        },
        ..fresh_binding()
    };
    let mut rpc = auto_connect(binding(), |_, _| {}).await.unwrap();
    assert_eq!(
        rpc.snapshot().history,
        Some(History {
            outcome: Outcome::Completed,
            user_items: 1,
            agent_items: 1
        })
    );
    assert_eq!(rpc.snapshot().hold, Some(Hold::ReadOnly));
    assert!(!rpc.snapshot().succeeded());
    assert_eq!(
        rpc.start_turn(PROMPT_ID, PROMPT, deadline()).await,
        Err(Fault::NotEligible)
    );
    for case in ["id", "turn", "extra", "page", "item", "client"] {
        let error = auto_connect(binding(), move |method, value| match (method, case) {
            ("thread/resume", "id") => *value = envelope("other", idle()),
            ("thread/turns/list", "turn") => *value = turns_page(&[("other", "completed")]),
            ("thread/turns/list", "extra") => {
                *value = turns_page(&[(TURN, "completed"), ("other", "completed")])
            }
            ("thread/turns/list", "page") => value["nextCursor"] = json!("more"),
            ("thread/items/list", "item") => value["data"][0]["turnId"] = json!("other"),
            ("thread/items/list", "client") => {
                value["data"][0]["item"]["clientId"] = json!("other")
            }
            _ => (),
        })
        .await
        .err();
        assert!(
            matches!(
                error,
                Some(Fault::Identity | Fault::Protocol | Fault::NotEligible)
            ),
            "{case}"
        );
    }
}

#[tokio::test]
async fn offered_question_id_zero_answers_only_exact_choices_and_waits_for_resolution() {
    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, active_status(true))).await;
    peer.send(question(json!(0), offered())).await;
    let offered_snapshot = observe(&mut rpc, |s| s.question == QuestionState::Offered).await;
    assert_eq!(offered_snapshot.hold, None);
    let offer = rpc.question().expect("offered question");
    assert_eq!(offer.id, QUESTION_ID);
    assert_eq!(offer.options.len(), 2);
    assert_eq!(offer.options[0].label, "Blue");
    assert!(!format!("{offer:?}").contains("Blue"));
    assert!(!format!("{offered_snapshot:?}").contains("LAB_PRIMARY"));
    let mut foreign = offer.clone();
    foreign.id = "foreign".into();
    assert_eq!(
        rpc.answer(&foreign, "Blue", deadline()).await,
        Err(Fault::Identity)
    );
    assert_eq!(
        rpc.answer(&offer, "Purple", deadline()).await,
        Err(Fault::InvalidInput)
    );
    assert_eq!(rpc.snapshot().question, QuestionState::Offered);
    let (answer, ()) = tokio::join!(rpc.answer(&offer, "Blue", deadline()), async {
        let frame = peer.next().await;
        assert_eq!(frame["id"], json!(0));
        assert!(frame.get("method").is_none());
        assert_eq!(
            frame["result"],
            json!({"answers": {QUESTION_ID: {"answers": ["Blue"]}}})
        );
        peer.send(resolved(THREAD, json!(0))).await;
    });
    assert_eq!(answer, Ok(Resolution::Resolved));
    let snapshot = rpc.snapshot();
    assert_eq!(snapshot.question, QuestionState::Resolved);
    assert!(!snapshot.succeeded());
    assert!(rpc.question().is_none());
    assert_eq!(
        rpc.answer(&offer, "Blue", deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn question_scope_resolution_loss_and_unsupported_shapes_hold() {
    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, active_status(true))).await;
    peer.send(question(json!(0), offered())).await;
    observe(&mut rpc, |s| s.question == QuestionState::Offered).await;
    let offer = rpc.question().unwrap();
    let (answer, ()) = tokio::join!(rpc.answer(&offer, "Blue", deadline()), async {
        let frame = peer.next().await;
        assert_eq!(frame["id"], json!(0));
        peer.send(resolved(THREAD, json!(1))).await;
    });
    assert_eq!(answer, Err(Fault::Protocol));
    assert_eq!(rpc.snapshot().fault, Some(Fault::Protocol));
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, active_status(true))).await;
    peer.send(question(json!(0), offered())).await;
    observe(&mut rpc, |s| s.question == QuestionState::Offered).await;
    let offer = rpc.question().unwrap();
    let short = Instant::now() + Duration::from_millis(100);
    let (answer, ()) = tokio::join!(rpc.answer(&offer, "Blue", short), async {
        let frame = peer.next().await;
        assert_eq!(frame["id"], json!(0));
    });
    assert_eq!(answer, Err(Fault::Deadline));
    assert_eq!(rpc.snapshot().question, QuestionState::Unconfirmed);
    assert_eq!(rpc.snapshot().fault, Some(Fault::Deadline));
    peer.send(resolved(THREAD, json!(0))).await;
    assert_eq!(
        rpc.answer(&offer, "Blue", deadline()).await,
        Err(Fault::Deadline)
    );
    drop(rpc);
    peer.no_more_commands().await;

    for shape in ["multiple", "secret", "no_options"] {
        let (mut rpc, mut peer) = active().await;
        let questions = match shape {
            "multiple" => json!([
                offered()[0].clone(),
                {"id": "other_question", "header": "Other", "question": "Other?", "isOther": false, "isSecret": false, "options": [{"label": "Yes", "description": "Yes"}]}
            ]),
            "secret" => json!([{
                "id": QUESTION_ID,
                "header": "Color",
                "question": "Which fixture color?",
                "isOther": false,
                "isSecret": true,
                "options": [{"label": "Blue", "description": "Blue fixture"}],
            }]),
            _ => json!([{
                "id": QUESTION_ID,
                "header": "Color",
                "question": "Which fixture color?",
                "isOther": true,
                "isSecret": false,
                "options": null,
            }]),
        };
        peer.send(question(json!(7), questions)).await;
        let snapshot = observe(&mut rpc, |s| s.question == QuestionState::Unsupported).await;
        assert_eq!(snapshot.hold, Some(Hold::UnsupportedQuestion), "{shape}");
        assert!(rpc.question().is_none());
        assert_eq!(
            rpc.answer(&offer, "Blue", deadline()).await,
            Err(Fault::NotEligible)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
    let (mut rpc, mut peer) = active().await;
    peer.send(json!({
        "id": 9,
        "method": "item/commandExecution/requestApproval",
        "params": {"threadId": THREAD, "turnId": TURN, "itemId": "call_fixture"},
    }))
    .await;
    let snapshot = observe(&mut rpc, |s| s.question == QuestionState::Unsupported).await;
    assert_eq!(snapshot.hold, Some(Hold::UnsupportedRequest));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn exact_active_steer_scopes_expected_turn_and_pickup() {
    let (mut rpc, mut peer) = active().await;
    assert_eq!(
        rpc.steer("stale-turn", STEER_ID, CORRECTION, deadline())
            .await,
        Err(Fault::Identity)
    );
    assert_eq!(rpc.snapshot().correction.receipt, None);
    let (receipt, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        let steer = peer.request("turn/steer").await;
        assert_eq!(
            steer["params"],
            json!({
                "threadId": THREAD,
                "expectedTurnId": TURN,
                "clientUserMessageId": STEER_ID,
                "input": [{"type": "text", "text": CORRECTION}],
            })
        );
        peer.reply(&steer, json!({"turnId": TURN})).await;
        peer.send(item_user(
            "started",
            THREAD,
            TURN,
            "item-steer",
            STEER_ID,
            CORRECTION,
        ))
        .await;
        peer.send(item_user(
            "completed",
            THREAD,
            TURN,
            "item-steer",
            STEER_ID,
            CORRECTION,
        ))
        .await;
        peer.send(item_agent("started", THREAD, TURN, "item-agent"))
            .await;
        peer.send(item_agent("completed", THREAD, TURN, "item-agent"))
            .await;
    });
    assert_eq!(receipt, Ok(Receipt::Accepted));
    let snapshot = observe(&mut rpc, |s| s.correction.picked_up).await;
    assert_eq!(snapshot.correction.receipt, Some(Receipt::Accepted));
    assert_eq!(snapshot.hold, None);
    assert_eq!(snapshot.fault, None);
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn rejected_lost_or_mismatched_steer_never_grants_a_retry() {
    let (mut rpc, mut peer) = active().await;
    let (receipt, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        let steer = peer.request("turn/steer").await;
        peer.error(&steer, -32600).await;
    });
    assert_eq!(receipt, Ok(Receipt::Rejected));
    assert_eq!(rpc.snapshot().correction.receipt, Some(Receipt::Rejected));
    assert_eq!(
        rpc.steer(TURN, "client-steer-3", CORRECTION, deadline())
            .await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    let (receipt, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        let steer = peer.request("turn/steer").await;
        peer.reply(&steer, json!({"turnId": "other-turn"})).await;
    });
    assert_eq!(receipt, Err(Fault::Protocol));
    assert_eq!(rpc.snapshot().fault, Some(Fault::Protocol));
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    let end = Instant::now() + Duration::from_millis(100);
    let (receipt, steer) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, end), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        peer.request("turn/steer").await
    });
    assert_eq!(receipt, Err(Fault::Deadline));
    assert_eq!(rpc.snapshot().correction.receipt, Some(Receipt::Unknown));
    assert_eq!(rpc.snapshot().fault, Some(Fault::Deadline));
    peer.reply(&steer, json!({"turnId": TURN})).await;
    assert_eq!(
        rpc.steer(TURN, "client-steer-3", CORRECTION, deadline())
            .await,
        Err(Fault::Deadline)
    );
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    let (receipt, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        let steer = peer.request("turn/steer").await;
        peer.reply(&steer, json!({"turnId": TURN})).await;
        peer.send(item_user(
            "completed",
            THREAD,
            TURN,
            "item-steer",
            STEER_ID,
            "WRONG",
        ))
        .await;
    });
    assert_eq!(receipt, Err(Fault::Protocol));
    let snapshot = observe(&mut rpc, |s| s.fault.is_some()).await;
    assert_eq!(snapshot.fault, Some(Fault::Protocol));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn stale_preflight_refuses_without_sending_the_mutation() {
    let (mut rpc, mut peer) = fresh().await;
    let (result, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
    });
    assert_eq!(result, Err(Fault::NotEligible));
    assert_eq!(rpc.snapshot().prompt.receipt, None);
    assert_eq!(rpc.snapshot().fault, None);
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    let (result, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
    });
    assert_eq!(result, Err(Fault::NotEligible));
    assert_eq!(rpc.snapshot().correction.receipt, None);
    assert_eq!(rpc.snapshot().fault, None);
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn failed_successful_aborted_and_idle_settlements_are_distinct() {
    let (mut rpc, mut peer) = fresh().await;
    let (receipt, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
        let start = peer.request("turn/start").await;
        peer.reply(&start, turn_start_result(TURN)).await;
        peer.send(status_changed(THREAD, active_status(false)))
            .await;
        peer.send(turn_started(THREAD, TURN)).await;
        peer.send(item_user(
            "started",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
        peer.send(item_user(
            "completed",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
        peer.send(native_error(THREAD, TURN, false)).await;
        peer.send(turn_completed(
            THREAD,
            TURN,
            "failed",
            Some(json!({"message": "private failure detail", "codexErrorInfo": "other"})),
        ))
        .await;
    });
    assert_eq!(receipt.unwrap().receipt, Receipt::Accepted);
    let snapshot = observe(&mut rpc, |s| {
        matches!(
            s.phase,
            Phase::Settled {
                outcome: Outcome::Failed
            }
        )
    })
    .await;
    assert_eq!(snapshot.failure, Some(Failure::Turn));
    assert_eq!(snapshot.hold, Some(Hold::Failed));
    assert!(!snapshot.succeeded());
    assert!(!format!("{snapshot:?}").contains("private failure detail"));
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, idle())).await;
    let idle_snapshot = observe(&mut rpc, |s| s.thread == ThreadState::Idle).await;
    assert_eq!(idle_snapshot.phase, Phase::Turn);
    assert!(!idle_snapshot.succeeded());
    assert!(!idle_snapshot.can_correct());
    peer.send(turn_completed(THREAD, TURN, "completed", None))
        .await;
    let snapshot = observe(&mut rpc, |s| {
        matches!(
            s.phase,
            Phase::Settled {
                outcome: Outcome::Completed
            }
        )
    })
    .await;
    assert!(snapshot.succeeded());
    assert_eq!(snapshot.fault, None);
    assert_eq!(snapshot.hold, None);
    assert_eq!(snapshot.failure, None);
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    peer.send(turn_completed(THREAD, TURN, "interrupted", None))
        .await;
    let snapshot = observe(&mut rpc, |s| {
        matches!(
            s.phase,
            Phase::Settled {
                outcome: Outcome::Aborted
            }
        )
    })
    .await;
    assert_eq!(snapshot.failure, Some(Failure::Aborted));
    assert_eq!(snapshot.hold, Some(Hold::Failed));
    assert!(!snapshot.succeeded());
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, active_status(true))).await;
    peer.send(question(json!(0), offered())).await;
    observe(&mut rpc, |s| s.question == QuestionState::Offered).await;
    peer.send(turn_completed(THREAD, TURN, "completed", None))
        .await;
    let snapshot = observe(&mut rpc, |s| {
        matches!(
            s.phase,
            Phase::Settled {
                outcome: Outcome::Completed
            }
        )
    })
    .await;
    assert_eq!(snapshot.hold, Some(Hold::Incomplete));
    assert!(!snapshot.succeeded());
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn tool_items_and_outstanding_work_hold_instead_of_success() {
    let (mut rpc, mut peer) = active().await;
    peer.send(item_tool("started", THREAD, TURN, "tool-1", "inProgress"))
        .await;
    let snapshot = observe(&mut rpc, |s| s.child == Activity::Active).await;
    assert_eq!(snapshot.hold, Some(Hold::Child));
    assert!(!snapshot.can_correct());
    peer.send(item_tool("completed", THREAD, TURN, "tool-1", "failed"))
        .await;
    let snapshot = observe(&mut rpc, |s| s.failure == Some(Failure::Item)).await;
    assert_eq!(snapshot.child, Activity::Failed);
    assert_eq!(snapshot.hold, Some(Hold::Failed));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn reordered_early_turn_started_is_scoped_and_accepted() {
    let (mut rpc, mut peer) = fresh().await;
    let (receipt, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
        let start = peer.request("turn/start").await;
        peer.send(turn_started(THREAD, TURN)).await;
        peer.reply(&start, turn_start_result(TURN)).await;
        peer.send(status_changed(THREAD, active_status(false)))
            .await;
        peer.send(item_user(
            "started",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
        peer.send(item_user(
            "completed",
            THREAD,
            TURN,
            "item-prompt",
            PROMPT_ID,
            PROMPT,
        ))
        .await;
    });
    assert_eq!(receipt.unwrap().receipt, Receipt::Accepted);
    let snapshot = observe(&mut rpc, Snapshot::can_correct).await;
    assert_eq!(snapshot.phase, Phase::Turn);
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn duplicates_rejections_and_late_events_cannot_reopen_a_mutation() {
    let (mut rpc, mut peer) = fresh().await;
    let (receipt, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
        let start = peer.request("turn/start").await;
        peer.reply(&start, turn_start_result(TURN)).await;
        peer.reply(&start, turn_start_result(TURN)).await;
    });
    assert_eq!(receipt, Err(Fault::Protocol));
    let snapshot = observe(&mut rpc, |s| s.fault.is_some()).await;
    assert_eq!(snapshot.fault, Some(Fault::Protocol));
    assert_eq!(
        rpc.start_turn("client-primary-2", PROMPT, deadline()).await,
        Err(Fault::Protocol)
    );
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = fresh().await;
    let (receipt, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
        let read = peer.request("thread/read").await;
        peer.reply(&read, thread_read(THREAD, idle())).await;
        let start = peer.request("turn/start").await;
        peer.error(&start, -32600).await;
    });
    let receipt = receipt.unwrap();
    assert_eq!(receipt.receipt, Receipt::Rejected);
    assert_eq!(rpc.snapshot().prompt.receipt, Some(Receipt::Rejected));
    assert_eq!(
        rpc.start_turn("client-primary-2", PROMPT, deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    peer.send(status_changed(THREAD, idle())).await;
    peer.send(turn_completed(THREAD, TURN, "completed", None))
        .await;
    observe(&mut rpc, |s| {
        matches!(
            s.phase,
            Phase::Settled {
                outcome: Outcome::Completed
            }
        )
    })
    .await;
    peer.send(item_agent("completed", THREAD, TURN, "late-item"))
        .await;
    let snapshot = observe(&mut rpc, |s| s.fault.is_some()).await;
    assert_eq!(snapshot.fault, Some(Fault::Protocol));
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn cancelling_a_partial_write_and_bad_frames_close_admission() {
    let (mut rpc, mut peer) = fresh().await;
    let long = "x".repeat(MAX_INPUT);
    tokio::select! {
        result = rpc.start_turn(PROMPT_ID, &long, deadline()) => panic!("unexpected {result:?}"),
        () = async {
            let read = peer.request("thread/read").await;
            peer.reply(&read, thread_read(THREAD, idle())).await;
            assert_eq!(peer.commands.read_u8().await.unwrap(), b'{');
        } => (),
    }
    assert_eq!(rpc.snapshot().prompt.receipt, Some(Receipt::Unknown));
    assert_eq!(
        rpc.start_turn(PROMPT_ID, &long, deadline()).await,
        Err(Fault::Cancelled)
    );
    drop(rpc);
    let mut rest = Vec::new();
    peer.commands.read_to_end(&mut rest).await.unwrap();
    assert!(!rest.contains(&b'\n'));

    for (frame, fault) in [
        (b"not json\n".to_vec(), Fault::Protocol),
        (b"{\"method\":\"initialized\"}".to_vec(), Fault::Protocol),
        (vec![b'x'; super::MAX_RECORD + 1], Fault::FrameTooLarge),
        (Vec::new(), Fault::Closed),
    ] {
        let (mut rpc, mut peer) = fresh().await;
        peer.raw(&frame).await;
        peer.events.shutdown().await.unwrap();
        let snapshot = observe(&mut rpc, |s| s.fault == Some(fault)).await;
        assert_eq!(snapshot.fault, Some(fault));
        assert_eq!(
            rpc.start_turn(PROMPT_ID, PROMPT, deadline()).await,
            Err(fault)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn invalid_or_expired_input_and_limits_send_nothing() {
    let (mut rpc, mut peer) = fresh().await;
    for (client_id, text) in [
        ("", PROMPT),
        ("bad id", PROMPT),
        (PROMPT_ID, "  "),
        (PROMPT_ID, " /command"),
        (PROMPT_ID, &"x".repeat(super::MAX_INPUT + 1)),
    ] {
        assert_eq!(
            rpc.start_turn(client_id, text, deadline()).await,
            Err(Fault::InvalidInput)
        );
    }
    assert_eq!(
        rpc.start_turn(PROMPT_ID, PROMPT, Instant::now()).await,
        Err(Fault::Deadline)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn wrong_pins_and_expired_authority_never_initialize() {
    for (binding, end, fault) in [
        (
            Binding {
                schema_sha256: "other".into(),
                ..fresh_binding()
            },
            deadline(),
            Fault::Identity,
        ),
        (
            Binding {
                executable_sha256: "other".into(),
                ..fresh_binding()
            },
            deadline(),
            Fault::Identity,
        ),
        (
            Binding {
                cwd: "/work/../elsewhere".into(),
                ..fresh_binding()
            },
            deadline(),
            Fault::Identity,
        ),
        (fresh_binding(), Instant::now(), Fault::Deadline),
    ] {
        let (stdin, mut commands) = duplex(256);
        let (_events, stdout) = duplex(256);
        assert_eq!(
            CodexRpc::connect(stdin, stdout, binding, end).await.err(),
            Some(fault)
        );
        let mut bytes = Vec::new();
        commands.read_to_end(&mut bytes).await.unwrap();
        assert!(bytes.is_empty());
    }
}

#[tokio::test]
async fn resolution_requires_this_pipe_item_offer_and_a_sent_answer() {
    let (mut first, mut peer) = active().await;
    peer.send(status_changed(THREAD, active_status(true))).await;
    peer.send(question(json!(0), offered())).await;
    observe(&mut first, |s| s.question == QuestionState::Offered).await;
    let stale = first.question().unwrap();
    peer.send(resolved(THREAD, json!(0))).await;
    let state = observe(&mut first, |s| s.fault.is_some()).await;
    assert_eq!(state.fault, Some(Fault::Protocol));
    assert_ne!(state.question, QuestionState::Resolved);
    let (mut rpc, mut other) = active().await;
    other
        .send(status_changed(THREAD, active_status(true)))
        .await;
    other.send(question(json!(0), offered())).await;
    observe(&mut rpc, |s| s.question == QuestionState::Offered).await;
    assert_eq!(
        rpc.answer(&stale, "Blue", deadline()).await,
        Err(Fault::Identity)
    );
    let current = rpc.question().unwrap();
    assert_eq!(
        rpc.answer(&current, "Blue", Instant::now()).await,
        Err(Fault::Deadline)
    );
    other
        .send(status_changed(THREAD, active_status(false)))
        .await;
    observe(&mut rpc, |s| s.hold.is_some()).await;
    assert_eq!(
        rpc.answer(&current, "Blue", deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    other.no_more_commands().await;
}

#[tokio::test]
async fn stale_read_cannot_overwrite_idle_or_cross_an_expired_deadline() {
    for expire in [false, true] {
        let (mut rpc, mut peer) = active().await;
        let end = if expire {
            Instant::now() + Duration::from_millis(100)
        } else {
            deadline()
        };
        let (result, ()) = tokio::join!(rpc.steer(TURN, STEER_ID, CORRECTION, end), async {
            let read = peer.request("thread/read").await;
            if !expire {
                peer.send(status_changed(THREAD, idle())).await;
                peer.reply(&read, thread_read(THREAD, active_status(false)))
                    .await;
            }
        });
        assert_eq!(
            result,
            Err(if expire {
                Fault::Deadline
            } else {
                Fault::NotEligible
            })
        );
        assert!(rpc.snapshot().correction.receipt.is_none());
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn ambiguous_or_foreign_mutation_responses_never_admit_another_prompt() {
    for case in ["id", "error", "both", "turn"] {
        let (mut rpc, mut peer) = fresh().await;
        let (result, ()) = tokio::join!(rpc.start_turn(PROMPT_ID, PROMPT, deadline()), async {
            let read = peer.request("thread/read").await;
            peer.reply(&read, thread_read(THREAD, idle())).await;
            let start = peer.request("turn/start").await;
            match case {
                "id"=>peer.send(json!({"id":"foreign","result":turn_start_result(TURN)})).await,
                "error"=>peer.error(&start,-32603).await,
                "both"=>peer.send(json!({"id":start["id"],"result":turn_start_result(TURN),"error":{"code":-32600,"message":"synthetic"}})).await,
                _=>{peer.send(turn_started(THREAD,"other")).await;peer.reply(&start,turn_start_result(TURN)).await;}
            }
        });
        assert_eq!(result, Err(Fault::Protocol));
        assert_eq!(rpc.snapshot().prompt.receipt, Some(Receipt::Unknown));
        assert_eq!(
            rpc.start_turn("next", PROMPT, deadline()).await,
            Err(Fault::Protocol)
        );
        drop(rpc);
        peer.no_more_commands().await;
    }
}

#[tokio::test]
async fn failed_summary_retry_unfinished_agent_or_foreign_question_cannot_succeed() {
    for case in [
        "summary",
        "retry",
        "unfinished",
        "foreign",
        "duplicate-choice",
    ] {
        let (mut rpc, mut peer) = active().await;
        let mut terminal = turn_completed(THREAD, TURN, "completed", None);
        match case {
            "summary" => {
                terminal["params"]["turn"]["items"] =
                    json!([{"id":"tool","type":"commandExecution","status":"failed"}])
            }
            "retry" => peer.send(native_error(THREAD, TURN, true)).await,
            "unfinished" => {
                peer.send(item_agent("started", THREAD, TURN, "unfinished"))
                    .await
            }
            "foreign" => {
                let mut bad = question(json!(0), offered());
                bad["params"]["turnId"] = json!("other");
                peer.send(bad).await;
                assert_eq!(
                    observe(&mut rpc, |s| s.fault.is_some()).await.fault,
                    Some(Fault::Protocol)
                );
                assert!(rpc.question().is_none());
                continue;
            }
            _ => {
                let mut options = offered();
                options[0]["options"][1]["label"] = json!("Blue");
                peer.send(question(json!(0), options)).await;
            }
        }
        peer.send(status_changed(THREAD, idle())).await;
        peer.send(terminal).await;
        let state = observe(&mut rpc, |s| matches!(s.phase, Phase::Settled { .. })).await;
        assert!(!state.succeeded());
        assert!(state.hold.is_some());
        if case == "summary" {
            assert_eq!(state.failure, Some(Failure::Item));
        }
    }
}

#[tokio::test]
async fn unsupported_notifications_and_scope_mismatches_poison() {
    for frame in [
        json!({"method": "future/unverified", "params": {}}),
        json!({
            "method": "thread/status/changed",
            "params": {"threadId": "other-thread", "status": {"type": "idle"}},
        }),
        json!({
            "method": "thread/settings/updated",
            "params": {
                "threadId": THREAD,
                "threadSettings": {
                    "model": "other",
                    "modelProvider": "fixture",
                    "cwd": "/work",
                    "approvalPolicy": "on-request",
                    "sandboxPolicy": {"type": "readOnly", "networkAccess": false},
                },
            },
        }),
    ] {
        let (mut rpc, mut peer) = fresh().await;
        peer.send(frame).await;
        let snapshot = observe(&mut rpc, |s| s.fault.is_some()).await;
        assert!(matches!(
            snapshot.fault,
            Some(Fault::Protocol | Fault::Identity)
        ));
        drop(rpc);
        peer.no_more_commands().await;
    }
    let (mut rpc, mut peer) = fresh().await;
    peer.send(json!({
        "method": "remoteControl/status/changed",
        "params": {"status": "enabled"},
    }))
    .await;
    let snapshot = observe(&mut rpc, |s| s.hold == Some(Hold::Unsupported)).await;
    assert_eq!(snapshot.hold, Some(Hold::Unsupported));
    assert!(!snapshot.can_start_turn());
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn long_healthy_turn_exceeds_old_record_and_byte_totals_and_completes_once() {
    let (mut rpc, mut peer) = active().await;
    peer.send(item_agent("started", THREAD, TURN, "item-long"))
        .await;
    let delta = format!(
        "{}\n",
        json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": THREAD,
                "turnId": TURN,
                "itemId": "item-long",
                "delta": "a".repeat(2048),
            },
            "emittedAtMs": 1,
        })
    );
    let total_records = 5000usize;
    assert!(total_records > 4096);
    assert!(total_records * delta.len() > 8 * 1024 * 1024);

    let (snapshot, ()) = tokio::join!(
        observe(&mut rpc, |s| {
            matches!(s.phase, Phase::Settled { .. }) || s.fault.is_some()
        }),
        async {
            for _ in 0..total_records {
                if peer.events.write_all(delta.as_bytes()).await.is_err() {
                    return;
                }
            }
            if peer
                .events
                .write_all(
                    format!("{}\n", item_agent("completed", THREAD, TURN, "item-long")).as_bytes(),
                )
                .await
                .is_err()
            {
                return;
            }
            if peer
                .events
                .write_all(format!("{}\n", status_changed(THREAD, idle())).as_bytes())
                .await
                .is_err()
            {
                return;
            }
            let _ = peer
                .events
                .write_all(
                    format!("{}\n", turn_completed(THREAD, TURN, "completed", None)).as_bytes(),
                )
                .await;
        }
    );

    assert_eq!(snapshot.fault, None);
    assert_eq!(
        snapshot.phase,
        Phase::Settled {
            outcome: Outcome::Completed,
        }
    );
    assert!(snapshot.succeeded());
    assert_eq!(
        rpc.start_turn("client-primary-2", PROMPT, deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn healthy_turn_burst_outside_changed_completes_once() {
    let (mut rpc, mut peer) = active().await;
    let small_delta = format!(
        "{}\n",
        json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": THREAD,
                "turnId": TURN,
                "itemId": "item-paused",
                "delta": "a".repeat(2048),
            },
            "emittedAtMs": 1,
        })
    );
    let large_delta = format!(
        "{}\n",
        json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": THREAD,
                "turnId": TURN,
                "itemId": "item-paused",
                "delta": "b".repeat(900 * 1024),
            },
            "emittedAtMs": 1,
        })
    );
    let small_count = MAX_BACKLOG_RECORDS + 32;
    let large_count = (MAX_BACKLOG_BYTES / large_delta.len()) + 2;
    assert!(small_count + large_count > MAX_BACKLOG_RECORDS);
    assert!(small_count * small_delta.len() + large_count * large_delta.len() > MAX_BACKLOG_BYTES);

    let writer = tokio::spawn(async move {
        peer.events
            .write_all(
                format!("{}\n", item_agent("started", THREAD, TURN, "item-paused")).as_bytes(),
            )
            .await?;
        for _ in 0..small_count {
            peer.events.write_all(small_delta.as_bytes()).await?;
        }
        for _ in 0..large_count {
            peer.events.write_all(large_delta.as_bytes()).await?;
        }
        peer.events
            .write_all(
                format!("{}\n", item_agent("completed", THREAD, TURN, "item-paused")).as_bytes(),
            )
            .await?;
        peer.events
            .write_all(format!("{}\n", status_changed(THREAD, idle())).as_bytes())
            .await?;
        peer.events
            .write_all(format!("{}\n", turn_completed(THREAD, TURN, "completed", None)).as_bytes())
            .await?;
        Ok::<Peer, std::io::Error>(peer)
    });

    let end = deadline();
    while rpc.backlog_occupancy().0 < MAX_BACKLOG_RECORDS && rpc.snapshot().fault.is_none() {
        assert!(
            Instant::now() < end,
            "timed out waiting for backlog to fill"
        );
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(rpc.snapshot().fault, None);

    let snapshot = observe(&mut rpc, |s| {
        matches!(s.phase, Phase::Settled { .. }) || s.fault.is_some()
    })
    .await;
    let mut peer = writer.await.unwrap().unwrap();

    assert_eq!(snapshot.fault, None);
    assert_eq!(
        snapshot.phase,
        Phase::Settled {
            outcome: Outcome::Completed,
        }
    );
    assert!(snapshot.succeeded());
    assert_eq!(
        rpc.start_turn("client-primary-2", PROMPT, deadline()).await,
        Err(Fault::NotEligible)
    );
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn reply_queued_behind_full_backlog_is_delivered() {
    let (mut rpc, mut peer) = active().await;
    let tick = format!(
        "{}\n",
        json!({
            "method": "account/rateLimits/updated",
            "params": {"pad": "r".repeat(1024)},
        })
    );
    let burst = MAX_BACKLOG_RECORDS + 128;

    let peer_task = tokio::spawn(async move {
        for _ in 0..burst {
            peer.raw(tick.as_bytes()).await;
        }
        let read = peer.request("thread/read").await;
        for _ in 0..burst {
            peer.raw(tick.as_bytes()).await;
        }
        peer.reply(&read, thread_read(THREAD, active_status(false)))
            .await;
        peer
    });

    let end = deadline();
    while rpc.backlog_occupancy().0 < MAX_BACKLOG_RECORDS && rpc.snapshot().fault.is_none() {
        assert!(Instant::now() < end, "timed out waiting for full backlog");
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(rpc.snapshot().fault, None);

    let inspection = rpc.inspect(deadline()).await;
    assert_eq!(
        inspection,
        Ok(Inspection {
            thread: ThreadState::Active {
                waiting_on_user_input: false,
            },
        })
    );
    assert_eq!(rpc.snapshot().fault, None);
    let mut peer = peer_task.await.unwrap();
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn reader_holds_at_record_and_byte_backlog_bounds_until_drained() {
    let (mut rpc, mut peer) = active().await;
    let tick = format!(
        "{}\n",
        json!({
            "method": "account/rateLimits/updated",
            "params": {"pad": "t".repeat(1024)},
        })
    );
    let total_ticks = MAX_BACKLOG_RECORDS + 128;
    let writer = tokio::spawn(async move {
        for _ in 0..total_ticks {
            peer.events.write_all(tick.as_bytes()).await?;
        }
        peer.events
            .write_all(format!("{}\n", status_changed(THREAD, idle())).as_bytes())
            .await?;
        peer.events
            .write_all(format!("{}\n", turn_completed(THREAD, TURN, "completed", None)).as_bytes())
            .await?;
        Ok::<Peer, std::io::Error>(peer)
    });

    let end = deadline();
    while rpc.backlog_occupancy().0 < MAX_BACKLOG_RECORDS && rpc.snapshot().fault.is_none() {
        assert!(Instant::now() < end, "timed out waiting for record bound");
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(rpc.snapshot().fault, None);
    assert!(!writer.is_finished());
    let (records, bytes) = rpc.backlog_occupancy();
    assert_eq!(records, MAX_BACKLOG_RECORDS);
    assert!(bytes <= MAX_BACKLOG_BYTES);

    let snapshot = observe(&mut rpc, |s| {
        matches!(s.phase, Phase::Settled { .. }) || s.fault.is_some()
    })
    .await;
    let mut peer = writer.await.unwrap().unwrap();
    assert_eq!(snapshot.fault, None);
    assert!(snapshot.succeeded());
    drop(rpc);
    peer.no_more_commands().await;

    let (mut rpc, mut peer) = active().await;
    let chunk = format!(
        "{}\n",
        json!({
            "method": "account/rateLimits/updated",
            "params": {"pad": "b".repeat(900 * 1024)},
        })
    );
    assert!(chunk.len() <= MAX_RECORD);
    let count = (MAX_BACKLOG_BYTES / chunk.len()) + 2;
    assert!(count < MAX_BACKLOG_RECORDS);
    let writer = tokio::spawn(async move {
        for _ in 0..count {
            peer.events.write_all(chunk.as_bytes()).await?;
        }
        peer.events
            .write_all(format!("{}\n", status_changed(THREAD, idle())).as_bytes())
            .await?;
        peer.events
            .write_all(format!("{}\n", turn_completed(THREAD, TURN, "completed", None)).as_bytes())
            .await?;
        Ok::<Peer, std::io::Error>(peer)
    });

    let end = deadline();
    while rpc.backlog_occupancy().1.saturating_add(MAX_RECORD) <= MAX_BACKLOG_BYTES
        && rpc.snapshot().fault.is_none()
    {
        assert!(Instant::now() < end, "timed out waiting for byte bound");
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(rpc.snapshot().fault, None);
    assert!(!writer.is_finished());
    let (records, bytes) = rpc.backlog_occupancy();
    assert!(records > 0 && records < MAX_BACKLOG_RECORDS);
    assert!(bytes > 0 && bytes <= MAX_BACKLOG_BYTES);

    let snapshot = observe(&mut rpc, |s| {
        matches!(s.phase, Phase::Settled { .. }) || s.fault.is_some()
    })
    .await;
    let mut peer = writer.await.unwrap().unwrap();
    assert_eq!(snapshot.fault, None);
    assert!(snapshot.succeeded());
    drop(rpc);
    peer.no_more_commands().await;
}

#[tokio::test]
async fn oversized_single_frame_faults_with_frame_too_large() {
    let (mut rpc, mut peer) = fresh().await;
    let tick = format!(
        "{}\n",
        json!({"method": "account/rateLimits/updated", "params": {}})
    );
    peer.raw(tick.as_bytes()).await;
    peer.raw(&vec![b'x'; MAX_RECORD + 1]).await;
    let snapshot = observe(&mut rpc, |s| s.fault.is_some()).await;
    assert_eq!(snapshot.fault, Some(Fault::FrameTooLarge));
    drop(rpc);
    peer.no_more_commands().await;
}
