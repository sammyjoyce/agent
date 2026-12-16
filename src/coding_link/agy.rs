//! Signed-out agy ACP qualification only. The link supplies exclusive pipes,
//! verified process identity and canonical cwd, drains stderr and reaps the child.
//! No advertised capability enables a signed-in operation.

#[cfg(test)]
mod synthetic;
#[cfg(test)]
mod tests;
mod wire;

use std::collections::BTreeMap;
use std::path::Path;

use serde::Deserialize;
use serde::de::IgnoredAny;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::Instant;

pub use wire::{Delivery, Fault};
use wire::{Pipe, Reply};

pub const EXECUTABLE_SHA256: &str =
    "b84325e91e1a212b9a5780c8b2fe70a435c9899601e162fd332850bf8f783df9";
pub const VERSION: &str = "1.5.30";
pub const PROTOCOL: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verb {
    Initialize,
    SignedOutProbe,
    Start,
    Resume,
    ObserveSession,
    Prompt,
    Correct,
    Permission,
    Stop,
}

impl Verb {
    pub fn require_supported(self) -> Result<(), Fault> {
        match self {
            Self::Initialize | Self::SignedOutProbe => Ok(()),
            Self::Start
            | Self::Resume
            | Self::ObserveSession
            | Self::Prompt
            | Self::Correct
            | Self::Permission
            | Self::Stop => Err(Fault::Unverified),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeResult {
    AuthenticationRequired,
    OtherError,
    UnexpectedSession,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Snapshot {
    pub initialize: Delivery,
    pub negotiated: bool,
    pub new_session: Delivery,
    pub result: Option<ProbeResult>,
    pub fault: Option<Fault>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Initialized {
    protocol_version: u32,
    #[serde(deserialize_with = "wire::object")]
    agent_info: Agent,
    #[serde(rename = "agentCapabilities")]
    _capabilities: BTreeMap<String, IgnoredAny>,
    #[serde(rename = "authMethods", default)]
    _auth_methods: Vec<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Agent {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewSession {
    session_id: String,
}

pub struct AgyAcp<R, W> {
    pipe: Pipe<R, W>,
    cwd: String,
    view: Snapshot,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> AgyAcp<R, W> {
    /// Bind one fresh contained child, with no credentials or ambient session.
    pub fn bind(
        stdin: W,
        stdout: R,
        expected_cwd: &Path,
        observed_cwd: &Path,
        observed_sha256: &str,
        deadline: Instant,
    ) -> Result<Self, Fault> {
        let cwd = expected_cwd.to_str().ok_or(Fault::Identity)?;
        if observed_sha256 != EXECUTABLE_SHA256
            || observed_cwd.to_str() != Some(cwd)
            || !cwd.starts_with('/')
            || cwd.len() > 4096
            || cwd.chars().any(char::is_control)
            || cwd.split('/').skip(1).any(|s| matches!(s, "" | "." | ".."))
        {
            return Err(Fault::Identity);
        }
        Ok(Self {
            pipe: Pipe::new(stdin, stdout, deadline),
            cwd: cwd.to_owned(),
            view: Snapshot::default(),
        })
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            fault: self.pipe.fault(),
            ..self.view
        }
    }

    pub async fn initialize(&mut self) -> Result<(), Fault> {
        if self.view.initialize != Delivery::NotSent {
            return Err(Fault::NotEligible);
        }
        let params = json!({"protocolVersion": PROTOCOL, "clientCapabilities": {},
            "clientInfo": {"name":"coding-link", "version":"1.0.0"}});
        let result = self
            .pipe
            .call::<Initialized>("initialize", params, &mut self.view.initialize)
            .await?;
        match result {
            Reply::Success(info)
                if info.protocol_version == PROTOCOL
                    && info.agent_info.name == "Antigravity ACP Server"
                    && info.agent_info.version == VERSION =>
            {
                self.view.negotiated = true;
                Ok(())
            }
            Reply::Success(_) => Err(self.pipe.fail(Fault::Identity)),
            Reply::Error(_) => Err(self.pipe.fail(Fault::Remote)),
        }
    }

    /// Probe once, never return a usable session, even on unexpected success.
    pub async fn probe_signed_out(&mut self) -> Result<ProbeResult, Fault> {
        if !self.view.negotiated || self.view.new_session != Delivery::NotSent {
            return Err(Fault::NotEligible);
        }
        let reply = self
            .pipe
            .call::<NewSession>(
                "session/new",
                json!({"cwd":self.cwd,"mcpServers":[]}),
                &mut self.view.new_session,
            )
            .await?;
        let result = match reply {
            Reply::Error(e) if e.code == -32000 && e.message == "Authentication required" => {
                ProbeResult::AuthenticationRequired
            }
            Reply::Error(_) => ProbeResult::OtherError,
            Reply::Success(new) if !new.session_id.trim().is_empty() => {
                ProbeResult::UnexpectedSession
            }
            Reply::Success(_) => return Err(self.pipe.fail(Fault::Protocol)),
        };
        self.view.result = Some(result);
        Ok(result)
    }
}
