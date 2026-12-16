use std::{env, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use tokio::{
    process::ChildStdin,
    time::{Instant, sleep, timeout},
};
use uuid::Uuid;

use super::{Command, Dispatch, Observation, deadline, digest};
use crate::{
    coding_link::{
        pi::{self, Activity, Input, Open, Phase, PiRpc, Receipt},
        placement::ProcessBirth,
        sandbox::{Allocation, ChildIdentity, Writer},
    },
    protocol::coding::{
        CodingInputDisposition, EffectAction, EffectProof, EffectTarget, ProcessEvidence,
    },
};

pub(super) struct Running {
    target: EffectTarget,
    incarnation: Uuid,
    session: Uuid,
    boot: Uuid,
    child: ChildIdentity,
    writer: Writer,
    rpc: PiRpc<ChildStdin>,
    prompt: Option<EffectTarget>,
}

impl Running {
    pub(super) async fn start(first: Dispatch, birth: ProcessBirth) -> Result<Self> {
        let Command::Start(spec) = first.command else {
            bail!("Start required")
        };
        let target = first.target;
        ensure!(
            target.action == EffectAction::StartPi
                && target.portable_writer()
                && spec.digest()? == target.payload_digest
                && spec.workspace == env::current_dir()?,
            "Wrong start slot"
        );
        let allocation =
            Allocation::private_resources(&spec.workspace, &spec.sessions, &spec.resources)?;
        let end = deadline(first.expires_at_ms)?;
        let (writer, input, output) = spec.image.start(allocation, spec.session_id)?;
        let child = loop {
            if let Ok(identity) = writer.inspect() {
                break identity;
            }
            ensure!(Instant::now() < end, "Child not observed");
            sleep(Duration::from_millis(10)).await;
        };
        let expected = pi::Binding {
            cwd: "/work".into(),
            session_id: spec.session_id.to_string(),
            provider: spec.image.provider,
            model: spec.image.model,
            base_url: spec.base_url,
            open: Open::Create {
                directory: "/sessions".into(),
            },
        };
        let rpc = PiRpc::connect(input, output, expected, &child.cwd, end).await?;
        ensure!(writer.inspect()? == child, "Pi child changed during start");
        Ok(Self {
            target,
            incarnation: first.incarnation,
            session: spec.session_id,
            boot: birth.boot_id,
            child,
            writer,
            rpc,
            prompt: None,
        })
    }

    pub(super) fn proof(&self) -> Result<EffectProof> {
        let file = self.rpc.session_file().context("Missing private Pi file")?;
        let child = &self.child;
        Ok(EffectProof::Started {
            launch_id: self.target.attempt_id,
            incarnation: self.incarnation,
            session_id: self.session,
            child: ProcessEvidence {
                pid: child.pid,
                start_ticks: child.start_ticks,
                boot_id: self.boot,
            },
            session_file_digest: digest(file.as_bytes())?,
            containment_digest: digest(&serde_json::to_vec(&(
                &self.target,
                child.pid_namespace,
                child.mount_namespace,
                child.network_namespace,
            ))?)?,
        })
    }

    pub(super) async fn input(&mut self, dispatch: Dispatch) -> Result<EffectProof> {
        let Command::Input(text) = dispatch.command else {
            bail!("Start already consumed")
        };
        let target = dispatch.target;
        ensure!(
            self.incarnation == dispatch.incarnation
                && target.distinct_slot(&self.target)
                && self
                    .prompt
                    .as_ref()
                    .is_none_or(|previous| target.distinct_slot(previous))
                && digest(text.as_bytes())? == target.payload_digest,
            "Incorrect input subject"
        );
        let input = match target.action {
            EffectAction::PiPrompt if self.prompt.is_none() => {
                self.prompt = Some(target.clone());
                Input::Prompt(&text)
            }
            EffectAction::PiSteer => Input::Steer(&text),
            EffectAction::PiFollowUp => Input::FollowUp(&text),
            _ => bail!("Ineligible Pi operation"),
        };
        ensure!(
            self.writer.inspect()? == self.child,
            "Child identity changed"
        );
        let receipt = self
            .rpc
            .send(input, deadline(dispatch.expires_at_ms)?)
            .await?;
        let disposition = match (target.action, receipt) {
            (EffectAction::PiPrompt, Receipt::Accepted) => CodingInputDisposition::Started,
            (EffectAction::PiSteer | EffectAction::PiFollowUp, Receipt::Queued) => {
                CodingInputDisposition::Queued
            }
            _ => bail!("Pi delivery not confirmed"),
        };
        Ok(EffectProof::Input {
            incarnation: self.incarnation,
            session_id: self.session,
            disposition,
        })
    }

    pub(super) fn observe(&self) -> Result<Observation> {
        ensure!(self.writer.inspect()? == self.child, "Lost Pi writer");
        let view = self.rpc.snapshot();
        let held = view.fault.is_some() || view.failure.is_some() || view.hold.is_some();
        Ok(Observation {
            session_id: self.session,
            can_correct: view.can_correct(),
            corrected: view.correction.picked_up,
            edited: view.workspace_edit == Activity::Finished,
            settled: !held && view.phase == Phase::Settled { aborted: false },
            held,
        })
    }

    pub(super) async fn close(self) -> Result<()> {
        drop(self.rpc);
        timeout(Duration::from_secs(5), self.writer.wait()).await??;
        Ok(())
    }
}
