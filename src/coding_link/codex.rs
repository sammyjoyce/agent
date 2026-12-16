//! Codex 0.178.0-alpha.7 experimental app-server on exclusive contained pipes.
//! The link owns child identity, containment, stderr, authorization and shutdown.
//! Drop the operation future on revocation. A lost call (including open) must
//! never cause another attempt. Resuming a known turn is inspection only.
mod binding;
mod evidence;
mod record;
mod session;
#[cfg(test)]
mod tests;

use serde_json::{Value, json};
use std::{future::poll_fn, task::Poll, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::watch;
use tokio::time::{Instant, sleep_until, timeout_at};
use uuid::Uuid;

pub use binding::{
    Binding, EXECUTABLE_SHA256, Fault, Inspection, Open, RUNTIME, SCHEMA_SHA256, ThreadState,
};
pub use evidence::*;
use session::{Input, Reply, Session, Verb};

const MAX_RECORD: usize = 1024 * 1024;
const MAX_INPUT: usize = 64 * 1024;
const MAX_REQUEST: usize = 128 * 1024;

fn bounded(deadline: Instant) -> Instant {
    deadline.min(Instant::now() + Duration::from_secs(30))
}

pub struct CodexRpc<W> {
    stdin: W,
    session: watch::Sender<Session>,
    events: watch::Receiver<Session>,
    seen: Snapshot,
}

impl<W: AsyncWrite + Unpin> CodexRpc<W> {
    /// Supply the earliest of the operation and authorization deadlines. Once
    /// opening has begun any connect error can represent an existing thread;
    /// never infer permission to start again from an error or cancellation.
    pub async fn connect(
        stdin: W,
        stdout: impl AsyncRead + Unpin + Send + 'static,
        expected: Binding,
        deadline: Instant,
    ) -> Result<Self, Fault> {
        let deadline = bounded(deadline);
        expected.validate()?;
        let (method, profile) = expected.open_request();
        let resume = expected
            .resume_target()
            .map(|(thread, turn)| (thread.to_owned(), turn.to_owned()));
        let (session, events) = watch::channel(Session::new(expected));
        let reader = session.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = reader.closed() => (),
                _ = drain(stdout, &reader) => (),
            }
        });
        let mut rpc = Self {
            stdin,
            session,
            events,
            seen: Snapshot::default(),
        };
        let initialize = json!({
            "clientInfo": {
                "name": binding::CLIENT_NAME,
                "version": binding::CLIENT_VERSION,
            },
            "capabilities": {"experimentalApi": true},
        });
        rpc.call(
            Verb::Initialize,
            "initialize",
            initialize,
            Input::None,
            deadline,
        )
        .await?;
        rpc.initialized(deadline).await?;
        rpc.call(Verb::Open, method, profile, Input::None, deadline)
            .await?;
        if rpc.inspect(deadline).await?.thread != ThreadState::Idle {
            return Err(Fault::NotEligible);
        }
        if let Some((thread_id, turn_id)) = resume {
            rpc.call(
                Verb::Turns,
                "thread/turns/list",
                json!({"threadId":thread_id,"limit":2,"itemsView":"notLoaded"}),
                Input::None,
                deadline,
            )
            .await?;
            rpc.call(
                Verb::Items,
                "thread/items/list",
                json!({"threadId":thread_id,"turnId":turn_id,"limit":8}),
                Input::None,
                deadline,
            )
            .await?;
        }
        rpc.seen = rpc.snapshot();
        if let Some(fault) = rpc.seen.fault {
            return Err(fault);
        }
        Ok(rpc)
    }

    /// Private identity for the caller's exact-thread resume. Never include it in a status view.
    pub fn thread_id(&self) -> Option<String> {
        self.session.borrow().thread_id().map(str::to_owned)
    }

    pub fn snapshot(&self) -> Snapshot {
        self.session.borrow().snapshot()
    }

    /// Sensitive payload only for an already authorized question UI, never status.
    pub fn question(&self) -> Option<QuestionOffer> {
        self.session.borrow().question_offer().cloned()
    }

    /// Wait for different cumulative evidence. A local wait timeout sends nothing.
    pub async fn changed(&mut self, deadline: Instant) -> Result<Snapshot, Fault> {
        if let Some(fault) = self.seen.fault {
            return Err(fault);
        }
        self.seen = timeout_at(
            bounded(deadline),
            self.events.wait_for(|state| state.snapshot() != self.seen),
        )
        .await
        .map_err(|_| Fault::Deadline)?
        .map_err(|_| Fault::Closed)?
        .snapshot();
        Ok(self.seen)
    }

    pub async fn inspect(&mut self, deadline: Instant) -> Result<Inspection, Fault> {
        let thread_id = self.thread_id_required()?;
        let params = json!({"threadId": thread_id, "includeTurns": false});
        match self
            .call(
                Verb::Read,
                "thread/read",
                params,
                Input::None,
                bounded(deadline),
            )
            .await?
        {
            Reply::Inspection(inspection) => Ok(inspection),
            _ => Err(self.poisoned(Fault::Protocol)),
        }
    }

    /// One prompt, only on a freshly created, verified idle thread.
    pub async fn start_turn(
        &mut self,
        client_id: &str,
        text: &str,
        deadline: Instant,
    ) -> Result<TurnReceipt, Fault> {
        let deadline = bounded(deadline);
        let snapshot = self.snapshot();
        if !snapshot.can_start_turn() {
            return Err(snapshot.fault.unwrap_or(Fault::NotEligible));
        }
        if !valid_text(client_id, text) {
            return Err(Fault::InvalidInput);
        }
        let thread = self.thread_id_required()?;
        let model = self.session.borrow().model().to_owned();
        self.inspect(deadline).await?;
        let params = json!({
            "threadId": thread,
            "clientUserMessageId": client_id,
            "input": [{"type":"text", "text":text}],
            "collaborationMode": {"mode":"plan", "settings":{"model":model}},
        });
        match self
            .call(
                Verb::Start,
                "turn/start",
                params,
                Input::Prompt { client_id, text },
                deadline,
            )
            .await?
        {
            Reply::Turn(receipt) => Ok(receipt),
            _ => Err(self.poisoned(Fault::Protocol)),
        }
    }

    /// One correction only, never redirected to a different active turn.
    pub async fn steer(
        &mut self,
        turn_id: &str,
        client_id: &str,
        text: &str,
        deadline: Instant,
    ) -> Result<Receipt, Fault> {
        let deadline = bounded(deadline);
        self.session.borrow().check_steer(turn_id, client_id)?;
        if !valid_text(client_id, text) {
            return Err(Fault::InvalidInput);
        }
        let thread = self.thread_id_required()?;
        self.inspect(deadline).await?;
        let params = json!({
            "threadId": thread,
            "expectedTurnId": turn_id,
            "clientUserMessageId": client_id,
            "input": [{"type":"text", "text":text}],
        });
        match self
            .call(
                Verb::Steer,
                "turn/steer",
                params,
                Input::Steer {
                    turn_id,
                    client_id,
                    text,
                },
                deadline,
            )
            .await?
        {
            Reply::Correction(receipt) => Ok(receipt),
            _ => Err(self.poisoned(Fault::Protocol)),
        }
    }

    /// Only an unmodified, current offer from this pipe. A write is not a resolution.
    pub async fn answer(
        &mut self,
        offer: &QuestionOffer,
        choice: &str,
        deadline: Instant,
    ) -> Result<Resolution, Fault> {
        if choice.len() > 256 || !binding::valid_identifier(&offer.id) {
            return Err(Fault::InvalidInput);
        }
        let frame = json!({"id":offer.request_id,"result":{"answers":{(offer.id.as_str()):{"answers":[choice]}}}});
        self.exchange(
            Verb::Answer,
            String::new(),
            frame,
            Input::Answer { offer, choice },
            bounded(deadline),
        )
        .await?;
        Ok(Resolution::Resolved)
    }

    fn thread_id_required(&self) -> Result<String, Fault> {
        self.session
            .borrow()
            .thread_id()
            .map(str::to_owned)
            .ok_or(Fault::Protocol)
    }

    fn poisoned(&self, fault: Fault) -> Fault {
        self.session.send_modify(|session| session.poison(fault));
        fault
    }

    async fn initialized(&mut self, deadline: Instant) -> Result<(), Fault> {
        let frame = b"{\"method\":\"initialized\"}\n";
        let exchange = async {
            self.stdin.write_all(frame).await.map_err(|_| Fault::Io)?;
            self.stdin.flush().await.map_err(|_| Fault::Io)
        };
        let result = timeout_at(deadline, exchange)
            .await
            .map_err(|_| Fault::Deadline)
            .and_then(|result| result);
        if let Err(fault) = result {
            return Err(self.poisoned(fault));
        }
        Ok(())
    }

    async fn call(
        &mut self,
        verb: Verb,
        method: &str,
        params: Value,
        input: Input<'_>,
        deadline: Instant,
    ) -> Result<Reply, Fault> {
        let id = Uuid::new_v4().to_string();
        let frame = json!({"id":id,"method":method,"params":params});
        self.exchange(verb, id, frame, input, deadline).await
    }

    async fn exchange(
        &mut self,
        verb: Verb,
        id: String,
        frame: Value,
        input: Input<'_>,
        deadline: Instant,
    ) -> Result<Reply, Fault> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| Fault::InvalidInput)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_REQUEST {
            return Err(Fault::FrameTooLarge);
        }
        let mut start = Ok(());
        self.session.send_if_modified(|state| {
            start = state.begin(verb, id, input, deadline);
            start.is_ok()
        });
        start?;
        let mut guard = InFlight {
            session: &self.session,
            armed: true,
        };
        let mut state = self.session.subscribe();
        let exchange = async {
            let mut remaining = bytes.as_slice();
            while !remaining.is_empty() {
                tokio::select! {
                    biased;
                    _ = state.wait_for(|s|s.writable().is_err()) => return Err(Fault::Interrupted),
                    n = poll_fn(|cx| {
                        let mut result = Poll::Pending;
                        self.session.send_if_modified(|s| {
                            result = match s.writable() {
                                Err(fault) => Poll::Ready(Err(fault)),
                                Ok(()) => match std::pin::Pin::new(&mut self.stdin).poll_write(cx,remaining) {
                                    Poll::Ready(Ok(0) | Err(_)) => Poll::Ready(Err(Fault::Io)),
                                    Poll::Ready(Ok(n)) => {if n == remaining.len() {s.sent();} Poll::Ready(Ok(n))},
                                    Poll::Pending => Poll::Pending,
                                },
                            };
                            false
                        });
                        result
                    }) => remaining = &remaining[n?..],
                }
            }
            self.stdin.flush().await.map_err(|_| Fault::Io)?;
            state
                .wait_for(|s| s.result().is_some())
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
        guard.armed = false;
        if let Err(fault) = reply {
            self.session.send_modify(|s| s.poison(fault));
        }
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

fn valid_text(client_message_id: &str, text: &str) -> bool {
    binding::valid_identifier(client_message_id)
        && text.len() <= MAX_INPUT
        && !text.trim().is_empty()
        && !text.trim_start().starts_with('/')
        && !text.contains('\0')
}

async fn drain(stdout: impl AsyncRead + Unpin, session: &watch::Sender<Session>) {
    let mut reader = BufReader::new(stdout);
    let mut bytes = Vec::new();
    let mut budget = 8 * MAX_RECORD;
    for _ in 0..4096 {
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
            Ok(n) if n > budget => Err(Fault::FrameTooLarge),
            Ok(n) => {
                budget -= n;
                record::parse(&bytes).map_err(|_| Fault::Protocol)
            }
        };
        session.send_if_modified(|state| state.ingest(record));
        if session.borrow().snapshot().fault.is_some() {
            return;
        }
    }
    session.send_modify(|state| state.poison(Fault::FrameTooLarge));
}
