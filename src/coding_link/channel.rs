//! The host and its foreground link share one non-resumable, authenticated socket.
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::{Instant, timeout},
};
use uuid::Uuid;

use super::{
    placement::{self, PlacementPolicy, ProcessBirth, VerifiedPlacement},
    sandbox::{HostResource, PiImage},
};
use crate::{
    failover::Sha256Hex,
    protocol::coding::{
        CodingEndpoint, EffectAction, EffectChallenge, EffectProof, EffectTarget, ProcessEvidence,
    },
};

mod child;

const FRAME_LIMIT: usize = 512 * 1024;
const CALL_LIMIT: Duration = Duration::from_secs(15);

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    pub image: PiImage,
    pub base_url: String,
    pub workspace: PathBuf,
    pub sessions: PathBuf,
    pub resources: Vec<HostResource>,
    pub session_id: Uuid,
}

impl Start {
    pub fn digest(&self) -> Result<Sha256Hex> {
        digest(&serde_json::to_vec(self)?)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
enum Command {
    Start(Box<Start>),
    Input(String),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Dispatch {
    incarnation: Uuid,
    target: EffectTarget,
    expires_at_ms: u64,
    command: Command,
}

#[derive(Deserialize, Serialize)]
enum Request {
    Dispatch(Box<Dispatch>),
    Observe,
    Drain,
}

#[derive(Deserialize, Serialize)]
enum CloseDecision {
    Hold,
    Close(Uuid),
}

#[derive(Deserialize, Serialize)]
enum Reply {
    Proof(Box<EffectProof>),
    Observation(Observation),
    Pending,
    Drained {
        started: Box<EffectProof>,
        corrected: bool,
        nonce: Uuid,
    },
    Retired(Uuid),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub session_id: Uuid,
    pub can_correct: bool,
    pub corrected: bool,
    pub edited: bool,
    pub settled: bool,
    pub held: bool,
}

pub(crate) fn digest(bytes: &[u8]) -> Result<Sha256Hex> {
    hex::encode(Sha256::digest(bytes))
        .try_into()
        .map_err(|_| anyhow::anyhow!("Invalid content digest"))
}

fn deadline(expires_at_ms: u64) -> Result<Instant> {
    let now = u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    let remaining = Duration::from_millis(expires_at_ms.saturating_sub(now));
    ensure!(
        !remaining.is_zero() && remaining <= CALL_LIMIT,
        "Stale link request"
    );
    Ok(Instant::now() + remaining)
}

async fn send(stream: &mut UnixStream, message: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(message)?;
    ensure!(bytes.len() <= FRAME_LIMIT, "Oversized private link frame");
    stream.write_u32(bytes.len().try_into()?).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

async fn receive<T: DeserializeOwned>(stream: &mut UnixStream) -> Result<T> {
    let length = stream.read_u32().await? as usize;
    ensure!(
        (1..=FRAME_LIMIT).contains(&length),
        "Invalid private link frame"
    );
    let mut bytes = vec![0; length];
    timeout(CALL_LIMIT, stream.read_exact(&mut bytes)).await??;
    serde_json::from_slice(&bytes).context("Invalid private link payload")
}

fn evidence(birth: ProcessBirth) -> ProcessEvidence {
    ProcessEvidence {
        pid: birth.pid,
        start_ticks: birth.start_ticks,
        boot_id: birth.boot_id,
    }
}

struct Live {
    placement: VerifiedPlacement,
    stream: UnixStream,
}

pub struct Attempt {
    first: EffectTarget,
    binding_digest: Sha256Hex,
    started: Option<Box<EffectProof>>,
    live: Option<Live>,
    #[cfg(test)]
    fixture: Option<Fixture>,
}

#[cfg(test)]
struct Fixture {
    blocked: tokio::sync::oneshot::Receiver<()>,
    sent: tokio::sync::mpsc::UnboundedSender<String>,
    session_id: Uuid,
}

#[cfg(test)]
impl Attempt {
    pub(super) fn fixture(
        target: &EffectTarget,
        blocked: tokio::sync::oneshot::Receiver<()>,
        sent: tokio::sync::mpsc::UnboundedSender<String>,
        session_id: Uuid,
    ) -> Self {
        Self {
            first: target.clone(),
            binding_digest: target.grant_digest.clone(),
            started: None,
            live: None,
            fixture: Some(Fixture {
                blocked,
                sent,
                session_id,
            }),
        }
    }
}

impl Attempt {
    pub async fn place(
        policy: PlacementPolicy,
        challenge: &EffectChallenge,
        current: impl FnOnce() -> bool,
    ) -> Result<(Self, EffectProof)> {
        let target = &challenge.target;
        ensure!(
            target.action == EffectAction::PlaceLink
                && target.portable_writer()
                && target.route.host_id == policy.host.as_str()
                && target.route.endpoint
                    == CodingEndpoint::new(
                        policy.socket.to_str().context("Invalid socket")?,
                        policy.instance
                    ),
            "Placement grant mismatch"
        );
        let end = deadline(challenge.expires_at_ms)?;
        let (placement, stream) = tokio::time::timeout_at(
            end,
            placement::place(policy, target.attempt_id, || {
                current() && Instant::now() < end
            }),
        )
        .await??;
        let binding = placement.binding();
        let binding_digest = digest(&serde_json::to_vec(binding)?)?;
        let proof = EffectProof::Placed {
            launch_id: binding.launch,
            incarnation: binding.incarnation,
            host_id: binding.host.as_str().into(),
            instance_id: binding.instance,
            session_id: binding.pane.session_id.as_str().into(),
            window_id: binding.pane.window_id.as_str().into(),
            block_id: binding.pane.block_id.as_str().into(),
            revision: binding.pane.revision,
            server: evidence(binding.daemon),
            link: evidence(binding.link),
            binding_digest: binding_digest.clone(),
        };
        Ok((
            Self {
                first: target.clone(),
                binding_digest,
                started: None,
                live: Some(Live { placement, stream }),
                #[cfg(test)]
                fixture: None,
            },
            proof,
        ))
    }

    pub async fn start(
        &mut self,
        challenge: &EffectChallenge,
        spec: Start,
        current: impl FnOnce() -> bool,
    ) -> Result<EffectProof> {
        ensure!(
            challenge.target.action == EffectAction::StartPi
                && spec.digest()? == challenge.target.payload_digest,
            "Start grant mismatch"
        );
        let proof = self
            .apply(challenge, Command::Start(Box::new(spec)), current)
            .await?;
        self.started = Some(Box::new(proof.clone()));
        Ok(proof)
    }

    pub async fn input(
        &mut self,
        challenge: &EffectChallenge,
        text: String,
        current: impl FnOnce() -> bool,
    ) -> Result<EffectProof> {
        ensure!(
            matches!(
                challenge.target.action,
                EffectAction::PiPrompt | EffectAction::PiSteer | EffectAction::PiFollowUp
            ) && digest(text.as_bytes())? == challenge.target.payload_digest,
            "Input grant mismatch"
        );
        #[cfg(test)]
        if let Some(peer) = &self.fixture {
            ensure!(current(), "Expired fixture");
            peer.sent.send(text)?;
            return Ok(EffectProof::Input {
                incarnation: self.first.attempt_id,
                session_id: peer.session_id,
                disposition: crate::protocol::coding::CodingInputDisposition::Started,
            });
        }
        self.apply(challenge, Command::Input(text), current).await
    }

    async fn apply(
        &mut self,
        challenge: &EffectChallenge,
        command: Command,
        current: impl FnOnce() -> bool,
    ) -> Result<EffectProof> {
        ensure!(
            challenge.target.distinct_slot(&self.first),
            "Changed link owner"
        );
        let mut live = self.live.take().context("Lost foreground link")?;
        let end = deadline(challenge.expires_at_ms)?;
        let proof = tokio::time::timeout_at(end, async {
            live.placement.revalidate(&live.stream).await?;
            let incarnation = live.placement.binding().incarnation;
            let request = Request::Dispatch(Box::new(Dispatch {
                incarnation,
                target: challenge.target.clone(),
                expires_at_ms: challenge.expires_at_ms,
                command,
            }));
            ensure!(
                current() && Instant::now() < end,
                "Link authorization revoked"
            );
            send(&mut live.stream, &request).await?;
            let Reply::Proof(proof) = receive(&mut live.stream).await? else {
                bail!("Missing link proof")
            };
            Ok::<_, anyhow::Error>(*proof)
        })
        .await??;
        self.live = Some(live);
        Ok(proof)
    }

    pub(super) fn matches(&self, placement: &EffectTarget, binding: &Sha256Hex) -> bool {
        &self.first == placement && &self.binding_digest == binding
    }

    pub(super) async fn retire(
        &mut self,
        session: Uuid,
        current: impl Fn() -> bool,
    ) -> Result<(EffectProof, bool)> {
        let expected = self.started.as_deref().context("Missing start receipt")?;
        let mut live = self.live.take().context("Lost foreground link")?;
        timeout(CALL_LIMIT, async {
            live.placement.revalidate(&live.stream).await?;
            if !current() {
                self.live = Some(live);
                bail!("Drain authorization revoked");
            }
            send(&mut live.stream, &Request::Drain).await?;
            let (started, corrected, nonce) = match receive(&mut live.stream).await? {
                Reply::Pending => {
                    self.live = Some(live);
                    bail!("Pi input not settled")
                }
                Reply::Drained { started, corrected, nonce } => (started, corrected, nonce),
                _ => bail!("Missing drain evidence"),
            };
            let binding = live.placement.binding();
            ensure!(
                !nonce.is_nil() && started.as_ref() == expected
                    && matches!(expected, EffectProof::Started { launch_id, incarnation, session_id, .. }
                        if *launch_id == binding.launch && *incarnation == binding.incarnation && *session_id == session),
                "Wrong drained writer"
            );
            live.placement.revalidate(&live.stream).await?;
            if !current() {
                send(&mut live.stream, &CloseDecision::Hold).await?;
                self.live = Some(live);
                bail!("Close authorization revoked");
            }
            send(&mut live.stream, &CloseDecision::Close(nonce)).await?;
            ensure!(matches!(receive(&mut live.stream).await?, Reply::Retired(id) if id == nonce),
                "No correlated close receipt");
            live.placement.wait_for_link_exit(CALL_LIMIT).await?;
            Ok((*started, corrected))
        }).await?
    }

    pub async fn observe(&mut self) -> Result<Observation> {
        #[cfg(test)]
        if let Some(peer) = &mut self.fixture {
            (&mut peer.blocked).await?;
            return Ok(Observation {
                session_id: peer.session_id,
                can_correct: false,
                corrected: false,
                edited: false,
                settled: false,
                held: false,
            });
        }
        let mut live = self.live.take().context("Lost foreground link")?;
        let view = timeout(CALL_LIMIT, async {
            live.placement.revalidate(&live.stream).await?;
            send(&mut live.stream, &Request::Observe).await?;
            let Reply::Observation(view) = receive(&mut live.stream).await? else {
                bail!("Missing link observation")
            };
            Ok::<_, anyhow::Error>(view)
        })
        .await??;
        self.live = Some(live);
        Ok(view)
    }
}

/// Executed before ordinary configuration. A disconnected or restored invocation cannot read a plan.
pub async fn foreground(args: &[OsString]) -> Result<()> {
    let [socket, launch] = args else {
        bail!("Invalid link arguments")
    };
    let launch = Uuid::parse_str(launch.to_str().context("Invalid launch identity")?)?;
    let (mut stream, incarnation, birth) = placement::register(Path::new(socket), launch).await?;
    let Request::Dispatch(first) = receive(&mut stream).await? else {
        bail!("Missing independent start")
    };
    ensure!(
        first.target.attempt_id == launch && first.incarnation == incarnation,
        "Wrong launch"
    );
    let mut child = child::Running::start(*first, birth).await?;
    send(&mut stream, &Reply::Proof(Box::new(child.proof()?))).await?;
    loop {
        let request = match receive(&mut stream).await {
            Ok(message) => message,
            Err(error) => {
                child.close().await?;
                return Err(error);
            }
        };
        let reply = match request {
            Request::Dispatch(dispatch) => Reply::Proof(Box::new(child.input(*dispatch).await?)),
            Request::Observe => Reply::Observation(child.observe()?),
            Request::Drain => {
                let end = Instant::now() + CALL_LIMIT;
                if child.drained(end).await? {
                    let nonce = Uuid::new_v4();
                    let ready = Reply::Drained {
                        started: Box::new(child.proof()?),
                        corrected: child.observe()?.corrected,
                        nonce,
                    };
                    tokio::time::timeout_at(end, send(&mut stream, &ready)).await??;
                    let CloseDecision::Close(approval) =
                        tokio::time::timeout_at(end, receive(&mut stream)).await??
                    else {
                        continue;
                    };
                    ensure!(
                        approval == nonce && child.drained(end).await?,
                        "Stale retirement"
                    );
                    child.close().await?;
                    timeout(CALL_LIMIT, send(&mut stream, &Reply::Retired(nonce))).await??;
                    return Ok(());
                }
                Reply::Pending
            }
        };
        timeout(CALL_LIMIT, send(&mut stream, &reply)).await??;
    }
}
