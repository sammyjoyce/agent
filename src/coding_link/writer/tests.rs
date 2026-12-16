use std::future::poll_fn;
use std::task::Poll;

use super::*;
use crate::protocol::coding::{CodingEndpoint, CodingInputDisposition, CodingProfile, CodingRoute};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

#[tokio::test]
async fn apply_waits_for_observation_and_sends_the_claimed_input_once() -> Result<()> {
    let expires_at_ms =
        u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())? + 10_000;
    let prompt = "edit the fixture";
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
    let (sent, mut inputs) = mpsc::unbounded_channel();
    let session_id = Uuid::new_v4();
    let attempt = Attempt::fixture(&request.target, blocked, sent, session_id);
    let writer = Arc::new(Writer {
        program: Mutex::new(Program {
            steps: vec![Some(Step::Input(EffectAction::PiPrompt, prompt.into()))],
            attempt: Some(attempt),
        }),
        expires_at_ms,
        deadline: Instant::now() + Duration::from_secs(10),
    });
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
    assert_eq!(observing.await?.session_id, session_id);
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
