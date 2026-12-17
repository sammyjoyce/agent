mod durable;
#[cfg(target_os = "linux")]
mod promoted;

use std::{
    fs, os::unix::fs::DirBuilderExt, path::Path, process::Command, sync::Arc, time::Duration,
};

use sha2::{Digest, Sha256};
use tokio::{
    sync::{mpsc, watch},
    time::timeout,
};
use uuid::Uuid;

use super::{HOST, PEER, Worker, broker, close, effect, event, node, refused, runtime, target};
use crate::{
    TEST_HANG_LIMIT, backup,
    broker::{
        Broker,
        counter::WorkerCounter,
        observations::{self, Reader},
    },
    failover::OwnerEpoch,
    host::effects::{Admission, Capacity, HostEffects},
    models::ModelSelection,
    owner_floor::OwnerFloor,
    protocol::{
        AgentNode, CoordinatorBootstrap, CoordinatorSettings, HostCommand, HostDelivery,
        HostResult, RuntimeCommand, RuntimeEventKind,
        coding::{CodingRoute, EffectAction, EffectChallenge, EffectReceipt, EffectTarget},
    },
    runtime::{OwnerClaim, Runtime},
    serialized_spawn::SerializedSpawn,
    service::write_frame,
};

struct Lab {
    directory: tempfile::TempDir,
    runtime: Arc<Runtime>,
    broker: Arc<Broker>,
    node: AgentNode,
    grant: EffectTarget,
    worker: WorkerCounter,
    consumed: mpsc::UnboundedReceiver<EffectReceipt>,
}

fn synthetic_grant(route: CodingRoute) -> EffectTarget {
    EffectTarget {
        route,
        assignment_id: "a".repeat(64).try_into().unwrap(),
        writer_generation: 1,
        attempt_id: Uuid::new_v4(),
        key: "b".repeat(64).try_into().unwrap(),
        ordinal: 1,
        grant_digest: "c".repeat(64).try_into().unwrap(),
        payload_digest: "d".repeat(64).try_into().unwrap(),
        preconditions_digest: "e".repeat(64).try_into().unwrap(),
        target_digest: "f".repeat(64).try_into().unwrap(),
        expected_revision: 7,
        action: EffectAction::Counter,
    }
}

impl Lab {
    async fn new(local: bool, ttl: Duration) -> Self {
        let (directory, runtime) = runtime().await;
        Self::start(directory, runtime, local, ttl, synthetic_grant).await
    }

    async fn start(
        directory: tempfile::TempDir,
        runtime: Arc<Runtime>,
        local: bool,
        ttl: Duration,
        authorize: fn(CodingRoute) -> EffectTarget,
    ) -> Self {
        let (mut node, policy) = node(directory.path(), local);
        node.capabilities.as_mut().unwrap().counter_version = Some(1);
        let bootstrap = local.then(|| CoordinatorBootstrap {
            settings: CoordinatorSettings {
                pr_review_policy: Default::default(),
                model: ModelSelection::default(),
                instructions: String::new(),
                context_repositories: vec![],
                sources: vec![],
            },
            node: Some(node.clone()),
            background: None,
            observer_release_after_seconds: None,
            task_budget: None,
        });
        let mut broker = broker(
            directory.path(),
            bootstrap.as_ref(),
            Some(policy.clone()),
            &runtime,
        );
        let route = match &broker.local_coding {
            Some((channel, _)) => channel.route.clone(),
            None => observations::negotiate(
                Some(&policy),
                &node,
                Uuid::new_v4(),
                runtime.coordinator_id(),
                runtime.owner_epoch(),
            )
            .unwrap(),
        };
        let grant = authorize(route);
        if local {
            refused(broker.execute(effect(HOST, prepare(&grant))).await);
        }
        let (worker, consumed) = Arc::get_mut(&mut broker)
            .unwrap()
            .install_counter(
                &runtime,
                OwnerFloor::isolated(directory.path().join("owner-floors")),
                grant.clone(),
                ttl,
            )
            .unwrap();
        Self {
            directory,
            runtime,
            broker,
            node,
            grant,
            worker,
            consumed,
        }
    }

    async fn send(&self, command: HostCommand) -> HostResult {
        self.broker.execute(effect(HOST, command)).await
    }

    fn one(&mut self, challenge: &EffectChallenge) -> EffectReceipt {
        let receipt = self.consumed.try_recv().unwrap();
        assert_eq!(receipt.target, challenge.target);
        assert_eq!(receipt.receiver_boot, challenge.receiver_boot);
        assert_eq!(
            receipt.challenge_digest.as_str(),
            hex::encode(Sha256::digest(challenge.nonce.to_string()))
        );
        assert!(!receipt.receipt_id.is_nil());
        eprintln!("consumed {}", serde_json::to_string(&receipt).unwrap());
        receipt
    }

    async fn finish(mut self) {
        assert!(
            self.consumed.try_recv().is_err(),
            "unexpected counter input"
        );
        close(self.runtime).await;
    }
}

fn prepare(target: &EffectTarget) -> HostCommand {
    HostCommand::Prepare {
        target: Box::new(target.clone()),
    }
}

fn apply(challenge: &EffectChallenge) -> HostCommand {
    HostCommand::Apply {
        challenge: Box::new(challenge.clone()),
    }
}

fn inspect(target: &EffectTarget) -> HostCommand {
    HostCommand::InspectEffect {
        target: Box::new(target.clone()),
    }
}

fn prepared(result: HostResult) -> Box<EffectChallenge> {
    let HostResult::Prepared { challenge } = result else {
        panic!("{result:?}")
    };
    assert!(!challenge.nonce.is_nil() && !challenge.receiver_boot.is_nil());
    challenge
}

fn uncertain(result: HostResult) {
    assert!(
        matches!(
            result,
            HostResult::Failed {
                delivery: Some(HostDelivery::OutcomeUncertain),
                ..
            }
        ),
        "{result:?}"
    );
}

#[tokio::test]
async fn local_only_the_exact_live_challenge_can_reach_the_counter_once() {
    let mut lab = Lab::new(true, Duration::from_secs(10)).await;
    let challenge = prepared(lab.send(prepare(&lab.grant)).await);
    assert_eq!(challenge.target, lab.grant);
    refused(lab.send(prepare(&lab.grant)).await);
    refused(lab.broker.execute(apply(&challenge)).await);
    refused(
        lab.broker
            .execute(effect("unregistered", apply(&challenge)))
            .await,
    );
    assert!(matches!(
        lab.send(inspect(&lab.grant)).await,
        HostResult::Inspected { receipt: None, .. }
    ));
    let mutations: &[fn(&mut EffectChallenge)] = &[
        |c| c.nonce = Uuid::new_v4(),
        |c| c.receiver_boot = Uuid::new_v4(),
        |c| c.expires_at_ms += 1,
        |c| c.target.route.endpoint.instance_id = Uuid::new_v4(),
        |c| c.target.route.connection_id = Uuid::new_v4(),
        |c| c.target.route.owner_epoch = Some(OwnerEpoch::new(1).unwrap()),
        |c| c.target.assignment_id = c.target.key.clone(),
        |c| c.target.writer_generation += 1,
        |c| c.target.attempt_id = Uuid::new_v4(),
        |c| c.target.key = c.target.assignment_id.clone(),
        |c| c.target.ordinal += 1,
        |c| c.target.grant_digest = c.target.key.clone(),
        |c| c.target.payload_digest = c.target.key.clone(),
        |c| c.target.preconditions_digest = c.target.key.clone(),
        |c| c.target.target_digest = c.target.key.clone(),
        |c| c.target.expected_revision += 1,
    ];
    for mutate in mutations {
        let mut changed = challenge.clone();
        mutate(&mut changed);
        refused(lab.send(apply(&changed)).await);
    }
    let (cancel, cancelled) = watch::channel(false);
    cancel.send(true).unwrap();
    refused(
        lab.broker
            .execute_cancelled(effect(HOST, apply(&challenge)), cancelled)
            .await,
    );
    assert!(lab.consumed.try_recv().is_err());
    let (first, duplicate) =
        tokio::join!(biased; lab.send(apply(&challenge)), lab.send(apply(&challenge)));
    let consumed = lab.one(&challenge);
    assert!(matches!(first, HostResult::Applied { receipt } if *receipt == consumed));
    uncertain(duplicate);
    uncertain(lab.send(prepare(&lab.grant)).await);
    assert!(
        matches!(lab.send(inspect(&lab.grant)).await, HostResult::Inspected { receipt: Some(receipt), .. } if *receipt == consumed)
    );
    lab.finish().await;
}

#[tokio::test]
async fn a_new_receiver_boot_cannot_redeem_an_earlier_challenge() {
    let mut lab = Lab::new(true, Duration::from_secs(10)).await;
    let old = prepared(lab.send(prepare(&lab.grant)).await);
    let (worker, consumed) = Arc::get_mut(&mut lab.broker)
        .unwrap()
        .install_counter(
            &lab.runtime,
            OwnerFloor::isolated(lab.directory.path().join("owner-floors")),
            lab.grant.clone(),
            Duration::from_secs(10),
        )
        .unwrap();
    lab.worker = worker;
    assert!(lab.consumed.try_recv().is_err());
    lab.consumed = consumed;
    let fresh = prepared(lab.send(prepare(&lab.grant)).await);
    assert_ne!(old.receiver_boot, fresh.receiver_boot);
    refused(lab.send(apply(&old)).await);
    assert!(matches!(
        lab.send(apply(&fresh)).await,
        HostResult::Applied { .. }
    ));
    lab.one(&fresh);
    lab.finish().await;
}

#[tokio::test]
async fn releasing_an_archive_leaves_the_rust_counter_writer_quarantined() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("source");
    fs::DirBuilder::new().mode(0o700).create(&source).unwrap();
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR")).join("runtime/dist/src/bridge.js");
    let claim = OwnerClaim::acquire(&source, &bridge, None).unwrap();
    let status = Command::new("node")
        .current_dir(bridge.parent().unwrap())
        .args(["--input-type=module", "-e", r#"
            import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
            import { openConversationDatabase } from './conversation-database.js';
            const storage = await SqliteStorage.open(await openConversationDatabase(process.argv[1]));
            await storage.close();
        "#])
        .arg(source.join("session.sqlite"))
        .status_serialized().unwrap();
    assert!(status.success());
    drop(claim);
    let archive = root.path().join("archive");
    let restored = tempfile::tempdir_in(root.path()).unwrap();
    backup::create(&source, &archive, &bridge).unwrap();
    backup::restore(&archive, restored.path(), &bridge).unwrap();
    assert!(backup::release(restored.path()).unwrap().was_held);
    let script = root.path().join("fixture.mjs");
    fs::write(&script, super::super::FIXTURE).unwrap();
    let claim = OwnerClaim::acquire(restored.path(), &script, None).unwrap();
    let runtime = Arc::new(Runtime::start(&script, claim).unwrap());
    assert!(!runtime.restore_held());
    let lab = Lab::start(
        restored,
        runtime,
        true,
        Duration::from_secs(10),
        synthetic_grant,
    )
    .await;
    refused(lab.send(prepare(&lab.grant)).await);
    lab.finish().await;
}

#[tokio::test]
async fn elapsed_challenges_and_stopped_local_writers_cannot_spend() {
    let lab = Lab::new(true, Duration::from_millis(50)).await;
    let expired = prepared(lab.send(prepare(&lab.grant)).await);
    tokio::time::sleep(Duration::from_millis(60)).await;
    refused(lab.send(apply(&expired)).await);
    let fresh = prepared(lab.send(prepare(&lab.grant)).await);
    assert_ne!(expired.nonce, fresh.nonce);
    lab.runtime.stop_requests();
    refused(lab.send(apply(&fresh)).await);
    refused(lab.send(inspect(&lab.grant)).await);
    lab.finish().await;
}

struct Peer {
    wire: Worker,
    receiver: WorkerCounter,
    effects: HostEffects,
    target: EffectTarget,
}

impl Peer {
    async fn connect(lab: &Lab) -> Self {
        let (mut wire, ready) = Worker::register(
            lab.broker.clone(),
            lab.runtime.clone(),
            lab.node.clone(),
            Some(PEER),
        )
        .await;
        let (_, policy) = node(lab.directory.path(), true);
        let (reader, _events) = Reader::worker(&lab.node, Some(&policy), &ready);
        let mut target = lab.grant.clone();
        target.route = super::target(&ready, &lab.node).route;
        let RuntimeEventKind::CounterReady {
            connection_id,
            version,
        } = event(&mut wire.reader).await
        else {
            panic!("missing counter negotiation")
        };
        assert_eq!((connection_id, version), (target.route.connection_id, 1));
        let mut receiver = lab.worker.connection();
        let offer = lab.node.capabilities.as_ref();
        assert!(
            WorkerCounter::default()
                .acknowledge(offer, reader.as_deref(), connection_id, version)
                .is_err()
        );
        assert!(
            receiver
                .acknowledge(offer, reader.as_deref(), Uuid::new_v4(), version)
                .is_err()
        );
        receiver
            .acknowledge(offer, reader.as_deref(), connection_id, version)
            .unwrap();
        Self {
            wire,
            receiver,
            effects: HostEffects::new(Capacity::RegisteredWorker),
            target,
        }
    }

    async fn frame(&mut self) -> (String, Box<HostCommand>) {
        let RuntimeEventKind::HostCall { call_id, command } = event(&mut self.wire.reader).await
        else {
            panic!("expected the owned host call")
        };
        (call_id, command)
    }

    fn submit(&mut self, id: &str, command: &HostCommand) {
        assert!(matches!(
            self.receiver.spawn(&mut self.effects, id, command).unwrap(),
            Some(Admission::Started)
        ));
    }

    async fn result(&mut self, id: &str) -> HostResult {
        let reply = timeout(TEST_HANG_LIMIT, self.effects.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(reply.call_id, id);
        reply.result
    }

    async fn reply(&mut self, call_id: String, result: HostResult) {
        write_frame(
            &mut self.wire.writer,
            &RuntimeCommand::HostReply { call_id, result },
        )
        .await
        .unwrap();
    }

    async fn exchange(&mut self, lab: &Lab, command: HostCommand) -> HostResult {
        self.forward(lab, effect(HOST, command)).await
    }

    async fn forward(&mut self, lab: &Lab, command: HostCommand) -> HostResult {
        let (result, ()) = tokio::join!(lab.broker.execute(command), async {
            let (id, request) = self.frame().await;
            self.submit(&id, &request);
            let result = self.result(&id).await;
            self.reply(id, result).await;
        });
        result
    }
}

#[tokio::test]
async fn remote_positive_reply_and_duplicate_frame_use_one_receiver_input() {
    let mut lab = Lab::new(false, Duration::from_secs(10)).await;
    let mut peer = Peer::connect(&lab).await;
    let challenge = prepared(peer.exchange(&lab, prepare(&peer.target)).await);
    assert!(lab.consumed.try_recv().is_err());
    let (answer, ()) = tokio::join!(lab.send(apply(&challenge)), async {
        let (id, request) = peer.frame().await;
        let mut changed = challenge.clone();
        changed.target.expected_revision += 1;
        peer.submit(&id, &apply(&changed));
        refused(peer.result(&id).await);
        peer.submit(&id, &request);
        let result = peer.result(&id).await;
        peer.submit(&id, &request);
        uncertain(peer.result(&id).await);
        peer.reply(id, result).await;
    });
    let consumed = lab.one(&challenge);
    assert!(matches!(answer, HostResult::Applied { receipt } if *receipt == consumed));
    uncertain(peer.exchange(&lab, apply(&challenge)).await);
    peer.wire.close().await;
    lab.finish().await;
}

#[tokio::test]
async fn remote_lost_reply_is_uncertain_and_reconnect_inspects_the_original_receipt() {
    let mut lab = Lab::new(false, Duration::from_secs(10)).await;
    let mut peer = Peer::connect(&lab).await;
    let challenge = prepared(peer.exchange(&lab, prepare(&peer.target)).await);
    let (answer, ()) = tokio::join!(lab.send(apply(&challenge)), async move {
        let (id, request) = peer.frame().await;
        peer.submit(&id, &request);
        assert!(matches!(peer.result(&id).await, HostResult::Applied { .. }));
        peer.wire.close().await;
    });
    uncertain(answer);
    let mut peer = Peer::connect(&lab).await;
    assert_ne!(
        peer.target.route.connection_id,
        challenge.target.route.connection_id
    );
    refused(lab.send(apply(&challenge)).await);
    uncertain(peer.exchange(&lab, prepare(&peer.target)).await);
    let consumed = lab.one(&challenge);
    assert!(matches!(peer.exchange(&lab, inspect(&peer.target)).await,
        HostResult::Inspected { target, receipt: Some(receipt) } if *target == peer.target && *receipt == consumed));
    peer.wire.close().await;
    lab.finish().await;
}

#[tokio::test]
async fn remote_replacement_and_an_advanced_floor_fence_delayed_frames() {
    let lab = Lab::new(false, Duration::from_secs(10)).await;
    let mut old = Peer::connect(&lab).await;
    let mut challenge = prepared(old.exchange(&lab, prepare(&old.target)).await);
    let (answer, mut peer) = tokio::join!(lab.send(apply(&challenge)), async {
        let (id, delayed) = old.frame().await;
        let peer = Peer::connect(&lab).await;
        old.submit(&id, &delayed);
        refused(old.result(&id).await);
        peer
    });
    uncertain(answer);
    old.wire.close().await;
    challenge.target.route = peer.target.route.clone();
    refused(peer.exchange(&lab, apply(&challenge)).await);
    let challenge = prepared(peer.exchange(&lab, prepare(&peer.target)).await);
    let (answer, ()) = tokio::join!(lab.send(apply(&challenge)), async {
        let (id, delayed) = peer.frame().await;
        OwnerFloor::isolated(lab.directory.path().join("owner-floors"))
            .raise(lab.runtime.coordinator_id(), OwnerEpoch::new(1).unwrap())
            .unwrap();
        peer.submit(&id, &delayed);
        let result = peer.result(&id).await;
        peer.reply(id, result).await;
    });
    refused(answer);
    refused(peer.exchange(&lab, inspect(&peer.target)).await);
    peer.wire.close().await;
    lab.finish().await;
}

#[tokio::test]
async fn a_cancelled_worker_frame_cannot_be_replayed_after_its_reply() {
    let lab = Lab::new(false, Duration::from_secs(10)).await;
    let mut peer = Peer::connect(&lab).await;
    let challenge = prepared(peer.exchange(&lab, prepare(&peer.target)).await);
    let (cancel, cancelled) = watch::channel(false);
    let (result, ()) = tokio::join!(
        lab.broker
            .execute_cancelled(effect(HOST, apply(&challenge)), cancelled),
        async {
            let (id, request) = peer.frame().await;
            cancel.send(true).unwrap();
            let RuntimeEventKind::HostCancel { call_id } = event(&mut peer.wire.reader).await
            else {
                panic!("expected cancellation")
            };
            assert_eq!(id, call_id);
            peer.submit(&id, &request);
            assert!(peer.effects.cancel(&call_id));
            let result = peer.result(&id).await;
            peer.reply(id, result).await;
        }
    );
    refused(result);
    uncertain(peer.exchange(&lab, apply(&challenge)).await);
    assert!(matches!(
        peer.exchange(&lab, inspect(&peer.target)).await,
        HostResult::Inspected { receipt: None, .. }
    ));
    peer.wire.close().await;
    lab.finish().await;
}

#[tokio::test]
async fn read_negotiation_never_implies_counter_access() {
    let lab = Lab::new(false, Duration::from_secs(10)).await;
    for version in [None, Some(2)] {
        let mut node = lab.node.clone();
        node.capabilities.as_mut().unwrap().counter_version = version;
        let (mut peer, ready) = Worker::register(
            lab.broker.clone(),
            lab.runtime.clone(),
            node.clone(),
            Some(PEER),
        )
        .await;
        let observation = target(&ready, &node);
        let mut candidate = lab.grant.clone();
        candidate.route = observation.route.clone();
        refused(lab.send(prepare(&candidate)).await);
        let (_, ()) = tokio::join!(
            lab.send(HostCommand::Describe {
                target: Box::new(observation)
            }),
            async move {
                assert!(
                    matches!(event(&mut peer.reader).await, RuntimeEventKind::HostCall { command, .. } if matches!(*command, HostCommand::Describe { .. }))
                );
                peer.close().await;
            }
        );
    }
    lab.finish().await;
}
