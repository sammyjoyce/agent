use std::fmt;
use std::marker::PhantomData;
use std::time::Duration;

use serde::Deserialize;
use serde::de::{DeserializeOwned, Deserializer, MapAccess, Visitor, value::MapAccessDeserializer};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

const MAX_FRAME: usize = 64 * 1024;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_FRAMES: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Delivery {
    #[default]
    NotSent,
    MaybeDelivered,
    Replied,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    Identity,
    Unverified,
    NotEligible,
    Protocol,
    Remote,
    Limit,
    Deadline,
    Cancelled,
    Io,
    Closed,
    Interrupted,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "agy ACP {self:?}")
    }
}

impl std::error::Error for Fault {}

// Serde also accepts positional arrays for structs. JSON-RPC requires named
// members; in particular an array must never qualify as a refusal object.
pub(super) fn object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<T, D::Error> {
    struct Object<T>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
        type Value = T;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an ACP object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }
    de.deserialize_map(Object(PhantomData))
}

#[derive(Deserialize)]
pub(super) enum Version {
    #[serde(rename = "2.0")]
    V2,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RemoteError {
    pub code: i64,
    pub message: String,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Frame<T> {
    Success {
        #[serde(rename = "jsonrpc")]
        _version: Version,
        id: u64,
        #[serde(
            deserialize_with = "object",
            bound(deserialize = "T: Deserialize<'de>")
        )]
        result: T,
    },
    Error {
        #[serde(rename = "jsonrpc")]
        _version: Version,
        id: u64,
        #[serde(deserialize_with = "object")]
        error: RemoteError,
    },
}

pub(super) enum Reply<T> {
    Success(T),
    Error(RemoteError),
}

pub(super) struct Pipe<R, W> {
    stdin: W,
    stdout: BufReader<R>,
    deadline: Instant,
    fault: Option<Fault>,
    next_id: u64,
    frames: usize,
    bytes: usize,
}

async fn unexpected_output(stdout: &mut BufReader<impl AsyncRead + Unpin>) -> Fault {
    match stdout.fill_buf().await {
        Ok([]) => Fault::Closed,
        Ok(_) => Fault::Interrupted,
        Err(_) => Fault::Io,
    }
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Pipe<R, W> {
    pub fn new(stdin: W, stdout: R, deadline: Instant) -> Self {
        Self {
            stdin,
            stdout: BufReader::new(stdout),
            deadline: deadline.min(Instant::now() + Duration::from_secs(30)),
            fault: None,
            next_id: (Uuid::new_v4().as_u128() as u64) & ((1 << 52) - 1),
            frames: 0,
            bytes: 0,
        }
    }

    #[cfg(test)]
    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn fault(&self) -> Option<Fault> {
        self.fault
    }

    pub fn fail(&mut self, fault: Fault) -> Fault {
        *self.fault.get_or_insert(fault)
    }

    fn poison_until_finished(&mut self, until: Instant) -> Result<(), Fault> {
        if let Some(fault) = self.fault {
            return Err(fault);
        }
        if Instant::now() >= until {
            return Err(self.fail(Fault::Deadline));
        }

        self.fault = Some(Fault::Cancelled);
        Ok(())
    }

    fn finish<T>(&mut self, result: Result<T, Fault>, until: Instant) -> Result<T, Fault> {
        let result = if Instant::now() >= until {
            Err(Fault::Deadline)
        } else {
            result
        };
        self.fault = result.as_ref().err().copied();
        result
    }

    pub async fn send(
        &mut self,
        frame: Value,
        delivery: &mut Delivery,
        until: Instant,
    ) -> Result<(), Fault> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| self.fail(Fault::Protocol))?;
        bytes.push(b'\n');
        if bytes.len() > MAX_FRAME {
            return Err(self.fail(Fault::Limit));
        }
        let until = until.min(self.deadline);
        self.poison_until_finished(until)?;

        let result = tokio::select! {
            biased;
            _ = sleep_until(until) => Err(Fault::Deadline),
            fault = unexpected_output(&mut self.stdout) => Err(fault),
            write = async {
                *delivery = Delivery::MaybeDelivered;
                self.stdin.write_all(&bytes).await?;
                self.stdin.flush().await
            } => write.map_err(|_| Fault::Io),
        };
        self.finish(result, until)
    }

    pub async fn read<T: DeserializeOwned>(&mut self) -> Result<Option<T>, Fault> {
        self.poison_until_finished(self.deadline)?;
        let mut bytes = Vec::new();
        let mut reader = (&mut self.stdout).take(MAX_FRAME as u64 + 1);
        let result = tokio::select! {
            biased;
            _ = sleep_until(self.deadline) => Err(Fault::Deadline),
            read = reader.read_until(b'\n', &mut bytes) => match read {
                Err(_) => Err(Fault::Io),
                Ok(0) => Ok(None),
                Ok(n) if n > MAX_FRAME || self.bytes + n > MAX_BYTES || self.frames >= MAX_FRAMES => Err(Fault::Limit),
                Ok(_) if bytes.last() != Some(&b'\n') => Err(Fault::Protocol),
                Ok(n) => {
                    self.bytes += n;
                    self.frames += 1;
                    serde_json::from_slice(&bytes).map(Some).map_err(|_| Fault::Protocol)
                }
            }
        };
        self.finish(result, self.deadline)
    }

    pub async fn request(
        &mut self,
        method: &str,
        params: Value,
        delivery: &mut Delivery,
    ) -> Result<u64, Fault> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(
            json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}),
            delivery,
            self.deadline,
        )
        .await?;
        Ok(id)
    }

    pub async fn call<T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: Value,
        delivery: &mut Delivery,
    ) -> Result<Reply<T>, Fault> {
        let expected = self.request(method, params, delivery).await?;
        let reply = match self.read::<Frame<T>>().await? {
            Some(Frame::Success { id, result, .. }) if id == expected => Reply::Success(result),
            Some(Frame::Error { id, error, .. }) if id == expected => Reply::Error(error),
            Some(_) => return Err(self.fail(Fault::Protocol)),
            None => return Err(self.fail(Fault::Closed)),
        };
        *delivery = Delivery::Replied;
        Ok(reply)
    }
}
