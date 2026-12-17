mod counter;

use std::{collections::BTreeMap, fs, path::Path, sync::Arc};

use tokio::{io::BufReader, sync::watch, time::timeout};
use uuid::Uuid;

use super::{Worker, close, effect, event, runtime};
use crate::{
    TEST_HANG_LIMIT,
    broker::{
        Broker, initialize,
        observations::{Channel, Reader},
    },
    config::{NodeAccess, NodePolicy},
    models::ModelSelection,
    protocol::coding::{
        CodingEndpoint, CodingProfile, CodingRoute, Invalidation, ObservationSubscription,
        ObservationTarget, ObservationUpdate, TerminalProcessState, WorkerObservation,
    },
    protocol::{
        AgentNode, CoordinatorBootstrap, CoordinatorSettings, HostCommand, HostDelivery,
        HostResult, RuntimeCommand, RuntimeEventKind, WorkerCapabilities, WorkerLaunch,
    },
    rex::RexClient,
    runtime::{FrameReader, OwnerClaim, Runtime},
    service::write_frame,
};

const HOST: &str = "11111111-1111-4111-8111-111111111111";
const INSTANCE: &str = "22222222-2222-4222-8222-222222222222";
const PEER: &str = "node-fixture";

fn node(directory: &Path, local: bool) -> (AgentNode, NodePolicy) {
    let socket = directory.join("rex.sock");
    let socket = socket.to_str().unwrap();
    let capabilities = WorkerCapabilities {
        coding_version: Some(1),
        coding_endpoint: Some(CodingEndpoint::new(socket, INSTANCE.parse().unwrap())),
        ..Default::default()
    };
    let node = AgentNode {
        host_id: HOST.into(),
        name: "fixture".into(),
        rex_server: None,
        agent_program: "/example/agent".into(),
        home_directory: "/example".into(),
        coordinator: (!local).then(|| "tailscale://100.64.0.10".into()),
        launch: WorkerLaunch {
            state_dir: None,
            runtime: Some(format!(
                "{}/runtime/dist/src/bridge.js",
                env!("CARGO_MANIFEST_DIR")
            )),
            config: None,
            instructions: None,
            model: None,
        },
        capabilities: Some(capabilities),
        machine: None,
    };
    let policy = NodePolicy {
        local_host_id: local.then(|| HOST.into()),
        nodes: BTreeMap::from([(
            HOST.into(),
            NodeAccess {
                peer: (!local).then(|| PEER.into()),
                profile: Some(CodingProfile::Portable),
                server: Some(format!("unix://{socket}")),
            },
        )]),
    };
    (node, policy)
}

fn broker(
    directory: &Path,
    bootstrap: Option<&CoordinatorBootstrap>,
    policy: Option<NodePolicy>,
    runtime: &Runtime,
) -> Arc<Broker> {
    let rex = RexClient::for_process(Some(&format!(
        "unix://{}",
        directory.join("rex.sock").display()
    )))
    .unwrap();
    Arc::new(
        Broker::new(bootstrap, directory, rex)
            .unwrap()
            .with_node_policy(policy, runtime)
            .unwrap(),
    )
}

fn target(ready: &RuntimeEventKind, node: &AgentNode) -> ObservationTarget {
    let RuntimeEventKind::WorkerReady {
        connection_id,
        coordinator_id: Some(coordinator_id),
        owner_epoch,
        ..
    } = ready
    else {
        panic!("missing registration")
    };
    ObservationTarget {
        route: CodingRoute {
            version: 1,
            host_id: node.host_id.clone(),
            profile: CodingProfile::Portable,
            endpoint: node
                .capabilities
                .as_ref()
                .unwrap()
                .coding_endpoint
                .clone()
                .unwrap(),
            connection_id: connection_id.parse().unwrap(),
            coordinator_id: *coordinator_id,
            owner_epoch: *owner_epoch,
        },
        observation_id: Uuid::new_v4(),
        assignment_id: "a".repeat(64).try_into().unwrap(),
        writer_generation: 1,
        attempt_id: Uuid::new_v4(),
    }
}

fn refused(result: HostResult) {
    assert!(
        matches!(
            result,
            HostResult::Failed {
                delivery: Some(HostDelivery::NotStarted),
                ..
            }
        ),
        "{result:?}"
    );
}

#[tokio::test]
async fn only_a_trusted_peer_can_register_an_allowed_id() {
    let (directory, runtime) = runtime().await;
    let (mut node, policy) = node(directory.path(), false);
    let broker = broker(directory.path(), None, Some(policy), &runtime);
    let denied = broker
        .execute(effect("not-registered", HostCommand::MachineSnapshot))
        .await;
    assert!(matches!(&denied, HostResult::Failed { message, .. } if message.contains("policy")));
    refused(denied);
    refused(broker.execute(HostCommand::MachineSnapshot).await);
    refused(
        broker
            .execute(effect(HOST, HostCommand::MachineSnapshot))
            .await,
    );
    for peer in [None, Some("other-peer"), Some(PEER)] {
        if peer == Some(PEER) {
            node.host_id = Uuid::new_v4().to_string();
        }
        let (client, server) = tokio::io::duplex(1024);
        let (read, write) = tokio::io::split(server);
        assert!(
            timeout(
                TEST_HANG_LIMIT,
                broker.worker(
                    FrameReader::new(BufReader::new(read)),
                    write,
                    &runtime,
                    node.clone(),
                    peer
                )
            )
            .await
            .unwrap()
            .is_err()
        );
        let mut reader = FrameReader::new(BufReader::new(client));
        assert!(reader.next_frame().await.unwrap().is_none());
    }
    close(runtime).await;
}

#[tokio::test]
async fn legacy_replacement_and_wrong_version_have_no_read_authority() {
    let (directory, runtime) = runtime().await;
    let (node, policy) = node(directory.path(), false);
    let broker = broker(directory.path(), None, Some(policy), &runtime);
    let (first, ready) =
        Worker::register(broker.clone(), runtime.clone(), node.clone(), Some(PEER)).await;
    assert!(matches!(
        ready,
        RuntimeEventKind::WorkerReady {
            coding_version: Some(1),
            ..
        }
    ));
    let original = target(&ready, &node);
    let describe = |target| HostCommand::Describe {
        target: Box::new(target),
    };
    refused(broker.execute(describe(original.clone())).await);
    let mut wrong = original.clone();
    wrong.route.endpoint.instance_id = Uuid::new_v4();
    refused(broker.execute(effect(HOST, describe(wrong))).await);
    let mut wrong = original.clone();
    wrong.route.profile = CodingProfile::Apple;
    refused(broker.execute(effect(HOST, describe(wrong))).await);
    for version in [None, Some(9), Some(1)] {
        let mut replacement = node.clone();
        replacement.capabilities.as_mut().unwrap().coding_version = version;
        let (mut worker, linked) =
            Worker::register(broker.clone(), runtime.clone(), replacement, Some(PEER)).await;
        assert_eq!(
            matches!(
                linked,
                RuntimeEventKind::WorkerReady {
                    coding_version: Some(1),
                    ..
                }
            ),
            version == Some(1)
        );
        refused(
            broker
                .execute(effect(HOST, describe(original.clone())))
                .await,
        );
        if version != Some(1) {
            refused(
                broker
                    .execute(effect(HOST, describe(target(&linked, &node))))
                    .await,
            );
        }
        let native = {
            let broker = broker.clone();
            tokio::spawn(async move {
                broker
                    .execute(effect(HOST, HostCommand::MachineSnapshot))
                    .await
            })
        };
        let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
        else {
            panic!("no native call")
        };
        assert!(matches!(*command, HostCommand::MachineSnapshot));
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
        assert!(matches!(native.await.unwrap(), HostResult::Written));
        worker.close().await;
    }
    first.close().await;
    close(runtime).await;
}

#[tokio::test]
async fn rollout_refuses_a_third_node_inspection_and_a_ninth_overall_without_eviction() {
    let (directory, runtime) = runtime().await;
    let (template, mut policy) = node(directory.path(), false);
    let access = policy.nodes.remove(HOST).unwrap();
    let nodes = (0..5)
        .map(|_| {
            let mut worker = template.clone();
            worker.host_id = Uuid::new_v4().to_string();
            policy.nodes.insert(worker.host_id.clone(), access.clone());
            worker
        })
        .collect::<Vec<_>>();
    let broker = broker(directory.path(), None, Some(policy), &runtime);
    let mut workers = Vec::new();
    for node in &nodes {
        workers.push(
            Worker::register(broker.clone(), runtime.clone(), node.clone(), Some(PEER)).await,
        );
    }
    let mut pending = Vec::new();
    for (index, (worker, ready)) in workers.iter_mut().enumerate() {
        let node = &nodes[index];
        let describe = || {
            let target = Box::new(target(ready, node));
            effect(&node.host_id, HostCommand::Describe { target })
        };
        let slots = [2, 2, 2, 1, 1];
        for _ in 0..slots[index] {
            let broker = broker.clone();
            let request = describe();
            let reply = tokio::spawn(async move { broker.execute(request).await });
            let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
            else {
                panic!("expected an inspection");
            };
            let HostCommand::Describe { target } = *command else {
                panic!("expected describe");
            };
            pending.push((index, call_id, target, reply));
        }
        if index == 0 || index == 4 {
            tokio::select! {
                result = broker.execute(describe()) => refused(result),
                frame = event(&mut worker.reader) => panic!("dispatched excess inspection: {frame:?}"),
            }
        }
    }
    for (index, call_id, target, reply) in pending {
        let result = HostResult::Described {
            target: target.clone(),
            rex_api_revision: 18,
            available_inspections: 1,
            observed_at_ms: 1,
            containment_verified: false,
            anomaly_version: None,
        };
        write_frame(
            &mut workers[index].0.writer,
            &RuntimeCommand::HostReply { call_id, result },
        )
        .await
        .unwrap();
        assert!(
            matches!(reply.await.unwrap(), HostResult::Described { target: actual, .. } if actual == target)
        );
    }
    for (worker, _) in workers {
        worker.close().await;
    }
    close(runtime).await;
}

#[tokio::test]
async fn abandoned_inspection_reply_does_not_disconnect_an_unrelated_receipt() {
    let (directory, runtime) = runtime().await;
    let (node, policy) = node(directory.path(), false);
    let broker = broker(directory.path(), None, Some(policy), &runtime);
    let (mut worker, ready) =
        Worker::register(broker.clone(), runtime.clone(), node.clone(), Some(PEER)).await;
    let (owner, cancelled) = watch::channel(false);
    let inspect = {
        let broker = broker.clone();
        let request = effect(
            HOST,
            HostCommand::Describe {
                target: Box::new(target(&ready, &node)),
            },
        );
        tokio::spawn(async move { broker.execute_cancelled(request, cancelled).await })
    };
    let RuntimeEventKind::HostCall {
        call_id: abandoned, ..
    } = event(&mut worker.reader).await
    else {
        panic!("no inspection")
    };
    inspect.abort();
    assert!(inspect.await.unwrap_err().is_cancelled());
    drop(owner);
    assert!(
        matches!(event(&mut worker.reader).await, RuntimeEventKind::HostCancel { call_id } if call_id == abandoned)
    );
    let receipt = {
        let broker = broker.clone();
        tokio::spawn(async move {
            broker
                .execute(effect(HOST, HostCommand::MachineSnapshot))
                .await
        })
    };
    let RuntimeEventKind::HostCall { call_id: owned, .. } = event(&mut worker.reader).await else {
        panic!("no normal call")
    };
    for call_id in [abandoned, owned] {
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::HostReply {
                call_id,
                result: HostResult::Written,
            },
        )
        .await
        .unwrap();
    }
    assert!(matches!(receipt.await.unwrap(), HostResult::Written));
    worker.close().await;
    close(runtime).await;
}

fn observe(subscription: &ObservationSubscription, cursor: Option<u32>) -> HostCommand {
    effect(
        HOST,
        HostCommand::Observe {
            subscription: Box::new(subscription.clone()),
            cursor,
        },
    )
}

async fn snapshot(
    broker: &Arc<Broker>,
    worker: &mut Worker,
    subscription: &ObservationSubscription,
    early_gap: bool,
) -> HostResult {
    let pending = {
        let broker = broker.clone();
        let open = observe(subscription, None);
        tokio::spawn(async move { broker.execute(open).await })
    };
    let RuntimeEventKind::HostCall { call_id, .. } = event(&mut worker.reader).await else {
        panic!("no snapshot request")
    };
    if early_gap {
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::WorkerObservation {
                observation: Box::new(WorkerObservation {
                    subscription: subscription.clone(),
                    sequence: 2,
                    reason: Invalidation::Changed,
                }),
            },
        )
        .await
        .unwrap();
    }
    write_frame(
        &mut worker.writer,
        &RuntimeCommand::HostReply {
            call_id,
            result: HostResult::Observed {
                subscription: Box::new(subscription.clone()),
                sequence: 0,
                update: ObservationUpdate::Snapshot {
                    process: TerminalProcessState::Running { pid: 42 },
                },
            },
        },
    )
    .await
    .unwrap();
    pending.await.unwrap()
}

#[tokio::test]
async fn a_stalled_worker_cannot_lose_an_earlier_watch_cancellation() {
    let (directory, runtime) = runtime().await;
    let (node, _) = node(directory.path(), false);
    let target = target(
        &RuntimeEventKind::WorkerReady {
            connection_id: Uuid::new_v4().to_string(),
            coordinator_id: Some(runtime.coordinator_id()),
            owner_epoch: None,
            coding_version: Some(1),
        },
        &node,
    );
    let channel = Channel::new(target.route.clone());
    let mut outgoing = channel.releases();
    let limits = tokio::sync::Semaphore::new(2);
    let (_control, live) = watch::channel(false);
    let make_watch = || ObservationSubscription {
        target: target.clone(),
        subscription_id: Uuid::new_v4(),
        session_id: format!("session:{}", Uuid::new_v4()),
        window_id: format!("window:{}", Uuid::new_v4()),
        block_id: format!("block:{}", Uuid::new_v4()),
    };
    let failed_snapshot = async |subscription: &ObservationSubscription| {
        let command = HostCommand::Observe {
            subscription: Box::new(subscription.clone()),
            cursor: None,
        };
        channel
            .read(&command, live.clone(), &limits, async {
                super::super::unavailable()
            })
            .await
    };
    let watches = [make_watch(), make_watch(), make_watch()];
    for watch in &watches[..2] {
        assert!(matches!(
            failed_snapshot(watch).await,
            HostResult::Observed {
                update: ObservationUpdate::Incomplete { .. },
                ..
            }
        ));
    }
    let overflow = failed_snapshot(&watches[2]).await;
    assert_eq!(outgoing.try_recv().unwrap(), watches[0]);
    refused(overflow);
    assert!(matches!(
        failed_snapshot(&watches[2]).await,
        HostResult::Observed { .. }
    ));
    for watch in &watches[1..] {
        assert_eq!(&outgoing.try_recv().unwrap(), watch);
    }
    close(runtime).await;
}

#[tokio::test]
async fn early_gaps_cancellation_and_disconnect_each_end_only_the_owned_watch() {
    let (directory, runtime) = runtime().await;
    let (node, policy) = node(directory.path(), false);
    let broker = broker(directory.path(), None, Some(policy), &runtime);
    let (mut worker, ready) =
        Worker::register(broker.clone(), runtime.clone(), node.clone(), Some(PEER)).await;
    let subscription = || ObservationSubscription {
        target: target(&ready, &node),
        subscription_id: Uuid::new_v4(),
        session_id: format!("session:{}", Uuid::new_v4()),
        window_id: format!("window:{}", Uuid::new_v4()),
        block_id: format!("block:{}", Uuid::new_v4()),
    };
    assert!(matches!(
        snapshot(&broker, &mut worker, &subscription(), true).await,
        HostResult::Observed {
            sequence: 0,
            update: ObservationUpdate::Incomplete {
                reason: Invalidation::Gap
            },
            ..
        }
    ));
    let skipped = subscription();
    assert!(matches!(
        snapshot(&broker, &mut worker, &skipped, false).await,
        HostResult::Observed {
            update: ObservationUpdate::Snapshot { .. },
            ..
        }
    ));
    assert!(matches!(
        broker.execute(observe(&skipped, Some(2))).await,
        HostResult::Observed {
            update: ObservationUpdate::Incomplete {
                reason: Invalidation::Gap
            },
            ..
        }
    ));
    assert!(matches!(event(&mut worker.reader).await,
        RuntimeEventKind::WorkerObservationCancel { subscription } if *subscription == skipped));
    let (first, second) = (subscription(), subscription());
    for watch in [&first, &second] {
        assert!(matches!(
            snapshot(&broker, &mut worker, watch, false).await,
            HostResult::Observed {
                sequence: 0,
                update: ObservationUpdate::Snapshot { .. },
                ..
            }
        ));
    }
    refused(broker.execute(observe(&subscription(), None)).await);
    let (cancel, cancelled) = watch::channel(false);
    let (result, ()) = tokio::join!(biased;
        broker.execute_cancelled(observe(&first, Some(0)), cancelled),
        async { cancel.send(true).unwrap() },
    );
    assert!(matches!(
        result,
        HostResult::Observed {
            update: ObservationUpdate::Incomplete { .. },
            ..
        }
    ));
    assert!(
        matches!(event(&mut worker.reader).await, RuntimeEventKind::WorkerObservationCancel { subscription } if *subscription == first)
    );
    let watch = broker.execute(observe(&second, Some(0)));
    let (result, ()) = tokio::join!(watch, worker.close());
    assert!(matches!(
        result,
        HostResult::Observed {
            update: ObservationUpdate::Incomplete {
                reason: Invalidation::Disconnected
            },
            ..
        }
    ));
    close(runtime).await;
}

async fn probe(runtime: &Runtime, broker: &Broker) -> String {
    let mut call = runtime
        .request(RuntimeCommand::Environment { telemetry: false })
        .await
        .unwrap();
    let mut answer = None;
    loop {
        match timeout(TEST_HANG_LIMIT, call.events.recv())
            .await
            .unwrap()
            .unwrap()
        {
            RuntimeEventKind::HostCall { call_id, command } => {
                let result = broker.execute(*command).await;
                runtime
                    .reply(call.request_id, call_id, result)
                    .await
                    .unwrap();
            }
            RuntimeEventKind::Answer { text, .. } => answer = Some(text),
            RuntimeEventKind::Done => return answer.unwrap(),
            other => panic!("unexpected event: {other:?}"),
        }
    }
}

#[tokio::test]
async fn runtime_and_broker_read_only_the_bound_rex_socket_and_invalidate_on_transfer_and_loss() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path();
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("runtime/dist/test/fixtures/coding-observations.js");
    let runtime = Arc::new(
        Runtime::start(&script, OwnerClaim::acquire(path, &script, None).unwrap()).unwrap(),
    );
    let (local, policy) = node(path, true);
    let bootstrap = CoordinatorBootstrap {
        settings: CoordinatorSettings {
            pr_review_policy: Default::default(),
            model: ModelSelection::default(),
            instructions: String::new(),
            context_repositories: vec![],
            sources: vec![],
        },
        node: Some(local.clone()),
        background: None,
        observer_release_after_seconds: None,
        task_budget: None,
    };
    let broker = broker(path, Some(&bootstrap), Some(policy), &runtime);
    initialize(&runtime, bootstrap, &broker).await.unwrap();
    for (mode, expected) in [
        ("stale", "unavailable"),
        ("detach", "placement"),
        ("transfer", "placement"),
        ("remote", "placement"),
        ("moved", "placement"),
        ("race", "placement"),
        ("replaced", "endpoint"),
        ("valid", "snapshot/placement"),
        ("loss", "snapshot/disconnected"),
        ("gap", "snapshot/gap"),
        ("tail", "tail"),
        ("range", "pages"),
        ("overflow", "gap"),
        ("wrong-blob", "gap"),
        ("wrong-end", "gap"),
        ("split", "gap"),
        ("past-end", "gap"),
        ("oversize", "refused"),
        ("tiny", "tiny"),
        ("empty", "empty"),
        ("max-tail", "max-tail"),
        ("changed-total", "gap"),
        ("no-progress", "gap"),
    ] {
        fs::write(path.join("mode"), mode).unwrap();
        fs::write(path.join("reads"), "").unwrap();
        let result = probe(&runtime, &broker).await;
        if mode == "tail" {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&result).unwrap(),
                serde_json::json!({
                    "start": 100_000, "end": 100_064, "total": 100_064, "line_breaks": 3, "tail": ["partial", "error", "warning"]
                })
            );
        } else {
            assert_eq!(result, expected, "{mode}");
        }
        let calls = fs::read_to_string(path.join("reads")).unwrap();
        match mode {
            "stale" => assert_eq!(calls, "server.status\n"),
            "detach" | "transfer" | "remote" => assert!(!calls.contains("terminal.process")),
            "tail" | "range" | "overflow" | "wrong-blob" | "wrong-end" | "split" | "past-end"
            | "tiny" | "empty" | "max-tail" | "changed-total" | "no-progress" => {
                assert_eq!(calls.matches("terminal.format").count(), 1);
                let blobs = match mode {
                    "range" | "changed-total" => 2,
                    "past-end" | "tiny" | "empty" => 0,
                    _ => 1,
                };
                assert_eq!(calls.matches("terminal.blob_read").count(), blobs);
            }
            "oversize" => assert_eq!(calls, "server.status\n"),
            _ => {
                assert_eq!(calls.matches("terminal.process").count(), 1);
                assert!(!calls.contains("terminal.format"));
            }
        }
    }
    drop(broker);
    let (remote, policy) = node(path, false);
    let broker = self::broker(path, None, Some(policy), &runtime);
    let (mut worker, ready) =
        Worker::register(broker.clone(), runtime.clone(), remote.clone(), Some(PEER)).await;
    let (_, worker_policy) = node(path, true);
    let (reader, mut events) = Reader::worker(&remote, Some(&worker_policy), &ready);
    let reader = reader.unwrap();
    let relay = async |worker: &mut Worker, count: usize| {
        for _ in 0..count {
            let RuntimeEventKind::HostCall { call_id, command } = event(&mut worker.reader).await
            else {
                panic!("no owned request")
            };
            let (_owner, cancelled) = watch::channel(false);
            let result = reader.execute(&command, cancelled).await;
            write_frame(
                &mut worker.writer,
                &RuntimeCommand::HostReply { call_id, result },
            )
            .await
            .unwrap();
        }
    };
    fs::write(path.join("mode"), "range").unwrap();
    let (result, ()) = tokio::join!(probe(&runtime, &broker), relay(&mut worker, 4));
    assert_eq!(result, "pages");
    fs::write(path.join("mode"), "valid").unwrap();
    let exchange = async {
        relay(&mut worker, 2).await;
        let observation = timeout(TEST_HANG_LIMIT, events.next()).await.unwrap();
        write_frame(
            &mut worker.writer,
            &RuntimeCommand::WorkerObservation {
                observation: Box::new(observation.clone()),
            },
        )
        .await
        .unwrap();
        let RuntimeEventKind::WorkerObservationAck {
            subscription,
            sequence,
        } = event(&mut worker.reader).await
        else {
            panic!("expected ack")
        };
        assert_eq!(*subscription, observation.subscription);
        assert_eq!(sequence, 1);
        events.acknowledge(&subscription, sequence);
    };
    let (result, ()) = tokio::join!(probe(&runtime, &broker), exchange);
    assert_eq!(result, "snapshot/placement");
    worker.close().await;
    close(runtime).await;
}
