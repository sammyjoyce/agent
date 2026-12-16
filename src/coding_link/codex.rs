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
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::{future::poll_fn, task::Poll, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::Notify;
use tokio::time::{Instant, sleep_until, timeout_at};
use uuid::Uuid;

pub use binding::{
    Binding, EXECUTABLE_SHA256, Fault, Inspection, Open, RUNTIME, SCHEMA_SHA256, ThreadState,
};
pub use evidence::*;
use record::Record;
use session::{Input, Reply, Session, Verb};

const MAX_RECORD: usize = 1024 * 1024;
const MAX_BACKLOG_RECORDS: usize = 256;
const MAX_BACKLOG_BYTES: usize = 4 * MAX_RECORD;
const MAX_INPUT: usize = 64 * 1024;
const MAX_REQUEST: usize = 128 * 1024;

const _: () = assert!(MAX_BACKLOG_RECORDS > 0);
const _: () = assert!(MAX_BACKLOG_BYTES >= MAX_RECORD);

fn bounded(deadline: Instant) -> Instant {
    deadline.min(Instant::now() + Duration::from_secs(30))
}

#[derive(Default)]
struct BacklogState {
    items: VecDeque<Record>,
    bytes: usize,
    terminal: Option<Fault>,
    cancelled: bool,
    poisoned: bool,
    closed: bool,
    reader_done: bool,
}

struct Backlog {
    state: Mutex<BacklogState>,
    readable: Notify,
    space: Notify,
    closed: Notify,
}

impl Backlog {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(BacklogState::default()),
            readable: Notify::new(),
            space: Notify::new(),
            closed: Notify::new(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, BacklogState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn visible_fault(&self) -> Option<Fault> {
        let state = self.lock();
        if state.cancelled {
            return Some(Fault::Cancelled);
        }
        if state.items.is_empty() {
            state
                .terminal
                .or_else(|| state.reader_done.then_some(Fault::Closed))
        } else {
            None
        }
    }

    fn take_all(&self) -> (VecDeque<Record>, Option<Fault>) {
        let mut state = self.lock();
        if state.cancelled {
            state.items.clear();
            state.bytes = 0;
            drop(state);
            self.space.notify_one();
            return (VecDeque::new(), Some(Fault::Cancelled));
        }
        let items = std::mem::take(&mut state.items);
        state.bytes = 0;
        let fault = state
            .terminal
            .or_else(|| state.reader_done.then_some(Fault::Closed));
        drop(state);
        self.space.notify_one();
        (items, fault)
    }

    async fn wait_readable(&self) {
        loop {
            let notified = self.readable.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.lock();
                if !state.items.is_empty()
                    || state.cancelled
                    || state.terminal.is_some()
                    || state.reader_done
                {
                    return;
                }
            }
            notified.await;
        }
    }

    async fn wait_closed(&self) {
        loop {
            let notified = self.closed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.lock().closed {
                return;
            }
            notified.await;
        }
    }

    async fn wait_space(&self) -> bool {
        loop {
            let notified = self.space.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.lock();
                if state.closed || state.poisoned {
                    return false;
                }
                if state.items.len() < MAX_BACKLOG_RECORDS
                    && state.bytes.saturating_add(MAX_RECORD) <= MAX_BACKLOG_BYTES
                {
                    return true;
                }
            }
            notified.await;
        }
    }

    fn push(&self, record: Record, len: usize) -> bool {
        let mut state = self.lock();
        if state.closed || state.poisoned {
            return false;
        }
        state.items.push_back(record);
        state.bytes = state.bytes.saturating_add(len);
        drop(state);
        self.readable.notify_one();
        true
    }

    fn fail_terminal(&self, fault: Fault) {
        let mut state = self.lock();
        if !state.closed && !state.poisoned {
            state.terminal.get_or_insert(fault);
        }
        drop(state);
        self.readable.notify_one();
    }

    fn finish_reader(&self) {
        let mut state = self.lock();
        state.reader_done = true;
        drop(state);
        self.readable.notify_one();
    }

    fn mark_poisoned(&self) {
        let mut state = self.lock();
        state.poisoned = true;
        state.items.clear();
        state.bytes = 0;
        drop(state);
        self.space.notify_one();
    }

    fn cancel(&self) {
        let mut state = self.lock();
        state.cancelled = true;
        state.poisoned = true;
        state.items.clear();
        state.bytes = 0;
        drop(state);
        self.space.notify_one();
    }

    fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.items.clear();
        state.bytes = 0;
        drop(state);
        self.space.notify_one();
        self.closed.notify_waiters();
    }

    #[cfg(test)]
    fn occupancy(&self) -> (usize, usize) {
        let state = self.lock();
        (state.items.len(), state.bytes)
    }
}

struct CancelGuard {
    backlog: Arc<Backlog>,
    armed: bool,
}

impl CancelGuard {
    fn new(backlog: Arc<Backlog>) -> Self {
        Self {
            backlog,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if self.armed {
            self.backlog.cancel();
        }
    }
}

pub struct CodexRpc<W> {
    stdin: W,
    session: Session,
    backlog: Arc<Backlog>,
    seen: Snapshot,
}

impl<W> Drop for CodexRpc<W> {
    fn drop(&mut self) {
        self.backlog.close();
    }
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
        let backlog = Backlog::new();
        let reader = Arc::clone(&backlog);
        tokio::spawn(async move {
            tokio::select! {
                _ = reader.wait_closed() => (),
                _ = drain(stdout, &reader) => (),
            }
            reader.finish_reader();
        });
        let mut rpc = Self {
            stdin,
            session: Session::new(expected),
            backlog,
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
        rpc.drain_backlog();
        rpc.seen = rpc.snapshot();
        if let Some(fault) = rpc.seen.fault {
            return Err(fault);
        }
        Ok(rpc)
    }

    /// Private identity for the caller's exact-thread resume. Never include it in a status view.
    pub fn thread_id(&self) -> Option<String> {
        self.session.thread_id().map(str::to_owned)
    }

    #[cfg(test)]
    fn backlog_occupancy(&self) -> (usize, usize) {
        self.backlog.occupancy()
    }

    pub fn snapshot(&self) -> Snapshot {
        let mut snapshot = self.session.snapshot();
        if snapshot.fault.is_none() {
            snapshot.fault = self.backlog.visible_fault();
        }
        snapshot
    }

    /// Sensitive payload only for an already authorized question UI, never status.
    pub fn question(&self) -> Option<QuestionOffer> {
        if self.backlog.visible_fault().is_some() {
            return None;
        }
        self.session.question_offer().cloned()
    }

    /// Wait for different cumulative evidence. A local wait timeout sends nothing.
    pub async fn changed(&mut self, deadline: Instant) -> Result<Snapshot, Fault> {
        if let Some(fault) = self.seen.fault {
            return Err(fault);
        }
        let deadline = bounded(deadline);
        loop {
            self.drain_backlog();
            let snapshot = self.session.snapshot();
            if snapshot != self.seen {
                self.seen = snapshot;
                return Ok(snapshot);
            }
            timeout_at(deadline, self.backlog.wait_readable())
                .await
                .map_err(|_| Fault::Deadline)?;
        }
    }

    pub async fn inspect(&mut self, deadline: Instant) -> Result<Inspection, Fault> {
        self.drain_backlog();
        if let Some(fault) = self.session.snapshot().fault {
            return Err(fault);
        }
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
        self.drain_backlog();
        let snapshot = self.snapshot();
        if !snapshot.can_start_turn() {
            return Err(snapshot.fault.unwrap_or(Fault::NotEligible));
        }
        if !valid_text(client_id, text) {
            return Err(Fault::InvalidInput);
        }
        let thread = self.thread_id_required()?;
        let model = self.session.model().to_owned();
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
        self.drain_backlog();
        self.session.check_steer(turn_id, client_id)?;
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
        self.drain_backlog();
        if let Some(fault) = self.session.snapshot().fault {
            return Err(fault);
        }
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

    fn drain_backlog(&mut self) {
        let (items, fault) = self.backlog.take_all();
        for record in items {
            self.session.ingest(Ok(record));
            if self.session.snapshot().fault.is_some() {
                self.backlog.mark_poisoned();
                return;
            }
        }
        if let Some(fault) = fault {
            self.session.poison(fault);
            self.backlog.mark_poisoned();
        }
    }

    fn thread_id_required(&self) -> Result<String, Fault> {
        self.session
            .thread_id()
            .map(str::to_owned)
            .ok_or(Fault::Protocol)
    }

    fn poisoned(&mut self, fault: Fault) -> Fault {
        self.session.poison(fault);
        self.backlog.mark_poisoned();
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
        self.drain_backlog();
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| Fault::InvalidInput)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_REQUEST {
            return Err(Fault::FrameTooLarge);
        }
        self.session.begin(verb, id, input, deadline)?;
        let mut guard = CancelGuard::new(Arc::clone(&self.backlog));
        let exchange = async {
            let mut remaining = bytes.as_slice();
            while !remaining.is_empty() {
                self.drain_backlog();
                self.session.writable()?;
                tokio::select! {
                    biased;
                    _ = self.backlog.wait_readable() => {
                        self.drain_backlog();
                        self.session.writable()?;
                    }
                    n = poll_fn(|cx| {
                        match std::pin::Pin::new(&mut self.stdin).poll_write(cx, remaining) {
                            Poll::Ready(Ok(0) | Err(_)) => Poll::Ready(Err(Fault::Io)),
                            Poll::Ready(Ok(n)) => {
                                if n == remaining.len() {
                                    self.session.sent();
                                }
                                Poll::Ready(Ok(n))
                            }
                            Poll::Pending => Poll::Pending,
                        }
                    }) => remaining = &remaining[n?..],
                }
            }
            loop {
                self.drain_backlog();
                if let Some(Err(fault)) = self.session.result() {
                    return Err(fault);
                }
                tokio::select! {
                    biased;
                    _ = self.backlog.wait_readable() => (),
                    res = self.stdin.flush() => {
                        res.map_err(|_| Fault::Io)?;
                        break;
                    }
                }
            }
            loop {
                self.drain_backlog();
                if let Some(result) = self.session.result() {
                    return result;
                }
                self.backlog.wait_readable().await;
            }
        };
        let reply = tokio::select! {
            biased;
            _ = sleep_until(deadline) => Err(Fault::Deadline),
            reply = exchange => reply,
        };
        guard.disarm();
        if let Err(fault) = reply {
            self.poisoned(fault);
        }
        reply
    }
}

fn valid_text(client_message_id: &str, text: &str) -> bool {
    binding::valid_identifier(client_message_id)
        && text.len() <= MAX_INPUT
        && !text.trim().is_empty()
        && !text.trim_start().starts_with('/')
        && !text.contains('\0')
}

async fn drain(stdout: impl AsyncRead + Unpin, backlog: &Backlog) {
    let mut reader = BufReader::new(stdout);
    let mut bytes = Vec::new();
    loop {
        if !backlog.wait_space().await {
            return;
        }
        bytes.clear();
        let len = match (&mut reader)
            .take(MAX_RECORD as u64 + 1)
            .read_until(b'\n', &mut bytes)
            .await
        {
            Err(_) => {
                backlog.fail_terminal(Fault::Io);
                return;
            }
            Ok(0) => {
                backlog.fail_terminal(Fault::Closed);
                return;
            }
            Ok(n) if n > MAX_RECORD => {
                backlog.fail_terminal(Fault::FrameTooLarge);
                return;
            }
            Ok(_) if bytes.last() != Some(&b'\n') => {
                backlog.fail_terminal(Fault::Protocol);
                return;
            }
            Ok(n) => n,
        };
        let record = match record::parse(&bytes) {
            Ok(record) => record,
            Err(_) => {
                backlog.fail_terminal(Fault::Protocol);
                return;
            }
        };
        if !backlog.push(record, len) {
            return;
        }
    }
}
