use std::{
    ffi::OsString,
    fs::{self, File, Metadata},
    io::{self, Read},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{
            ffi::OsStrExt,
            fs::{FileTypeExt, MetadataExt},
        },
    },
    path::{Path, PathBuf},
    process,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{io::unix::AsyncFd, net::UnixStream, time::timeout};
use uuid::Uuid;

pub(super) fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn canonical(path: &Path) -> Result<Metadata> {
    ensure!(
        path.is_absolute()
            && path.to_str().is_some()
            && path.canonicalize()?.as_os_str() == path.as_os_str(),
        "noncanonical placement path"
    );
    Ok(path.symlink_metadata()?)
}

pub(super) fn private_dir(path: &Path) -> Result<()> {
    let meta = canonical(path)?;
    ensure!(
        meta.is_dir() && meta.uid() == uid() && meta.mode() & 0o777 == 0o700,
        "placement directory is not private"
    );
    Ok(())
}

pub(super) fn private_socket(path: &Path) -> Result<Metadata> {
    private_dir(path.parent().context("missing socket directory")?)?;
    let meta = canonical(path)?;
    ensure!(
        meta.file_type().is_socket() && meta.uid() == uid() && meta.mode() & 0o077 == 0,
        "placement socket is not private"
    );
    Ok(meta)
}

pub(super) fn same_file(a: &Metadata, b: &Metadata) -> bool {
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

pub(super) struct Executable {
    path: PathBuf,
    file: Metadata,
}

impl Executable {
    pub(super) fn rex(path: PathBuf) -> Result<Self> {
        let file = canonical(&path)?;
        ensure!(
            file.is_file() && file.mode() & 0o222 == 0 && file.mode() & 0o111 != 0,
            "invalid Rex executable"
        );
        Ok(Self { path, file })
    }

    pub(super) fn current() -> Result<Self> {
        let path = std::env::current_exe()?;
        let file = canonical(&path)?;
        ensure!(
            file.mode() & 0o022 == 0 && same_file(&file, &fs::metadata("/proc/self/exe")?),
            "link binary replaced"
        );
        Ok(Self { path, file })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) async fn verify_digest(&self, expected: [u8; 32]) -> Result<()> {
        let mut file = File::open(&self.path)?;
        ensure!(
            same_file(&self.file, &file.metadata()?),
            "placement executable changed"
        );
        tokio::task::spawn_blocking(move || {
            let mut hash = Sha256::new();
            let mut buf = vec![0; 128 * 1024];
            loop {
                let size = file.read(&mut buf)?;
                if size == 0 {
                    break;
                }
                hash.update(&buf[..size]);
            }
            ensure!(
                <[u8; 32]>::from(hash.finalize()) == expected,
                "placement executable digest mismatch"
            );
            Ok(())
        })
        .await?
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProcessBirth {
    pub pid: u32,
    pub start_ticks: u64,
    pub boot_id: Uuid,
}

struct Stat {
    birth: ProcessBirth,
    parent: u32,
    group: i32,
    session: i32,
    tty: i32,
    foreground: i32,
}

impl Stat {
    fn read(pid: u32) -> Result<Self> {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
        // comm can itself contain spaces and ')'. The remaining fields start at state (#3).
        let (_, tail) = stat.rsplit_once(") ").context("invalid process stat")?;
        let fields: Vec<_> = tail.split_ascii_whitespace().collect();
        ensure!(
            fields.len() >= 20 && matches!(fields[0], "R" | "S" | "D"),
            "inactive placement process"
        );
        Ok(Self {
            birth: ProcessBirth {
                pid,
                start_ticks: fields[19].parse()?,
                boot_id: fs::read_to_string("/proc/sys/kernel/random/boot_id")?
                    .trim()
                    .parse()?,
            },
            parent: fields[1].parse()?,
            group: fields[2].parse()?,
            session: fields[3].parse()?,
            tty: fields[4].parse()?,
            foreground: fields[5].parse()?,
        })
    }

    fn require_foreground(&self) -> Result<()> {
        ensure!(
            self.tty != 0
                && self.group == self.foreground
                && self.session == self.group
                && u32::try_from(self.group)? == self.birth.pid,
            "link is not the foreground leader"
        );
        Ok(())
    }
}

pub(super) fn foreground_birth() -> Result<ProcessBirth> {
    let stat = Stat::read(process::id())?;
    stat.require_foreground()?;
    Ok(stat.birth)
}

fn events(fd: &impl AsRawFd, mask: i16) -> io::Result<i16> {
    let mut poll = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: mask,
        revents: 0,
    };
    // SAFETY: poll points at one initialized entry and the descriptor is borrowed.
    if unsafe { libc::poll(&mut poll, 1, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if poll.revents & libc::POLLNVAL != 0 {
        return Err(io::Error::from_raw_os_error(libc::EBADF));
    }
    Ok(poll.revents)
}

pub(super) fn connected(stream: &UnixStream) -> Result<()> {
    ensure!(events(stream, libc::POLLRDHUP)? == 0, "link disconnected");
    Ok(())
}

pub(super) struct Peer {
    birth: ProcessBirth,
    pidfd: AsyncFd<OwnedFd>,
    executable: Executable,
}

impl Peer {
    pub(super) fn pin(stream: &UnixStream, executable: Executable) -> Result<Self> {
        let cred = stream.peer_cred()?;
        ensure!(
            cred.uid() == uid() && cred.gid() == unsafe { libc::getegid() },
            "unexpected placement peer credentials"
        );
        let pid = u32::try_from(cred.pid().context("missing peer pid")?)?;
        ensure!(
            pid > 1 && pid != process::id(),
            "invalid placement peer pid"
        );
        // SO_PEERPIDFD pins the connecting process, not a later reuse of its PID.
        let mut fd: libc::c_int = -1;
        let mut len = size_of_val(&fd) as libc::socklen_t;
        // SAFETY: the output buffer and its byte count match the kernel option.
        if unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERPIDFD,
                (&raw mut fd).cast(),
                &mut len,
            )
        } != 0
        {
            return Err(io::Error::last_os_error().into());
        }
        ensure!(fd >= 0, "kernel returned no peer pidfd");
        // SAFETY: getsockopt transferred a fresh pidfd. OwnedFd keeps the same
        // descriptor open for the entire registration.
        let pidfd = unsafe { AsyncFd::register(OwnedFd::from_raw_fd(fd))? };
        let peer = Self {
            birth: Stat::read(pid)?.birth,
            pidfd,
            executable,
        };
        peer.check()?;
        Ok(peer)
    }

    pub(super) fn executable(&self) -> &Path {
        self.executable.path()
    }

    pub(super) fn birth(&self) -> ProcessBirth {
        self.birth
    }

    pub(super) fn exited(&self) -> Result<bool> {
        Ok(events(&self.pidfd, libc::POLLIN)? & libc::POLLIN != 0)
    }

    pub(super) async fn wait_for_exit(&self, limit: Duration) -> Result<()> {
        let _ready = timeout(limit, self.pidfd.readable()).await??;
        ensure!(self.exited()?, "peer death unconfirmed");
        Ok(())
    }

    pub(super) fn check(&self) -> Result<()> {
        let exe = PathBuf::from(format!("/proc/{}/exe", self.birth.pid));
        ensure!(
            !self.exited()?
                && exe.read_link()? == self.executable.path
                && same_file(&self.executable.file, &exe.metadata()?)
                && same_file(&self.executable.file, &self.executable.path.metadata()?),
            "placement peer changed"
        );
        Ok(())
    }

    pub(super) fn check_link(
        &self,
        daemon: ProcessBirth,
        argv: &[OsString],
        cwd: &Path,
    ) -> Result<()> {
        let pid = self.birth.pid;
        let stat = Stat::read(pid)?;
        stat.require_foreground()?;
        ensure!(
            stat.birth == self.birth
                && stat.parent == daemon.pid
                && stat.birth.start_ticks >= daemon.start_ticks,
            "wrong link birth or parent"
        );
        ensure!(
            fs::read_link(format!("/proc/{pid}/cwd"))? == cwd,
            "wrong link cwd"
        );
        let cmdline = fs::read(format!("/proc/{pid}/cmdline"))?;
        let expected = argv.iter().map(|a| a.as_bytes()).chain([&[][..]]);
        ensure!(cmdline.split(|b| *b == 0).eq(expected), "wrong link argv");
        self.check()
    }
}
