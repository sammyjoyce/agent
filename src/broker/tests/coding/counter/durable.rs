use std::{path::Path, process::Stdio, time::Duration};

use tokio::{
    io::BufReader,
    process::{Child, ChildStdout, Command},
    time::timeout,
};

use super::{Lab, Peer, apply, prepared, runtime, uncertain};
use crate::{
    TEST_HANG_LIMIT,
    protocol::{
        HostCommand, HostResult, PROTOCOL_VERSION, RuntimeCommand, RuntimeEvent, RuntimeEventKind,
        RuntimeRequest,
        coding::{CodingRoute, EffectTarget, NodePlacement},
    },
    runtime::FrameReader,
    serialized_spawn::{SerializedSpawn, SerializedTokioSpawn},
    service::write_frame,
};

const SCRIPT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/runtime/dist/test/fixtures/counter-broker.js"
);

fn placement(route: &CodingRoute) -> String {
    serde_json::to_string(&RuntimeRequest {
        version: PROTOCOL_VERSION,
        id: 1,
        command: RuntimeCommand::SetConnectedNodes {
            host_ids: vec![route.host_id.clone()],
            placement: Some(NodePlacement {
                general_host_ids: vec![],
                coding: vec![route.clone()],
            }),
        },
    })
    .unwrap()
}

fn authorize(route: CodingRoute) -> EffectTarget {
    let output = std::process::Command::new("node")
        .arg(SCRIPT)
        .arg(placement(&route))
        .output_serialized()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let target: EffectTarget = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(target.route, route);
    target
}

struct App {
    process: Child,
    reader: FrameReader<BufReader<ChildStdout>>,
}

impl App {
    fn start(directory: &Path, target: &EffectTarget, mode: &str) -> Self {
        let mut process = Command::new("node")
            .arg(SCRIPT)
            .arg(placement(&target.route))
            .arg(directory)
            .arg(target.attempt_id.to_string())
            .arg(mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn_serialized()
            .unwrap();
        let reader = FrameReader::new(BufReader::new(process.stdout.take().unwrap()));
        Self { process, reader }
    }

    async fn call(&mut self) -> (String, HostCommand) {
        let line = timeout(TEST_HANG_LIMIT, self.reader.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let frame: RuntimeEvent = serde_json::from_slice(&line).unwrap();
        assert_eq!((frame.version, frame.id), (PROTOCOL_VERSION, 1));
        let RuntimeEventKind::HostCall { call_id, command } = frame.event else {
            panic!("expected a host call")
        };
        (call_id, *command)
    }

    async fn reply(&mut self, call_id: String, result: HostResult) {
        write_frame(
            self.process.stdin.as_mut().unwrap(),
            &RuntimeRequest {
                id: 1,
                version: PROTOCOL_VERSION,
                command: RuntimeCommand::HostReply { call_id, result },
            },
        )
        .await
        .unwrap();
    }

    async fn finish(mut self) {
        drop(self.process.stdin.take());
        assert!(
            timeout(TEST_HANG_LIMIT, self.process.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert!(
            self.reader.next_frame().await.unwrap().is_none(),
            "unexpected dispatch on replay"
        );
    }
}

#[tokio::test]
async fn a_live_pi_claim_reaches_the_local_broker_once_and_survives_reopen() {
    let (directory, runtime) = runtime().await;
    let mut lab = Lab::start(directory, runtime, true, Duration::from_secs(10), authorize).await;
    let store = tempfile::tempdir().unwrap();
    let mut app = App::start(store.path(), &lab.grant, "start");
    let (id, prepare) = app.call().await;
    let challenge = prepared(lab.broker.execute(prepare).await);
    assert!(lab.consumed.try_recv().is_err());
    app.reply(
        id,
        HostResult::Prepared {
            challenge: challenge.clone(),
        },
    )
    .await;
    let (id, command) = app.call().await;
    let result = lab.broker.execute(command).await;
    let receipt = lab.one(&challenge);
    assert!(matches!(&result, HostResult::Applied { receipt: value } if **value == receipt));
    app.reply(id, result).await;
    app.finish().await;
    uncertain(lab.send(apply(&challenge)).await);
    App::start(store.path(), &lab.grant, "replay")
        .finish()
        .await;
    lab.finish().await;
}

#[tokio::test]
async fn a_killed_pi_sender_inspects_the_original_remote_receipt_on_a_new_link() {
    let (directory, runtime) = runtime().await;
    let mut lab = Lab::start(
        directory,
        runtime,
        false,
        Duration::from_secs(10),
        authorize,
    )
    .await;
    let store = tempfile::tempdir().unwrap();
    let mut peer = Peer::connect(&lab).await;
    let mut app = App::start(store.path(), &peer.target, "start");
    let (id, command) = app.call().await;
    let challenge = prepared(peer.forward(&lab, command).await);
    app.reply(
        id,
        HostResult::Prepared {
            challenge: challenge.clone(),
        },
    )
    .await;
    let (_, command) = app.call().await;
    let (lost, ()) = tokio::join!(lab.broker.execute(command), async move {
        let (id, request) = peer.frame().await;
        peer.submit(&id, &request);
        assert!(matches!(peer.result(&id).await, HostResult::Applied { .. }));
        app.process.kill().await.unwrap();
        peer.wire.close().await;
    });
    uncertain(lost);
    let receipt = lab.one(&challenge);
    let mut peer = Peer::connect(&lab).await;
    assert_ne!(
        peer.target.route.connection_id,
        receipt.target.route.connection_id
    );
    let mut app = App::start(store.path(), &peer.target, "inspect");
    let (id, command) = app.call().await;
    let result = peer.forward(&lab, command).await;
    assert!(
        matches!(&result, HostResult::Inspected { receipt: Some(value), .. } if **value == receipt)
    );
    app.reply(id, result).await;
    app.finish().await;
    peer.wire.close().await;
    lab.finish().await;
}
