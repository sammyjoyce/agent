use std::future::poll_fn;
use std::task::Poll;

use super::*;
use crate::{
    broker::counter::prepare_and_apply,
    protocol::{
        HostDelivery, HostResult,
        coding::{CodingEndpoint, CodingInputDisposition, CodingProfile, CodingRoute},
    },
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

struct InputFixture {
    writer: Arc<Writer>,
    request: EffectChallenge,
    release: oneshot::Sender<()>,
    inputs: mpsc::UnboundedReceiver<String>,
}

fn input_fixture(prompt: &str) -> Result<InputFixture> {
    let expires_at_ms =
        u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())? + 10_000;
    let request = EffectChallenge {
        target: EffectTarget {
            route: CodingRoute {
                version: 1,
                host_id: "fixture".into(),
                profile: CodingProfile::Portable,
                endpoint: CodingEndpoint::new("/fixture", Uuid::new_v4()),
                connection_id: Uuid::new_v4(),
                coordinator_id: Uuid::new_v4().to_string().parse()?,
                owner_epoch: None,
            },
            assignment_id: digest(b"assignment")?,
            writer_generation: 1,
            attempt_id: Uuid::new_v4(),
            key: digest(b"prompt")?,
            ordinal: 1,
            grant_digest: digest(b"grant")?,
            payload_digest: digest(prompt.as_bytes())?,
            preconditions_digest: digest(b"preconditions")?,
            target_digest: digest(b"target")?,
            expected_revision: 1,
            action: EffectAction::PiPrompt,
        },
        receiver_boot: Uuid::new_v4(),
        nonce: Uuid::new_v4(),
        expires_at_ms,
    };
    let (release, blocked) = oneshot::channel();
    let (sent, inputs) = mpsc::unbounded_channel();
    let session_id = Uuid::new_v4();
    let attempt = Attempt::fixture(&request.target, blocked, sent, session_id);
    let writer = Arc::new(Writer {
        program: Mutex::new(Program {
            steps: vec![Some(Step::Input(EffectAction::PiPrompt, prompt.into()))],
            attempt: Some(attempt),
            retired: None,
        }),
        session_id,
        retirement: OnceLock::new(),
        fenced: AtomicBool::new(false),
        expires_at_ms,
        deadline: Instant::now() + Duration::from_secs(10),
    });
    Ok(InputFixture {
        writer,
        request,
        release,
        inputs,
    })
}

#[tokio::test]
async fn apply_waits_for_observation_and_sends_the_claimed_input_once() -> Result<()> {
    let prompt = "edit the fixture";
    let InputFixture {
        writer,
        request,
        release,
        mut inputs,
    } = input_fixture(prompt)?;
    let monitor = Monitor(Arc::downgrade(&writer));
    let mut observing = std::pin::pin!(monitor.observe());
    let mut apply = std::pin::pin!(writer.apply(0, &request, || true));
    poll_fn(|cx| {
        assert!(observing.as_mut().poll(cx).is_pending());
        assert!(apply.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    assert!(monitor.observe().await.is_err());
    assert!(inputs.try_recv().is_err());
    release.send(()).unwrap();
    assert_eq!(observing.await?.session_id, writer.session_id);
    assert!(matches!(
        apply.await?,
        EffectProof::Input {
            disposition: CodingInputDisposition::Started,
            ..
        }
    ));
    assert_eq!(inputs.try_recv()?, prompt);
    assert!(writer.apply(0, &request, || true).await.is_err());
    assert!(inputs.try_recv().is_err());
    Ok(())
}

#[tokio::test]
async fn retirement_blocks_input_even_if_apply_already_consumed_its_challenge() -> Result<()> {
    let InputFixture {
        writer,
        request,
        release,
        mut inputs,
    } = input_fixture("edit the fixture")?;
    let monitor = Monitor(Arc::downgrade(&writer));
    let grant = RetirementGrant {
        binding_digest: request.target.grant_digest.clone(),
        placement: request.target.clone(),
        session_id: writer.session_id,
        grant_digest: digest(b"retirement")?,
    };
    monitor.install_retirement(grant.clone(), || true)?;
    let mut observing = std::pin::pin!(monitor.observe());
    let mut retiring = std::pin::pin!(monitor.retire(&grant));
    let dir = tempfile::tempdir()?;
    let floor = OwnerFloor::isolated(dir.path().join("owner-floors"));
    let mut apply = std::pin::pin!(prepare_and_apply(floor, request.target, writer.clone()));
    poll_fn(|cx| {
        assert!(observing.as_mut().poll(cx).is_pending());
        assert!(retiring.as_mut().poll(cx).is_pending());
        assert!(apply.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    release.send(()).unwrap();
    observing.await?;
    assert!(retiring.await.is_err());
    assert!(writer.remaining().is_none());
    let result = apply.await?;
    assert!(inputs.try_recv().is_err());
    assert!(matches!(
        result,
        HostResult::Failed {
            delivery: Some(HostDelivery::OutcomeUncertain),
            ..
        }
    ));
    Ok(())
}
