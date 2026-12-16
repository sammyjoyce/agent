use super::{Running, ShutdownReason, authenticated, status, write_frame};
use crate::{
    TEST_HANG_LIMIT,
    broker::Broker,
    native::NativeEvent,
    protocol::RuntimeCommand,
    runtime::{OwnerClaim, Runtime},
    service::relay_unattested_commands,
};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const OWNER: &str = r#"
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
for await (const line of createInterface({input:process.stdin})) {
  const {id,command: envelope} = JSON.parse(line);
  const emit = event => process.stdout.write(JSON.stringify({version:1,id,event})+'\n');
  const reply = result => emit({type:'coding_result',result});
  appendFileSync(join(process.argv[2], 'received'), JSON.stringify(envelope)+'\n');
  if (envelope.type === 'authorized_coding') {
    const {caller:{identity,coordinator,lane,epoch},command} = envelope;
    const {type,input} = command;
    const denied = () => emit({type:'failure',code:'invalid_request',message:'private-fixture-data'});
    if (identity.peerId === 'device-C') emit({type:'notice',task_id:null,text:'private-fixture-data'});
    else if (identity.type === 'peer' && identity.peerId !== 'device-A') denied();
    else if (type === 'inspect') reply({type, coordinator, lane, epoch, work:[{
      parentId:'task',assignmentId:'assignment',conversationId:'7',revision:1,activation:1,controlVersion:0,
      controls:['pause','stop'],pendingAnswers:0,unknownAnswers:0,state:'decision',questions:[{
        decisionId:'question',version:1,action:'runChecks',choices:['approveOnce','decline'],
        expiresAt:4000000000000,digest:'a'.repeat(64)}]}]});
    else if (type === 'request' && command.digest !== 'a'.repeat(64)) denied();
    else if (type === 'request' && command.project === 'mismatch') reply({type:'control',controlVersion:1});
    else if (type === 'request') reply({type,match:{type:'created',parentId:'task',assignmentId:'assignment'}});
    else if (type === 'operate') reply({type,outcome:{type:'disabled'}});
    else if (type === 'control') reply({type,controlVersion:1});
    else if (type === 'respondDecision') {
      const sorted = Object.fromEntries(Object.entries(input).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0));
      const key = JSON.stringify(['agent.coding.answer',1,sorted]);
      reply({type,status:'pending',receiptId:input.digest === 'a'.repeat(64) ? createHash('sha256').update(key).digest('hex') : 'wrong'});
    }
  } else if (envelope.type === 'status') {
    reply({type:'request',match:{type:'held'}});
    emit({type:'auth_status',status:{state:'signed_out'}});
  }
  emit({type:'done'});
}
"#;

async fn local() -> Running {
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("owner.mjs");
    fs::write(&script, OWNER).unwrap();
    Running::start_script(directory, script, ShutdownReason::Requested).await
}

fn received(path: &Path) -> Vec<Value> {
    fs::read_to_string(path.join("received"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn native(request: Value) -> Value {
    json!({"type":"native", "request":request})
}

fn coding(command: Value) -> Value {
    json!({"type":"coding", "command":command})
}

async fn exchange(mut socket: impl AsyncRead + AsyncWrite + Unpin, frames: &[Value]) -> Vec<Value> {
    for frame in frames {
        write_frame(&mut socket, frame).await.unwrap();
    }
    socket.shutdown().await.unwrap();
    let mut output = String::new();
    timeout(TEST_HANG_LIMIT, socket.read_to_string(&mut output))
        .await
        .unwrap()
        .unwrap();
    assert!(!output.contains("private-fixture-data"));
    output
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn first(service: &Running, command: Value) -> Value {
    let mut events = exchange(service.client().await, &[command]).await;
    assert_eq!(events.pop(), Some(json!({"type":"done"})));
    assert_eq!(events.len(), 1);
    events.remove(0)
}

fn request(address: &Value) -> Value {
    json!({"type":"request", "coordinator":address["coordinator"], "lane":address["lane"], "epoch":address["epoch"],
        "requestId":"client-1", "project":"sample", "head":"base-1", "effect":"repair", "digest":"a".repeat(64)})
}

#[tokio::test]
async fn current_lane_scopes_both_envelopes_and_checks_each_reply() {
    let service = local().await;
    let inspect = coding(json!({"type":"inspect"}));
    let events = exchange(
        service.client().await,
        &[native(json!({"type":"identify"})), native(inspect.clone())],
    )
    .await;
    assert_eq!(events.len(), 3);
    for event in &events {
        serde_json::from_value::<NativeEvent>(event.clone()).unwrap();
    }
    let address = &events[1]["result"];
    assert_eq!(events[0]["coordinator_id"], address["coordinator"]);
    assert_eq!(events[1]["type"], "coding_result");
    assert_eq!(address["lane"], address["epoch"]);
    assert!(
        !uuid::Uuid::parse_str(address["lane"].as_str().unwrap())
            .unwrap()
            .is_nil()
    );
    assert_eq!(address["work"][0]["questions"][0]["decisionId"], "question");
    assert_eq!(first(&service, inspect).await, events[1]);
    let mut plan = request(address);
    assert_eq!(
        first(&service, coding(plan.clone())).await["result"]["match"]["type"],
        "created"
    );
    let mut input = json!({"coordinator":address["coordinator"],"lane":address["lane"],"epoch":address["epoch"],
        "requestId":"control-1","parentId":"task","expectedRevision":1,"expectedActivation":1,"expectedControlVersion":0,"action":"pause"});
    let control = |input: &Value| native(coding(json!({"type":"control", "input":input})));
    assert_eq!(
        first(&service, control(&input)).await["result"]["controlVersion"],
        1
    );
    let mut decision = json!({"coordinator":address["coordinator"],"lane":address["lane"],"epoch":address["epoch"],
        "requestId":"answer-1","parentId":"task","assignmentId":"assignment","decisionId":"question",
        "expectedVersion":1,"expectedRevision":1,"digest":"a".repeat(64),"choice":"approveOnce"});
    let answer = |input: &Value| coding(json!({"type":"respondDecision", "input":input}));
    assert_eq!(
        first(&service, answer(&decision)).await["result"]["status"],
        "pending"
    );
    let calls = received(service.directory.path());
    assert_eq!(calls.len(), 5);
    for call in &calls {
        assert_eq!(call["type"], "authorized_coding");
        assert_eq!(
            call["caller"],
            json!({"identity":{"type":"unixOwner"}, "coordinator":address["coordinator"], "lane":address["lane"], "epoch":address["epoch"]})
        );
    }
    for key in ["coordinator", "lane", "epoch"] {
        let mut stale = plan.clone();
        stale[key] = json!("wrong");
        assert_eq!(
            first(&service, coding(stale)).await["code"],
            "invalid_request"
        );
    }
    input["lane"] = json!("wrong");
    decision["epoch"] = json!("wrong");
    assert_eq!(
        first(&service, control(&input)).await["code"],
        "invalid_request"
    );
    assert_eq!(
        first(&service, answer(&decision)).await["code"],
        "invalid_request"
    );
    assert_eq!(received(service.directory.path()), calls);
    plan["project"] = json!("mismatch");
    assert_eq!(
        first(&service, coding(plan.clone())).await["code"],
        "internal"
    );
    plan["digest"] = json!("b".repeat(64));
    assert_eq!(
        first(&service, coding(plan)).await["code"],
        "invalid_request"
    );
    decision["epoch"] = address["epoch"].clone();
    decision["digest"] = json!("b".repeat(64));
    assert_eq!(first(&service, answer(&decision)).await["code"], "internal");
    status(service.client().await).await;
    service.stop().await;
}

#[tokio::test]
async fn scope_commands_reject_stale_lanes_and_mismatched_results() {
    let service = local().await;
    let address = first(&service, coding(json!({"type":"inspect"}))).await;
    let lane = &address["result"];
    let mut command = json!({"type":"operate", "coordinator":lane["coordinator"], "lane":lane["lane"],
        "epoch":lane["epoch"], "action":{"type":"disable"}});
    assert_eq!(
        first(&service, coding(command.clone())).await["result"]["outcome"]["type"],
        "disabled"
    );
    command["action"]["type"] = json!("enable");
    assert_eq!(
        first(&service, coding(command.clone())).await["code"],
        "internal"
    );
    command["lane"] = json!("stale");
    assert_eq!(
        first(&service, coding(command)).await["code"],
        "invalid_request"
    );
    assert_eq!(received(service.directory.path()).len(), 3);
    service.stop().await;
}

#[tokio::test]
async fn restart_rotates_the_lane_and_restore_hold_only_permits_inspection() {
    let service = local().await;
    let inspect = coding(json!({"type":"inspect"}));
    let original = first(&service, inspect.clone()).await;
    let Running {
        directory,
        task,
        stop,
    } = service;
    stop.send(()).unwrap();
    timeout(TEST_HANG_LIMIT, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let script = directory.path().join("owner.mjs");
    fs::write(directory.path().join("restore-hold.json"), "{}").unwrap();
    let held = Running::start_script(directory, script, ShutdownReason::Requested).await;
    let fresh = first(&held, inspect).await;
    assert_eq!(
        original["result"]["coordinator"],
        fresh["result"]["coordinator"]
    );
    assert_ne!(original["result"]["lane"], fresh["result"]["lane"]);
    assert_eq!(
        first(&held, coding(request(&original["result"]))).await["code"],
        "invalid_request"
    );
    assert_eq!(
        first(&held, coding(request(&fresh["result"]))).await["code"],
        "coordinator_unavailable"
    );
    assert_eq!(received(held.directory.path()).len(), 2);
    held.stop().await;
}

#[tokio::test]
async fn forged_and_multiplexed_envelopes_never_reach_the_owner() {
    let service = local().await;
    let inspect = coding(json!({"type":"inspect"}));
    let address = first(&service, inspect.clone()).await;
    let calls = received(service.directory.path());
    let forged = calls[0].clone();
    let mut invalid = request(&address["result"]);
    invalid["digest"] = json!("A".repeat(64));
    for frame in [
        forged.clone(),
        native(forged.clone()),
        coding(forged.clone()),
        coding(invalid),
        coding(json!({"type":"inspect","principal":"private-fixture-data"})),
        json!({"type":"coding", "caller":forged["caller"], "command":{"type":"inspect"}}),
        native(coding(
            json!({"type":"inspect", "grantRef":"private-fixture-data"}),
        )),
    ] {
        assert!(exchange(service.client().await, &[frame]).await.is_empty());
    }
    let attachment = json!({"type":"attachment","request":{"type":"download", "id":"22222222-2222-4222-8222-222222222222", "offset":0,"limit":32}});
    let events = exchange(service.client().await, &[attachment, forged]).await;
    assert_eq!(events, [json!({"type":"done"})]);
    let events = exchange(
        service.client().await,
        &[native(json!({"type":"identify"})), inspect.clone()],
    )
    .await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["type"], "identity");
    for command in [inspect.clone(), native(inspect)] {
        let input = format!("{{\"type\":\"status\"}}\n{command}\n");
        let mut output = Vec::new();
        assert!(
            relay_unattested_commands(input.as_bytes(), &mut output)
                .await
                .is_err()
        );
        assert_eq!(output, b"{\"type\":\"status\"}\n");
    }
    let seen = received(service.directory.path());
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[1]["type"], "attachment");
    service.stop().await;
}

#[tokio::test]
async fn signed_in_peers_never_inherit_unix_authority() {
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("owner.mjs");
    fs::write(&script, OWNER).unwrap();
    let runtime = Arc::new(
        Runtime::start(
            &script,
            OwnerClaim::acquire(directory.path(), &script, None).unwrap(),
        )
        .unwrap(),
    );
    let broker = Arc::new(
        Broker::new(
            None,
            directory.path(),
            crate::rex::RexClient::for_process(None).unwrap(),
        )
        .unwrap(),
    );
    let mut notices = runtime.subscribe();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let inspect = coding(json!({"type":"inspect"}));
    for (id, command, expected) in [
        (Some("device-A"), native(inspect.clone()), "coding_result"),
        (Some("device-B"), inspect.clone(), "failure"),
        (Some("device-C"), inspect.clone(), "failure"),
        (None, inspect.clone(), "failure"),
        (Some(""), inspect.clone(), "failure"),
        (None, json!({"type":"status"}), "auth_status"),
    ] {
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (server, peer) = listener.accept().await.unwrap();
        let owner = tokio::spawn(authenticated(
            server,
            runtime.clone(),
            broker.clone(),
            peer,
            async move { Ok(id.map(str::to_owned)) },
        ));
        let events = exchange(client, &[command]).await;
        owner.await.unwrap().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], expected);
        assert_eq!(events[1]["type"], "done");
    }
    assert!(matches!(
        notices.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    let calls = received(directory.path());
    assert_eq!(calls.len(), 4);
    assert_eq!(
        calls[0]["caller"]["identity"],
        json!({"type":"peer","peerId":"device-A"})
    );
    assert_eq!(
        calls[1]["caller"]["identity"],
        json!({"type":"peer","peerId":"device-B"})
    );
    assert_eq!(calls[3]["type"], "status");
    for command in [inspect, calls[0].clone()] {
        let parsed: RuntimeCommand = serde_json::from_value(command).unwrap();
        assert!(runtime.request(parsed).await.is_err());
    }
    assert_eq!(received(directory.path()), calls);
    Arc::try_unwrap(runtime)
        .ok()
        .unwrap()
        .close()
        .await
        .unwrap();
}
