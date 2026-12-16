use serde_json::{Value, json};
use std::fmt;

use super::record::{
    Environment, InitializeResult, SandboxPolicy, ThreadEnvelope, ThreadMeta, ThreadSettings,
    WireStatus,
};

pub const RUNTIME: &str = "0.178.0-alpha.7";
pub const EXECUTABLE_SHA256: &str =
    "20fb02c364eb22b81d729cc485f0409e2787de35917113abf2618969f25ea6ab";
/// SHA-256 of sorted sha256sum lines (by relative path) for all *.json files
/// from app-server generate-json-schema --experimental on the pinned build.
pub const SCHEMA_SHA256: &str = "99da5a7de0031ad625acbfc7c24a425048cd7425e6d1721701868c622eaa22db";
pub const CLIENT_NAME: &str = "beep-boop-codex-link";
pub const CLIENT_VERSION: &str = "1.0.0";

/// Pins and canonical paths must come from the link's verified child, not RPC input.
pub struct Binding {
    pub executable_sha256: String,
    pub schema_sha256: String,
    pub cwd: String,
    pub model: String,
    pub provider: String,
    pub codex_home: String,
    pub open: Open,
}

pub enum Open {
    Fresh,
    /// Reopen the exact single-turn thread only for inspection. Never replay input.
    Resume {
        thread_id: String,
        turn_id: String,
        primary_id: String,
        correction_id: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Identity,
    NotEligible,
    InvalidInput,
    FrameTooLarge,
    Protocol,
    Refused,
    Closed,
    Io,
    Deadline,
    Cancelled,
    Interrupted,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Codex RPC {self:?}")
    }
}

impl std::error::Error for Fault {}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum ThreadState {
    #[default]
    Unseen,
    Idle,
    Active {
        waiting_on_user_input: bool,
    },
    SystemError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Inspection {
    pub thread: ThreadState,
}

impl Binding {
    pub(super) fn validate(&self) -> Result<(), Fault> {
        if self.executable_sha256 != EXECUTABLE_SHA256
            || self.schema_sha256 != SCHEMA_SHA256
            || !canonical_path(&self.cwd)
            || !canonical_path(&self.codex_home)
            || !valid_identifier(&self.model)
            || !valid_identifier(&self.provider)
        {
            return Err(Fault::Identity);
        }
        if let Open::Resume {
            thread_id,
            turn_id,
            primary_id,
            correction_id,
        } = &self.open
            && (!valid_identifier(thread_id)
                || !valid_identifier(turn_id)
                || !valid_identifier(primary_id)
                || correction_id
                    .as_ref()
                    .is_some_and(|id| id == primary_id || !valid_identifier(id)))
        {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    pub(super) fn open_request(&self) -> (&'static str, Value) {
        let mut params = json!({
            "cwd": self.cwd,
            "model": self.model,
            "modelProvider": self.provider,
            "sandbox":"read-only",
            "approvalPolicy":"on-request",
        });
        match &self.open {
            Open::Fresh => {
                params["ephemeral"] = json!(false);
                params["allowProviderModelFallback"] = json!(false);
                ("thread/start", params)
            }
            Open::Resume { thread_id, .. } => {
                params["threadId"] = json!(thread_id);
                params["excludeTurns"] = json!(true);
                ("thread/resume", params)
            }
        }
    }

    pub(super) fn resume_target(&self) -> Option<(&str, &str)> {
        match &self.open {
            Open::Fresh => None,
            Open::Resume {
                thread_id, turn_id, ..
            } => Some((thread_id, turn_id)),
        }
    }

    pub(super) fn verify_inputs(&self, actual: &[&str]) -> Result<(), Fault> {
        let Open::Resume {
            primary_id,
            correction_id,
            ..
        } = &self.open
        else {
            return Err(Fault::Protocol);
        };
        let expected = std::iter::once(primary_id)
            .chain(correction_id)
            .map(String::as_str);
        if !expected.eq(actual.iter().copied()) {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    fn verify_environment(&self, environment: &Environment) -> Result<(), Fault> {
        if environment.environment_id != "local"
            || environment.cwd != self.cwd
            || environment.runtime_workspace_roots[0] != self.cwd
        {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    pub(super) fn verify_settings(&self, settings: &ThreadSettings) -> Result<(), Fault> {
        if settings.model != self.model
            || settings.model_provider != self.provider
            || settings.cwd != self.cwd
            || settings.approvals_reviewer != "user"
            || settings.collaboration_mode.mode != "plan"
            || settings.collaboration_mode.settings.model != self.model
        {
            return Err(Fault::Identity);
        }
        self.verify_environment(&settings.environments[0])?;
        self.verify_policy(&settings.approval_policy, &settings.sandbox_policy)
    }

    pub(super) fn verify_initialize(&self, result: &InitializeResult) -> Result<(), Fault> {
        let prefix = format!("{CLIENT_NAME}/{RUNTIME} ");
        let suffix = format!(" ({CLIENT_NAME}; {CLIENT_VERSION})");
        if result.codex_home != self.codex_home
            || !result.user_agent.starts_with(&prefix)
            || !result.user_agent.ends_with(&suffix)
            || result.platform_family != "unix"
            || result.platform_os != "linux"
        {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    pub(super) fn verify_policy(
        &self,
        approval_policy: &str,
        sandbox: &SandboxPolicy,
    ) -> Result<(), Fault> {
        if approval_policy != "on-request" || sandbox.kind != "readOnly" || sandbox.network_access {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    pub(super) fn verify_envelope(
        &self,
        envelope: &ThreadEnvelope,
        expected: Option<&str>,
    ) -> Result<ThreadState, Fault> {
        if envelope.model != self.model
            || envelope.model_provider != self.provider
            || envelope.cwd != self.cwd
            || envelope.runtime_workspace_roots[0] != self.cwd
            || envelope.approvals_reviewer != "user"
        {
            return Err(Fault::Identity);
        }
        self.verify_policy(&envelope.approval_policy, &envelope.sandbox)?;
        self.verify_thread(&envelope.thread, expected)
    }

    pub(super) fn verify_thread(
        &self,
        thread: &ThreadMeta,
        expected: Option<&str>,
    ) -> Result<ThreadState, Fault> {
        self.verify_environment(&thread.environments[0])?;
        if !valid_identifier(&thread.id)
            || !thread.can_accept_direct_input
            || !thread.parent_thread_id.is_null()
            || !thread.attached_to_thread_id.is_null()
            || !thread.forked_from_id.is_null()
            || !thread.turns.is_empty()
            || expected.is_some_and(|id| id != thread.id)
            || thread.session_id != thread.id
            || thread.model != self.model
            || thread.model_provider != self.provider
            || thread.cwd != self.cwd
            || thread.cli_version != RUNTIME
            || thread.ephemeral
            || !rollout_path(&self.codex_home, &thread.id, &thread.path)
        {
            return Err(Fault::Identity);
        }
        status(&thread.status)
    }
}

pub(super) fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(super) fn status(value: &WireStatus) -> Result<ThreadState, Fault> {
    match value {
        WireStatus::Idle => Ok(ThreadState::Idle),
        WireStatus::Active { active_flags } => match active_flags.as_slice() {
            [] => Ok(ThreadState::Active {
                waiting_on_user_input: false,
            }),
            [only] if only == "waitingOnUserInput" => Ok(ThreadState::Active {
                waiting_on_user_input: true,
            }),
            _ => Err(Fault::NotEligible),
        },
        WireStatus::SystemError => Ok(ThreadState::SystemError),
    }
}

fn canonical_path(path: &str) -> bool {
    path.len() <= 4096
        && !path.chars().any(char::is_control)
        && path.starts_with('/')
        && path != "/"
        && !path
            .split('/')
            .skip(1)
            .any(|component| matches!(component, "" | "." | ".."))
}

fn rollout_path(codex_home: &str, thread_id: &str, path: &str) -> bool {
    let prefix = format!("{codex_home}/sessions/");
    let suffix = format!("-{thread_id}.jsonl");
    canonical_path(path)
        && path.starts_with(&prefix)
        && path.ends_with(&suffix)
        && path.len() > prefix.len() + suffix.len()
}
