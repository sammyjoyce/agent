//! Pi 1.10.0 RPC on exclusive, already connected pipes. The link owns the child,
//! stderr, confinement, and authorization for each input.

mod binding;
mod record;
mod session;

#[cfg(test)]
mod tests;

use std::path::Path;

use tokio::io::{
    self, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::watch;
use tokio::time::{Instant, sleep_until, timeout_at};
use uuid::Uuid;

pub use binding::{Binding, Fault, Inspection, Open};
use record::{Record, Request, Verb};
pub use session::{Activity, Delivery, Failure, Hold, Phase, Queue, Receipt, Snapshot};
use session::{Reply, Session};

const MAX_RECORD: usize = 1024 * 1024;
const MAX_INPUT: usize = 64 * 1024;

pub enum Input<'a> {
    Prompt(&'a str),
    Steer(&'a str),
    FollowUp(&'a str),
}

pub struct PiRpc<W> {
    stdin: W,
    session: watch::Sender<Session>,
    events: watch::Receiver<Session>,
    seen: Snapshot,
}

impl<W: AsyncWrite + Unpin> PiRpc<W> {
    pub async fn connect(
        stdin: W,
        stdout: impl AsyncRead + Unpin + Send + 'static,
        expected: Binding,
        child_cwd: &Path,
        deadline: Instant,
    ) -> Result<Self, Fault> {
        let (session, events) = watch::channel(Session::new(expected, child_cwd)?);
        let reader = session.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = reader.closed() => (),
                _ = drain(stdout, &reader) => (),
            }
        });
        let seen = session.borrow().snapshot();
        let mut rpc = Self {
            stdin,
            session,
            events,
            seen,
        };
        let initial = rpc.inspect(deadline).await?;
        rpc.session.borrow().verify_initial(initial)?;
        Ok(rpc)
    }

    /// Private identity for the caller's exact-file reopen. Never include it in a status view.
    pub fn session_file(&self) -> Option<String> {
        self.session.borrow().file().map(str::to_owned)
    }

    pub fn snapshot(&self) -> Snapshot {
        self.session.borrow().snapshot()
    }

    /// Wait for different cumulative evidence. A local wait timeout sends nothing.
    pub async fn changed(&mut self, deadline: Instant) -> Result<Snapshot, Fault> {
        if let Some(fault) = self.seen.fault {
            return Err(fault);
        }
        self.seen = timeout_at(
            deadline,
            self.events.wait_for(|state| state.snapshot() != self.seen),
        )
        .await
        .map_err(|_| Fault::Deadline)?
        .map_err(|_| Fault::Closed)?
        .snapshot();
        Ok(self.seen)
    }

    pub async fn inspect(&mut self, deadline: Instant) -> Result<Inspection, Fault> {
        match self.call(Verb::GetState, None, deadline).await? {
            Reply::State(state) => Ok(state),
            Reply::Input(_) => Err(Fault::Protocol),
        }
    }

    /// One fresh prompt and at most one correction. Never retry a failed call.
    pub async fn send(&mut self, input: Input<'_>, deadline: Instant) -> Result<Receipt, Fault> {
        let (verb, text) = match input {
            Input::Prompt(text) => (Verb::Prompt, text),
            Input::Steer(text) => (Verb::Steer, text),
            Input::FollowUp(text) => (Verb::FollowUp, text),
        };
        if text.len() > MAX_INPUT || text.trim().is_empty() || text.trim_start().starts_with('/') {
            return Err(Fault::InvalidInput);
        }
        self.session.borrow().eligible(verb)?;
        self.inspect(deadline).await?;
        match self.call(verb, Some(text), deadline).await? {
            Reply::Input(receipt) => Ok(receipt),
            Reply::State(_) => Err(Fault::Protocol),
        }
    }

    async fn call(
        &mut self,
        verb: Verb,
        message: Option<&str>,
        deadline: Instant,
    ) -> Result<Reply, Fault> {
        let id = Uuid::new_v4().to_string();
        let request = Request {
            id: &id,
            verb,
            message,
        };
        let mut frame = serde_json::to_vec(&request).map_err(|_| Fault::InvalidInput)?;
        frame.push(b'\n');
        if Instant::now() >= deadline {
            return Err(Fault::Deadline);
        }
        let mut start = Ok(());
        self.session.send_if_modified(|session| {
            start = session.begin(&request, deadline);
            start.is_ok()
        });
        start?;
        let mut guard = InFlight {
            session: &self.session,
            armed: true,
        };
        let mut result = self.session.subscribe();
        let exchange = async {
            tokio::select! {
                biased;
                _ = result.wait_for(|state| state.interrupted(verb)) => return Err(Fault::Interrupted),
                write = self.stdin.write_all(&frame) => write.map_err(|_| Fault::Io)?,
            }
            self.stdin.flush().await.map_err(|_| Fault::Io)?;
            result
                .wait_for(|state| state.result().is_some())
                .await
                .map_err(|_| Fault::Closed)?
                .result()
                .ok_or(Fault::Protocol)?
        };
        let reply = tokio::select! {
            biased;
            _ = sleep_until(deadline) => Err(Fault::Deadline),
            reply = exchange => reply,
        };
        if let Err(fault) = reply {
            self.session.send_modify(|session| session.poison(fault));
        }
        guard.armed = false;
        reply
    }
}

struct InFlight<'a> {
    session: &'a watch::Sender<Session>,
    armed: bool,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.session
                .send_modify(|session| session.poison(Fault::Cancelled));
        }
    }
}

async fn drain(stdout: impl AsyncRead + Unpin, session: &watch::Sender<Session>) {
    let mut reader = BufReader::new(stdout);
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let record = match (&mut reader)
            .take(MAX_RECORD as u64 + 1)
            .read_until(b'\n', &mut bytes)
            .await
        {
            Err(_) => Err(Fault::Io),
            Ok(0) => Err(Fault::Closed),
            Ok(n) if n > MAX_RECORD => Err(Fault::FrameTooLarge),
            Ok(_) if bytes.last() != Some(&b'\n') => Err(Fault::Protocol),
            Ok(_) => serde_json::from_slice::<Record>(&bytes).map_err(|_| Fault::Protocol),
        };
        session.send_if_modified(|state| state.ingest(record));
        if session.borrow().snapshot().fault.is_some() {
            let _ = io::copy(&mut reader, &mut io::sink()).await;
            return;
        }
    }
}
