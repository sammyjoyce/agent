use anyhow::Result;
use async_trait::async_trait;
use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc;
use uuid::Uuid;

use super::{apply, inspect, node, prepare, prepared, refused, synthetic_grant};
use crate::{
    broker::{
        counter::{Sink, WorkerCounter},
        observations::{self, Reader},
    },
    coordinator_id::CoordinatorId,
    failover::OwnerEpoch,
    host::effects::{Admission, Capacity, HostEffects},
    owner_floor::OwnerFloor,
    protocol::{
        AgentNode, HostCommand, HostResult, RuntimeEventKind,
        coding::{CodingRoute, EffectAction, EffectChallenge, EffectReceipt, PI_WRITER_VERSION},
    },
    runtime::WriterLock,
};

struct Consumption(mpsc::UnboundedSender<EffectReceipt>);
#[async_trait]
impl Sink for Consumption {
    fn version(&self) -> u16 {
        PI_WRITER_VERSION
    }
    fn remaining(&self) -> Option<Duration> {
        Some(Duration::from_secs(10))
    }
    async fn deliver(
        &self,
        _: usize,
        _: &EffectChallenge,
        receipt: &mut EffectReceipt,
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<()> {
        assert!(current());
        self.0.send(receipt.clone())?;
        Ok(())
    }
}

async fn send(worker: &WorkerCounter, command: HostCommand) -> HostResult {
    let mut effects = HostEffects::new(Capacity::RegisteredWorker);
    assert!(matches!(
        worker.spawn(&mut effects, "test", &command).unwrap(),
        Some(Admission::Started)
    ));
    effects.next().await.unwrap().unwrap().result
}

fn connect(
    receiver: &WorkerCounter,
    node: &AgentNode,
    policy: &crate::config::NodePolicy,
    route: &CodingRoute,
) -> Result<WorkerCounter> {
    let ready = RuntimeEventKind::WorkerReady {
        connection_id: route.connection_id.to_string(),
        coordinator_id: Some(route.coordinator_id),
        owner_epoch: route.owner_epoch,
        coding_version: Some(1),
    };
    let (reader, _) = Reader::worker(node, Some(policy), &ready);
    let mut link = receiver.connection();
    link.acknowledge(
        node.capabilities.as_ref(),
        reader.as_deref(),
        route.connection_id,
        PI_WRITER_VERSION,
    )?;
    Ok(link)
}

#[tokio::test]
async fn promoted_owner_can_read_the_prior_receipt_but_cannot_inherit_the_next_grant() {
    let dir = tempfile::tempdir().unwrap();
    let coordinator =
        CoordinatorId::load_or_mint(&WriterLock::acquire(dir.path()).unwrap()).unwrap();
    let floor = || OwnerFloor::isolated(dir.path().join("owner-floors"));
    let (mut node, policy) = node(dir.path(), true);
    node.capabilities.as_mut().unwrap().counter_version = Some(PI_WRITER_VERSION);
    let epoch = |n| OwnerEpoch::new(n).unwrap();
    floor().raise(coordinator, epoch(4)).unwrap();
    let old = observations::negotiate(
        Some(&policy),
        &node,
        Uuid::new_v4(),
        coordinator,
        Some(epoch(4)),
    )
    .unwrap();
    let mut first = synthetic_grant(old.clone());
    first.action = EffectAction::PlaceLink;
    let mut next = first.clone();
    next.key = "2".repeat(64).try_into().unwrap();
    next.action = EffectAction::StartPi;
    let (tx, mut seen) = mpsc::unbounded_channel();
    let receiver = WorkerCounter::ordered(
        floor(),
        vec![first.clone(), next.clone()],
        Arc::new(Consumption(tx)),
    );
    let original = connect(&receiver, &node, &policy, &old).unwrap();
    refused(send(&original, prepare(&next)).await);
    let launch = prepared(send(&original, prepare(&first)).await);
    assert!(matches!(
        send(&original, apply(&launch)).await,
        HostResult::Applied { .. }
    ));
    let receipt = seen.try_recv().unwrap();
    let delayed = prepared(send(&original, prepare(&next)).await);
    floor().raise(coordinator, epoch(5)).unwrap();
    refused(send(&original, apply(&delayed)).await);
    let mut current = old.clone();
    current.connection_id = Uuid::new_v4();
    current.owner_epoch = Some(epoch(5));
    let promoted = connect(&receiver, &node, &policy, &current).unwrap();
    let mut fenced = old.clone();
    fenced.connection_id = Uuid::new_v4();
    assert!(connect(&receiver, &node, &policy, &fenced).is_err());
    first.route = current.clone();
    next.route = current.clone();
    assert!(
        matches!(send(&promoted,inspect(&first)).await, HostResult::Inspected{target,receipt:Some(found)} if *found==receipt && *target==first)
    );
    refused(send(&promoted, prepare(&next)).await);
    refused(send(&promoted, apply(&delayed)).await);
    next.route.owner_epoch = old.owner_epoch;
    refused(send(&promoted, prepare(&next)).await);
    for wrong in [None, Some(epoch(4)), Some(epoch(6))] {
        first.route.owner_epoch = wrong;
        refused(send(&promoted, inspect(&first)).await);
    }
    first.route = current;
    first.preconditions_digest = "0".repeat(64).try_into().unwrap();
    refused(send(&promoted, inspect(&first)).await);
    assert!(seen.try_recv().is_err());
}
