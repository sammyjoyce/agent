//! A single private Rex creation. Registration proves placement, never permission to start work.

mod daemon;
mod linux;

use std::{
    ffi::OsString,
    fs::{self, Metadata, Permissions},
    os::{fd::AsRawFd, unix::fs::PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::timeout,
};
use uuid::Uuid;

use crate::rex::{BlockId, HostId, RexPane, WorkerBinding};
use daemon::Daemon;
pub use linux::ProcessBirth;
use linux::{Executable, Peer};

pub const LINK_SUBCOMMAND: &str = "coding-link";
const DEADLINE: Duration = Duration::from_secs(20);
const MAX_REGISTRATION: usize = 512;

/// Supplied only by the trusted local execution host, never by a client request.
#[derive(Serialize)]
pub struct PlacementPolicy {
    pub rex: PathBuf,
    pub rex_sha256: [u8; 32],
    pub socket: PathBuf,
    pub host: HostId,
    pub instance: Uuid,
    pub link_sha256: [u8; 32],
    pub cwd: PathBuf,
    pub registration_dir: PathBuf,
}

/// Private receipt. Stored evidence cannot recreate the live process handles.
#[derive(Serialize)]
pub struct Binding {
    pub launch: Uuid,
    pub incarnation: Uuid,
    pub socket: PathBuf,
    pub host: HostId,
    pub instance: Uuid,
    pub daemon: ProcessBirth,
    pub pane: WorkerBinding,
    pub link: ProcessBirth,
    pub cwd: PathBuf,
    pub rex_sha256: [u8; 32],
    pub link_sha256: [u8; 32],
}

pub struct VerifiedPlacement {
    binding: Binding,
    daemon: Option<Daemon>,
    link: Peer,
    argv: [OsString; 4],
    channel: Metadata,
}

impl VerifiedPlacement {
    pub fn binding(&self) -> &Binding {
        &self.binding
    }

    /// A failed or cancelled check permanently invalidates this placement.
    pub async fn revalidate(&mut self, stream: &UnixStream) -> Result<()> {
        let daemon = self.daemon.take().context("placement invalidated")?;
        let binding = &self.binding;
        ensure!(
            linux::same_file(&self.channel, &channel_identity(stream)?),
            "registration channel changed"
        );
        linux::connected(stream)?;
        linux::private_dir(&binding.cwd)?;
        self.link
            .check_link(binding.daemon, &self.argv, &binding.cwd)?;
        timeout(
            DEADLINE,
            daemon.inspect(
                &binding.pane,
                binding.link,
                self.link.executable(),
                &binding.cwd,
            ),
        )
        .await??;
        self.link
            .check_link(binding.daemon, &self.argv, &binding.cwd)?;
        linux::connected(stream)?;
        self.daemon = Some(daemon);
        Ok(())
    }

    pub fn link_exited(&self) -> Result<bool> {
        self.link.exited()
    }

    /// Only pidfd readiness proves link death. It says nothing about descendants.
    pub async fn wait_for_link_exit(&self, limit: Duration) -> Result<()> {
        self.link.wait_for_exit(limit).await
    }
}

fn channel_identity(stream: &UnixStream) -> Result<Metadata> {
    Ok(fs::metadata(format!(
        "/proc/self/fd/{}",
        stream.as_raw_fd()
    ))?)
}

/// Invoke once per authorized launch. Errors and cancellation can hide a successful creation.
pub(super) async fn place(
    policy: PlacementPolicy,
    launch: Uuid,
    current: impl FnOnce() -> bool,
) -> Result<(VerifiedPlacement, UnixStream)> {
    timeout(DEADLINE, place_once(policy, launch, current)).await?
}

async fn place_once(
    policy: PlacementPolicy,
    launch: Uuid,
    current: impl FnOnce() -> bool,
) -> Result<(VerifiedPlacement, UnixStream)> {
    ensure!(!launch.is_nil(), "missing launch identity");
    linux::private_dir(&policy.cwd)?;
    linux::private_dir(&policy.registration_dir)?;
    ensure!(
        !policy.registration_dir.starts_with(&policy.cwd)
            && !policy.socket.starts_with(&policy.cwd),
        "placement sockets inside worker cwd"
    );
    let exe = Executable::current()?;
    let rex = Executable::rex(policy.rex)?;
    tokio::try_join!(
        rex.verify_digest(policy.rex_sha256),
        exe.verify_digest(policy.link_sha256)
    )?;
    let daemon = Daemon::connect(rex, &policy.socket, &policy.host, policy.instance).await?;
    let rendezvous = Rendezvous::bind(&policy.registration_dir)?;
    let argv = [
        exe.path().into(),
        LINK_SUBCOMMAND.into(),
        rendezvous.path.clone().into_os_string(),
        launch.to_string().into(),
    ];
    ensure!(current(), "Placement authorization revoked");
    let (pane, (mut stream, link, registration)) = tokio::try_join!(
        daemon.create(&policy.cwd, &argv),
        rendezvous.accept(exe, launch),
    )?;
    drop(rendezvous);
    ensure!(
        registration.block == pane.block_id,
        "link did not register the created block"
    );
    let binding = Binding {
        launch,
        incarnation: registration.incarnation,
        socket: policy.socket,
        host: policy.host,
        instance: policy.instance,
        daemon: daemon.birth(),
        pane,
        link: link.birth(),
        cwd: policy.cwd,
        rex_sha256: policy.rex_sha256,
        link_sha256: policy.link_sha256,
    };
    let mut placement = VerifiedPlacement {
        binding,
        daemon: Some(daemon),
        link,
        argv,
        channel: channel_identity(&stream)?,
    };
    placement.revalidate(&stream).await?;
    stream
        .write_all(registration.incarnation.as_bytes())
        .await?;
    Ok((placement, stream))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    launch: Uuid,
    incarnation: Uuid,
    birth: ProcessBirth,
    block: BlockId,
}

struct Rendezvous {
    path: PathBuf,
    file: Metadata,
    listener: UnixListener,
}

impl Rendezvous {
    fn bind(dir: &Path) -> Result<Self> {
        let path = dir.join(Uuid::new_v4().simple().to_string());
        let listener = UnixListener::bind(&path)?;
        let file = path.symlink_metadata()?;
        let endpoint = Self {
            path,
            file,
            listener,
        };
        fs::set_permissions(&endpoint.path, Permissions::from_mode(0o600))?;
        Ok(endpoint)
    }

    async fn accept(
        &self,
        exe: Executable,
        launch: Uuid,
    ) -> Result<(UnixStream, Peer, Registration)> {
        let (mut stream, _) = self.listener.accept().await?;
        let peer = Peer::pin(&stream, exe)?;
        let len = usize::from(stream.read_u16().await?);
        ensure!(len <= MAX_REGISTRATION, "oversized link registration");
        let mut body = vec![0; len];
        stream.read_exact(&mut body).await?;
        let hello: Registration =
            serde_json::from_slice(&body).map_err(|_| anyhow!("invalid link registration"))?;
        ensure!(
            hello.launch == launch && !hello.incarnation.is_nil() && hello.birth == peer.birth(),
            "wrong link registration"
        );
        Ok((stream, peer, hello))
    }
}

impl Drop for Rendezvous {
    fn drop(&mut self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|file| linux::same_file(&file, &self.file))
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Private foreground entry. No restored argv or registration alone authorizes a child.
pub(super) async fn register(
    socket: &Path,
    launch: Uuid,
) -> Result<(UnixStream, Uuid, ProcessBirth)> {
    timeout(DEADLINE, async {
        ensure!(!launch.is_nil(), "missing launch identity");
        let pane = RexPane::from_env()?.context("missing link block")?;
        let hello = Registration {
            launch,
            incarnation: Uuid::new_v4(),
            birth: linux::foreground_birth()?,
            block: pane.block().clone(),
        };
        let name = socket
            .file_name()
            .and_then(|s| s.to_str())
            .context("missing registration name")?;
        ensure!(
            Uuid::parse_str(name)?.simple().to_string() == name,
            "invalid registration name"
        );
        linux::private_socket(socket)?;
        let mut stream = UnixStream::connect(socket).await?;
        let host = Peer::pin(&stream, Executable::current()?)?;
        let body = serde_json::to_vec(&hello)?;
        stream.write_u16(body.len().try_into()?).await?;
        stream.write_all(&body).await?;
        let mut ack = [0; 16];
        stream.read_exact(&mut ack).await?;
        ensure!(
            &ack == hello.incarnation.as_bytes(),
            "wrong registration acknowledgment"
        );
        host.check()?;
        linux::connected(&stream)?;
        Ok((stream, hello.incarnation, hello.birth))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[tokio::test]
    async fn cancelled_registration_removes_only_the_socket_it_created() -> Result<()> {
        let root = tempfile::tempdir()?;
        let listener = Rendezvous::bind(root.path())?;
        let path = listener.path.clone();
        drop(listener);
        assert!(!path.try_exists()?);

        let displaced = Rendezvous::bind(root.path())?;
        let path = displaced.path.clone();
        fs::rename(&path, root.path().join("displaced"))?;
        let _other = UnixListener::bind(&path)?;
        drop(displaced);
        assert!(path.try_exists()?);
        Ok(())
    }

    #[test]
    fn registration_and_workspace_must_be_private_canonical_directories() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().canonicalize()?;
        fs::set_permissions(&dir, Permissions::from_mode(0o700))?;
        linux::private_dir(&dir)?;
        let alias = dir.join("alias");
        symlink(&dir, &alias)?;
        assert!(linux::private_dir(&alias).is_err());
        assert!(linux::private_dir(Path::new(".")).is_err());
        fs::set_permissions(&dir, Permissions::from_mode(0o750))?;
        assert!(linux::private_dir(&dir).is_err());
        Ok(())
    }
}
