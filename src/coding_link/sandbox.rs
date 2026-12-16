use std::{
    collections::BTreeSet,
    ffi::CString,
    fs::File,
    io::{self, Read, Write},
    net::{Ipv4Addr, Ipv6Addr},
    num::NonZeroU16,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::MetadataExt},
    },
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
    net::TcpSocket,
    process::{ChildStdin, ChildStdout, Command},
    sync::oneshot,
    task::JoinHandle,
};
use uuid::Uuid;

use crate::{failover::Sha256Hex, serialized_spawn::SerializedTokioSpawn};

mod process;
#[cfg(test)]
mod tests;

pub use process::ChildIdentity;
use process::Container;

/// The host installs this profile and passes it only to its authenticated foreground link.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PiImage {
    pub bwrap: PinnedFile,
    pub pi: PinnedFile,
    pub node: PinnedFile,
    pub profile: PinnedFile,
    pub closure: BTreeSet<PathBuf>,
    pub provider: String,
    pub model: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PinnedFile {
    pub path: PathBuf,
    pub digest: Sha256Hex,
}

impl PinnedFile {
    fn verify(&self, roots: &BTreeSet<PathBuf>) -> Result<()> {
        let path = &self.path;
        ensure!(
            path.canonicalize()? == *path && roots.iter().any(|root| path.starts_with(root)),
            "Unpinned image origin"
        );
        let mut file = File::open(path)?;
        ensure!(file.metadata()?.is_file(), "Expected a pinned image file");
        let mut digest = Sha256::new();
        let mut buffer = [0; 16384];
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            digest.update(&buffer[..read]);
        }
        ensure!(
            hex::encode(digest.finalize()) == self.digest.as_str(),
            "Coding image digest changed"
        );
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HostResource {
    ToolLock {
        path: PathBuf,
        device: u64,
        inode: u64,
    },
    LoopbackTcp {
        port: NonZeroU16,
    },
}

impl HostResource {
    pub fn tool_lock(path: PathBuf) -> Result<Self> {
        let meta = private_directory(&path)?.metadata()?;
        Ok(Self::ToolLock {
            path,
            device: meta.dev(),
            inode: meta.ino(),
        })
    }
}

struct LockedDirectory(File);

impl Drop for LockedDirectory {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

pub struct Allocation {
    workspace: LockedDirectory,
    sessions: LockedDirectory,
    locks: Vec<LockedDirectory>,
    ports: Vec<TcpSocket>,
}

fn private_directory(path: &Path) -> Result<File> {
    ensure!(
        path.is_absolute()
            && path.components().all(|component| matches!(
                component,
                std::path::Component::RootDir | std::path::Component::Normal(_)
            )),
        "Expected a canonical private directory"
    );
    let name = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: Linux requires all unknown fields in open_how to be zero. Its fields are integers.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY) as u64;
    how.resolve = libc::RESOLVE_NO_SYMLINKS;
    // SAFETY: name and the zero-initialized open_how live for this syscall. On success it returns a new descriptor.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            libc::AT_FDCWD,
            name.as_ptr(),
            &how,
            size_of_val(&how),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: openat2 succeeded and this is the only owner of the descriptor.
    let file = unsafe { File::from_raw_fd(fd as i32) };
    let metadata = file.metadata()?;
    let owner = unsafe { libc::geteuid() };
    ensure!(
        metadata.uid() == owner && metadata.mode() & 0o077 == 0,
        "Coding directory must be private"
    );
    Ok(file)
}

fn disjoint(left: &Path, right: &Path) -> bool {
    !left.starts_with(right) && !right.starts_with(left)
}

fn lock(path: &Path) -> Result<LockedDirectory> {
    let file = private_directory(path)?;
    fs2::FileExt::try_lock_exclusive(&file).context("A coding resource is already in use")?;
    Ok(LockedDirectory(file))
}

impl Allocation {
    pub fn acquire(workspace: &Path, sessions: &Path, resources: &[HostResource]) -> Result<Self> {
        ensure!(resources.len() <= 32, "Too many host resources");
        ensure!(
            disjoint(workspace, sessions),
            "Session and workspace overlap"
        );
        let mut allocation = Self {
            workspace: lock(workspace)?,
            sessions: lock(sessions)?,
            locks: Vec::new(),
            ports: Vec::new(),
        };
        let session_dir = format!("/proc/self/fd/{}", allocation.sessions.0.as_raw_fd());
        ensure!(
            std::fs::read_dir(session_dir)?.next().is_none(),
            "Existing session needs inspection, not a fresh start"
        );
        let mut directories = vec![workspace, sessions];
        for resource in resources {
            match resource {
                HostResource::ToolLock {
                    path,
                    device,
                    inode,
                } => {
                    ensure!(
                        directories.iter().all(|other| disjoint(other, path)),
                        "Overlapping coding resources"
                    );
                    let held = lock(path)?;
                    let meta = held.0.metadata()?;
                    ensure!(
                        (meta.dev(), meta.ino()) == (*device, *inode),
                        "Host lock was replaced"
                    );
                    directories.push(path);
                    allocation.locks.push(held);
                }
                HostResource::LoopbackTcp { port } => {
                    let ipv4 = TcpSocket::new_v4()?;
                    ipv4.bind((Ipv4Addr::LOCALHOST, port.get()).into())
                        .context("IPv4 loopback port is busy")?;
                    allocation.ports.push(ipv4);
                    let ipv6 = match TcpSocket::new_v6() {
                        Err(error) if error.raw_os_error() == Some(libc::EAFNOSUPPORT) => continue,
                        socket => socket?,
                    };
                    match ipv6.bind((Ipv6Addr::LOCALHOST, port.get()).into()) {
                        Ok(()) => allocation.ports.push(ipv6),
                        Err(error) if error.kind() == io::ErrorKind::AddrNotAvailable => continue,
                        Err(error) => return Err(error).context("IPv6 loopback port is busy"),
                    }
                }
            }
        }
        Ok(allocation)
    }

    fn inspect_mounts(&self) -> io::Result<(std::fs::Metadata, std::fs::Metadata)> {
        Ok((self.workspace.0.metadata()?, self.sessions.0.metadata()?))
    }

    fn mounts(&self, command: &mut Command, settings: &io::PipeReader) {
        let settings = settings.as_raw_fd();
        let work = self.workspace.0.as_raw_fd();
        let sessions = self.sessions.0.as_raw_fd();
        command
            .arg("--bind-fd")
            .arg(work.to_string())
            .arg("/work")
            .arg("--bind-fd")
            .arg(sessions.to_string())
            .arg("/sessions")
            .arg("--ro-bind-data")
            .arg(settings.to_string())
            .arg("/tmp/agent/settings.json");
        // SAFETY: after fork only fcntl touches the owned mount descriptors. bwrap consumes them before CLI exec.
        unsafe {
            command.pre_exec(move || {
                for fd in [work, sessions, settings] {
                    if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
}

impl PiImage {
    fn command(&self, session: Uuid) -> Result<Command> {
        ensure!(
            !session.is_nil() && self.closure.len() <= 512,
            "Invalid coding session or image size"
        );
        for name in [&self.provider, &self.model] {
            ensure!(
                !name.is_empty()
                    && !name.starts_with('-')
                    && name.len() <= 128
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
                "Invalid fixed model"
            );
        }
        let mut command = Command::new(&self.bwrap.path);
        command
            .env_clear()
            .current_dir("/")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .args([
                "--unshare-user",
                "--unshare-pid",
                "--unshare-net",
                "--unshare-ipc",
                "--unshare-uts",
                "--unshare-cgroup",
                "--disable-userns",
                "--assert-userns-disabled",
                "--die-with-parent",
                "--new-session",
                "--clearenv",
                "--cap-drop",
                "ALL",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--tmpfs",
                "/tmp",
                "--dir",
                "/tmp/home",
                "--dir",
                "/tmp/agent",
                "--setenv",
                "HOME",
                "/tmp/home",
                "--setenv",
                "PI_OFFLINE",
                "1",
                "--setenv",
                "PATH",
                "/bin",
                "--chdir",
                "/work",
            ]);
        for root in &self.closure {
            ensure!(
                root.parent() == Some(Path::new("/nix/store"))
                    && root.canonicalize()? == *root
                    && root.is_dir(),
                "Invalid runtime closure root"
            );
            command.arg("--ro-bind").arg(root).arg(root);
        }
        self.pi.verify(&self.closure)?;
        self.node.verify(&self.closure)?;
        self.bwrap.verify(&self.closure)?;
        self.profile.verify(&self.closure)?;
        Ok(command)
    }

    /// Takes an already redeemed start slot. No prompt is part of this launch.
    pub fn start(
        &self,
        allocation: Allocation,
        session: Uuid,
    ) -> Result<(Writer, ChildStdin, ChildStdout)> {
        let mut command = self.command(session)?;
        let (settings, mut output) = io::pipe()?;
        output.write_all(br#"{"retry":{"enabled":false},"compaction":{"enabled":false}}"#)?;
        drop(output);
        allocation.mounts(&mut command, &settings);
        let (work, sessions) = allocation.inspect_mounts()?;
        let mut child = command
            .arg("--")
            .arg(&self.pi.path)
            .args([
                "--mode",
                "rpc",
                "--offline",
                "--no-extensions",
                "--no-mcp",
                "--no-skills",
                "--no-prompt-templates",
                "--no-themes",
                "--no-context-files",
                "--no-approve",
                "--agent-dir",
                "/tmp/agent",
                "--session-dir",
                "/sessions",
                "--tools",
                "workspace_edit",
                "--extension",
            ])
            .arg(&self.profile.path)
            .arg("--provider")
            .arg(&self.provider)
            .arg("--model")
            .arg(&self.model)
            .args(["--thinking", "off", "--session-id"])
            .arg(session.to_string())
            .spawn_serialized()?;
        let input = child.stdin.take().context("No writer input pipe")?;
        let output = child.stdout.take().context("No writer output pipe")?;
        let mut errors = child.stderr.take().context("No writer diagnostic pipe")?;
        let container = Container::new(
            child.id().context("Missing launcher identity")?,
            self.bwrap.path.clone(),
            self.node.path.clone(),
            work,
            sessions,
        );
        let (lifetime, lost) = oneshot::channel();
        let finished = tokio::spawn(async move {
            let _locks = allocation;
            let end = async {
                tokio::select! {
                    status = child.wait() => status,
                    _ = lost => { child.start_kill()?; child.wait().await }
                }
            };
            let mut sink = tokio::io::sink();
            let (status, drained) = tokio::join!(end, tokio::io::copy(&mut errors, &mut sink));
            drained?;
            status
        });
        Ok((
            Writer {
                container,
                lifetime,
                finished,
            },
            input,
            output,
        ))
    }
}

pub struct Writer {
    container: Container,
    lifetime: oneshot::Sender<()>,
    finished: JoinHandle<io::Result<ExitStatus>>,
}

impl Writer {
    pub fn inspect(&self) -> Result<ChildIdentity> {
        ensure!(!self.finished.is_finished(), "Writer is no longer running");
        self.container.inspect()
    }

    pub async fn wait(self) -> Result<ExitStatus> {
        let status = self.finished.await??;
        drop(self.lifetime);
        Ok(status)
    }
}
