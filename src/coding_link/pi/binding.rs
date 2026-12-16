use std::fmt;
use std::path::Path;

use chrono::NaiveDateTime;

use super::record::State;

/// The caller supplies the canonical, protected launch binding, never a display name.
pub struct Binding {
    pub cwd: String,
    pub session_id: String,
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub open: Open,
}

pub enum Open {
    /// Pi generates the file name under an independently verified empty directory.
    Create {
        directory: String,
    },
    Fresh {
        file: String,
    },
    Observe {
        file: String,
        messages: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Identity,
    NotEligible,
    InvalidInput,
    FrameTooLarge,
    Protocol,
    InspectionRejected,
    Closed,
    Io,
    Deadline,
    Cancelled,
    Interrupted,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Pi RPC {self:?}")
    }
}

impl std::error::Error for Fault {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Inspection {
    pub streaming: bool,
    pub compacting: bool,
    pub messages: u64,
    pub pending: u64,
}

impl Binding {
    pub(super) fn validate(&self, child_cwd: &Path) -> Result<(), Fault> {
        // Pi 1.10.0 get_state has no cwd. Compare the independently observed process cwd.
        let path = match &self.open {
            Open::Create { directory } => directory,
            Open::Fresh { file } | Open::Observe { file, .. } => file,
        };
        if child_cwd.to_str() != Some(&self.cwd)
            || !child_cwd.is_absolute()
            || !Path::new(path).is_absolute()
            || path
                .split('/')
                .skip(1)
                .any(|s| matches!(s, "" | "." | ".."))
            || self.session_id.is_empty()
            || !self
                .session_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || self.provider.trim().is_empty()
            || self.model.trim().is_empty()
            || self.base_url.trim().is_empty()
        {
            return Err(Fault::Identity);
        }
        Ok(())
    }

    pub(super) fn file(&self) -> Option<&str> {
        match &self.open {
            Open::Create { .. } => None,
            Open::Fresh { file } | Open::Observe { file, .. } => Some(file),
        }
    }

    pub(super) fn verify_initial(&self, state: Inspection) -> Result<(), Fault> {
        let messages = match self.open {
            Open::Create { .. } => return Err(Fault::Identity),
            Open::Fresh { .. } => 0,
            Open::Observe { messages, .. } => messages,
        };
        if state.messages != messages || state.streaming || state.compacting || state.pending != 0 {
            return Err(Fault::NotEligible);
        }
        Ok(())
    }

    pub(super) fn inspect(&mut self, state: State) -> Result<Inspection, Fault> {
        if state.session_id != self.session_id
            || state.model.id != self.model
            || state.model.provider != self.provider
            || state.model.base_url != self.base_url
            || state.auto_compaction_enabled
            || state.steering_mode != "one-at-a-time"
            || state.follow_up_mode != "one-at-a-time"
        {
            return Err(Fault::Identity);
        }
        if let Open::Create { directory } = &self.open {
            let stamp = state
                .session_file
                .strip_prefix(directory)
                .and_then(|name| name.strip_prefix('/'))
                .and_then(|name| name.strip_suffix(&format!("_{}.jsonl", self.session_id)))
                .ok_or(Fault::Identity)?;
            if stamp.len() != 24
                || NaiveDateTime::parse_from_str(stamp, "%Y-%m-%dT%H-%M-%S-%3fZ").is_err()
            {
                return Err(Fault::Identity);
            }
            self.open = Open::Fresh {
                file: state.session_file,
            };
        } else if self.file() != Some(&state.session_file) {
            return Err(Fault::Identity);
        }
        Ok(Inspection {
            streaming: state.is_streaming,
            compacting: state.is_compacting,
            messages: state.message_count,
            pending: state.pending_message_count,
        })
    }
}
