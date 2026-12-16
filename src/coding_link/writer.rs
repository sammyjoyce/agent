#[cfg(test)]
mod tests;

use std::{
    sync::{Arc, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use async_trait::async_trait;
use tokio::sync::Mutex;

use crate::{
    broker::{
        Broker,
        counter::{Sink, WorkerCounter},
    },
    coding_link::{
        channel::{Attempt, Observation, Start, digest},
        placement::PlacementPolicy,
    },
    owner_floor::OwnerFloor,
    protocol::coding::{
        EffectAction, EffectChallenge, EffectProof, EffectReceipt, EffectTarget, PI_WRITER_VERSION,
    },
    runtime::Runtime,
};

pub struct WriterPlan {
    pub placement: PlacementPolicy,
    pub start: Start,
    pub prompt: String,
    pub correction: Option<Correction>,
    pub expires_at_ms: u64,
}

pub enum Correction {
    Steer(String),
    FollowUp(String),
}

enum Step {
    Place(PlacementPolicy),
    Start(Box<Start>),
    Input(EffectAction, String),
}

impl Step {
    fn matches(&self, grant: &EffectTarget) -> Result<bool> {
        let (action, payload) = match self {
            Self::Place(policy) => (
                EffectAction::PlaceLink,
                digest(&serde_json::to_vec(policy)?)?,
            ),
            Self::Start(spec) => (EffectAction::StartPi, spec.digest()?),
            Self::Input(action, text) => {
                ensure!(
                    text.len() <= 64 * 1024
                        && !text.trim().is_empty()
                        && !text.trim_start().starts_with('/'),
                    "Unsupported writer input"
                );
                (*action, digest(text.as_bytes())?)
            }
        };
        Ok(grant.action == action && grant.payload_digest == payload)
    }
}

struct Program {
    steps: Vec<Option<Step>>,
    attempt: Option<Attempt>,
}

pub struct Monitor(Weak<Writer>);

impl Monitor {
    pub async fn observe(&self) -> Result<Observation> {
        self.0
            .upgrade()
            .context("Writer receiver unavailable")?
            .observe()
            .await
    }
}

impl Broker {
    pub fn install_pi_writer(
        &mut self,
        runtime: &Arc<Runtime>,
        floor: OwnerFloor,
        grants: Vec<EffectTarget>,
        plan: WriterPlan,
    ) -> Result<(WorkerCounter, Monitor)> {
        let (writer, monitor) = checked(plan, &grants)?;
        Ok((
            self.install_ordered(runtime, floor, grants, writer)?,
            monitor,
        ))
    }
}

fn checked(plan: WriterPlan, grants: &[EffectTarget]) -> Result<(Arc<Writer>, Monitor)> {
    let writer = Arc::new(Writer::new(plan, grants)?);
    let monitor = Monitor(Arc::downgrade(&writer));
    Ok((writer, monitor))
}

impl WorkerCounter {
    pub fn pi_writer(
        floor: OwnerFloor,
        grants: Vec<EffectTarget>,
        plan: WriterPlan,
    ) -> Result<(Self, Monitor)> {
        let (writer, monitor) = checked(plan, &grants)?;
        Ok((Self::ordered(floor, grants, writer), monitor))
    }
}

#[async_trait]
impl Sink for Writer {
    fn version(&self) -> u16 {
        PI_WRITER_VERSION
    }
    fn remaining(&self) -> Option<Duration> {
        let left = self.deadline.checked_duration_since(Instant::now())?;
        let wall = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        Some(left.min(Duration::from_millis(self.expires_at_ms).checked_sub(wall)?))
    }
    async fn deliver(
        &self,
        index: usize,
        challenge: &EffectChallenge,
        receipt: &mut EffectReceipt,
        current: &(dyn Fn() -> bool + Sync),
    ) -> Result<()> {
        receipt.proof = Some(Box::new(self.apply(index, challenge, current).await?));
        Ok(())
    }
}

struct Writer {
    program: Mutex<Program>,
    expires_at_ms: u64,
    deadline: Instant,
}

impl Writer {
    fn new(plan: WriterPlan, grants: &[EffectTarget]) -> Result<Self> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?;
        let lifetime = Duration::from_millis(plan.expires_at_ms)
            .checked_sub(now)
            .context("Expired writer plan")?;
        ensure!(
            lifetime <= Duration::from_secs(600),
            "Unbounded writer plan"
        );
        ensure!(
            plan.start.workspace == plan.placement.cwd,
            "Conflicting writer directories"
        );
        let mut steps = vec![
            Step::Place(plan.placement),
            Step::Start(Box::new(plan.start)),
            Step::Input(EffectAction::PiPrompt, plan.prompt),
        ];
        if let Some(correction) = plan.correction {
            steps.push(match correction {
                Correction::Steer(text) => Step::Input(EffectAction::PiSteer, text),
                Correction::FollowUp(text) => Step::Input(EffectAction::PiFollowUp, text),
            });
        }
        ensure!(grants.len() == steps.len(), "Incomplete writer grants");
        for (i, (grant, step)) in grants.iter().zip(&steps).enumerate() {
            ensure!(
                grant.portable_writer()
                    && step.matches(grant)?
                    && grants[..i].iter().all(|prior| grant.distinct_slot(prior)),
                "Wrong writer grant"
            );
        }
        Ok(Self {
            program: Mutex::new(Program {
                steps: steps.into_iter().map(Some).collect(),
                attempt: None,
            }),
            expires_at_ms: plan.expires_at_ms,
            deadline: Instant::now() + lifetime,
        })
    }

    async fn apply(
        &self,
        index: usize,
        request: &EffectChallenge,
        current: impl Fn() -> bool,
    ) -> Result<EffectProof> {
        let mut program = self.program.lock().await;
        let step = program
            .steps
            .get_mut(index)
            .and_then(Option::take)
            .context("Writer step already consumed")?;
        let live = || current() && self.remaining().is_some();
        ensure!(live(), "Revoked writer grant");
        match step {
            Step::Place(policy) => {
                let (attempt, proof) = Attempt::place(policy, request, live).await?;
                program.attempt = Some(attempt);
                Ok(proof)
            }
            Step::Start(spec) => {
                program
                    .attempt
                    .as_mut()
                    .context("Unplaced writer")?
                    .start(request, *spec, live)
                    .await
            }
            Step::Input(_, text) => {
                program
                    .attempt
                    .as_mut()
                    .context("Missing foreground link")?
                    .input(request, text, live)
                    .await
            }
        }
    }

    async fn observe(&self) -> Result<Observation> {
        self.program
            .try_lock()?
            .attempt
            .as_mut()
            .context("No live attempt")?
            .observe()
            .await
    }
}
