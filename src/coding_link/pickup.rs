//! Host-only evidence for a closed, authorized private artifact. The host must
//! exclude credentials and quiesce all writers before inspection. A directory
//! lock excludes other allocations, not arbitrary writes through existing fds.

use std::{
    collections::HashSet,
    ffi::{CStr, CString, OsStr},
    fs::{File, Metadata, OpenOptions},
    io::{self, Read},
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd, RawFd},
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
    },
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};

use crate::failover::Sha256Hex;

pub struct PickupLimits {
    pub max_entries: usize,
    pub max_bytes: u64,
    pub max_depth: usize,
    pub max_path_bytes: usize,
}

impl Default for PickupLimits {
    fn default() -> Self {
        Self {
            max_entries: 10_000,
            max_bytes: 256 * 1024 * 1024,
            max_depth: 64,
            max_path_bytes: 4096,
        }
    }
}

type Identity = (u64, u64);

fn identity(meta: &Metadata) -> Identity {
    (meta.dev(), meta.ino())
}

pub struct DirectoryIdentity {
    path: PathBuf,
    pinned: File,
    id: Identity,
}

impl DirectoryIdentity {
    /// Pin at trusted provisioning time, never from a worker-provided path.
    pub fn pin(path: &Path) -> Result<Self> {
        let bytes = path.as_os_str().as_bytes();
        ensure!(
            path.is_absolute()
                && bytes[1..]
                    .split(|b| *b == b'/')
                    .all(|part| !matches!(part, b"" | b"." | b"..")),
            "Expected a canonical private directory"
        );
        let pinned = open_at(
            libc::AT_FDCWD,
            &CString::new(bytes)?,
            libc::O_DIRECTORY | libc::O_RDONLY | libc::O_NOATIME,
            libc::RESOLVE_NO_SYMLINKS,
        )?;
        let meta = pinned.metadata()?;
        // SAFETY: geteuid takes no arguments and cannot fail.
        ensure!(
            meta.uid() == unsafe { libc::geteuid() }
                && matches!(meta.mode() & 0o7777, 0o500 | 0o700),
            "Expected a private artifact root"
        );
        Ok(Self {
            path: path.to_owned(),
            pinned,
            id: identity(&meta),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn device(&self) -> u64 {
        self.id.0
    }
    pub fn inode(&self) -> u64 {
        self.id.1
    }

    fn reopen(&self) -> Result<File> {
        let current = Self::pin(&self.path)?;
        ensure!(current.id == self.id, "Private artifact root was replaced");
        Ok(current.pinned)
    }
}

pub struct SourceReservation<'a> {
    source: &'a DirectoryIdentity,
    lock: File,
}

impl Drop for SourceReservation<'_> {
    fn drop(&mut self) {
        let _ = self.lock.unlock();
    }
}

impl<'a> SourceReservation<'a> {
    pub fn acquire(source: &'a DirectoryIdentity) -> Result<Self> {
        let lock = source.reopen()?;
        lock.try_lock()
            .context("Private artifact source unavailable")?;
        Ok(Self { source, lock })
    }

    pub fn source(&self) -> &DirectoryIdentity {
        self.source
    }
}

pub struct PrivateSnapshot {
    source: Identity,
    digest: Sha256Hex,
}

impl PrivateSnapshot {
    pub fn digest(&self) -> &Sha256Hex {
        &self.digest
    }
}

pub fn snapshot_source(
    reservation: &SourceReservation<'_>,
    limits: &PickupLimits,
) -> Result<PrivateSnapshot> {
    let source = reservation.source();
    Ok(PrivateSnapshot {
        source: source.id,
        digest: inspect(source, limits, false)?,
    })
}

#[derive(PartialEq, Eq)]
pub struct PrivateCommitment {
    source: Identity,
    clean: Sha256Hex,
    digest: Sha256Hex,
    dirty_digest: Sha256Hex,
}

impl PrivateCommitment {
    pub fn compare(trusted_clean: &Sha256Hex, snapshot: &PrivateSnapshot) -> Result<Self> {
        let mut dirty = Sha256::new();
        dirty.update(b"coding.private.dirty.v1\0");
        dirty.update(trusted_clean.as_str().as_bytes());
        dirty.update(snapshot.digest.as_str().as_bytes());
        Ok(Self {
            source: snapshot.source,
            clean: trusted_clean.clone(),
            digest: snapshot.digest.clone(),
            dirty_digest: hex::encode(dirty.finalize()).try_into()?,
        })
    }

    pub fn digest(&self) -> &Sha256Hex {
        &self.digest
    }
    pub fn dirty_digest(&self) -> &Sha256Hex {
        &self.dirty_digest
    }
    pub fn is_dirty(&self) -> bool {
        self.clean != self.digest
    }

    fn verify(&self, snapshot: &PrivateSnapshot) -> Result<VerifiedPickup> {
        let actual = Self::compare(&self.clean, snapshot)?;
        ensure!(&actual == self, "Private pickup commitment mismatch");
        Ok(VerifiedPickup(actual))
    }
}

pub struct VerifiedPickup(PrivateCommitment);

impl VerifiedPickup {
    pub fn digest(&self) -> &Sha256Hex {
        self.0.digest()
    }
    pub fn is_dirty(&self) -> bool {
        self.0.is_dirty()
    }
}

/// The successor must preserve exact modes. Use a read-only mount for a
/// writable source, or an already nonwritable tree on both sides.
pub fn verify_pickup(
    source: &DirectoryIdentity,
    successor: &DirectoryIdentity,
    expected: &PrivateCommitment,
    limits: &PickupLimits,
) -> Result<VerifiedPickup> {
    ensure!(
        source.id == expected.source
            && source.id != successor.id
            && !source.path().starts_with(successor.path())
            && !successor.path().starts_with(source.path()),
        "Wrong or overlapping private artifacts"
    );
    source.reopen()?;
    let snapshot = PrivateSnapshot {
        source: source.id,
        digest: inspect(successor, limits, true)?,
    };
    let verified = expected.verify(&snapshot)?;
    source.reopen()?;
    Ok(verified)
}

fn inspect(root: &DirectoryIdentity, limits: &PickupLimits, pickup: bool) -> Result<Sha256Hex> {
    let cap = PickupLimits::default();
    ensure!(
        limits.max_entries <= cap.max_entries
            && limits.max_bytes <= cap.max_bytes
            && limits.max_depth <= cap.max_depth
            && limits.max_path_bytes <= cap.max_path_bytes,
        "Unbounded private artifact limits"
    );
    let first = Pass::run(root, limits, pickup)?;
    let second = Pass::run(root, limits, pickup)?;
    ensure!(first == second, "Private artifact changed between reads");
    Ok(first.0)
}

struct Pass<'a> {
    limits: &'a PickupLimits,
    entries: usize,
    remaining: u64,
    seen: HashSet<Identity>,
    require_nonwritable: bool,
    portable_digest: Sha256,
    local_stamps: Sha256,
}

impl<'a> Pass<'a> {
    fn run(
        root: &DirectoryIdentity,
        limits: &'a PickupLimits,
        pickup: bool,
    ) -> Result<(Sha256Hex, [u8; 32])> {
        let file = root.reopen()?;
        let mut pass = Self {
            limits,
            entries: 0,
            remaining: limits.max_bytes,
            seen: HashSet::new(),
            require_nonwritable: pickup && !read_only_mount(&file)?,
            portable_digest: Sha256::new(),
            local_stamps: Sha256::new(),
        };
        pass.portable_digest.update(b"coding.private.tree.v1\0");
        pass.visit(&file, Path::new(""), 0)?;
        let current = root.reopen()?;
        if pickup && !pass.require_nonwritable {
            ensure!(read_only_mount(&current)?, "Private pickup mount changed");
        }
        Ok((
            hex::encode(pass.portable_digest.finalize()).try_into()?,
            pass.local_stamps.finalize().into(),
        ))
    }

    fn visit(&mut self, file: &File, path: &Path, depth: usize) -> Result<()> {
        let before = file.metadata()?;
        ensure!(
            self.seen.insert(identity(&before)),
            "Aliased private artifact entry"
        );
        ensure!(
            !self.require_nonwritable || before.mode() & 0o222 == 0,
            "Writable private pickup"
        );
        let name = path.as_os_str().as_bytes();
        self.portable_digest
            .update((name.len() as u64).to_be_bytes());
        self.portable_digest.update(name);
        self.portable_digest.update(before.mode().to_be_bytes());
        if before.is_dir() {
            let names = self.names(file)?;
            for name in names {
                let child_path = path.join(OsStr::from_bytes(name.to_bytes()));
                ensure!(
                    depth < self.limits.max_depth
                        && child_path.as_os_str().len() <= self.limits.max_path_bytes,
                    "Private artifact path limit exceeded"
                );
                let child = open_child(file, &name)?;
                self.visit(&child, &child_path, depth + 1)?;
            }
        } else {
            ensure!(
                before.is_file() && before.nlink() == 1,
                "Unsupported private artifact file"
            );
            self.remaining = self
                .remaining
                .checked_sub(before.len())
                .context("Private artifact byte limit exceeded")?;
            self.portable_digest.update(before.len().to_be_bytes());
            hash_file(file, before.len(), &mut self.portable_digest)?;
        }
        let initial = stamp(&before);
        ensure!(
            initial == stamp(&file.metadata()?),
            "Private artifact changed during read"
        );
        for part in initial {
            self.local_stamps.update(part.to_be_bytes());
        }
        Ok(())
    }

    fn names(&mut self, file: &File) -> Result<Vec<CString>> {
        let mut names = Vec::new();
        let copy = file.try_clone()?;
        // SAFETY: fdopendir takes ownership of the descriptor only on success.
        let dir = unsafe { libc::fdopendir(copy.as_raw_fd()) };
        if dir.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        let _ = copy.into_raw_fd();
        let stream = DirectoryStream(dir);
        loop {
            // SAFETY: stream uniquely owns the directory; errno is thread-local.
            let entry = unsafe {
                *libc::__errno_location() = 0;
                libc::readdir(stream.0)
            };
            if entry.is_null() {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(0) {
                    return Err(error.into());
                }
                break;
            }
            // SAFETY: d_name is NUL-terminated and valid until the next readdir.
            let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
            if matches!(name.to_bytes(), b"." | b"..") {
                continue;
            }
            ensure!(
                self.entries < self.limits.max_entries,
                "Private artifact entry limit exceeded"
            );
            self.entries += 1;
            ensure!(
                not_known_secret_filename(name.to_bytes()),
                "Excluded private artifact entry"
            );
            names.push(name.to_owned());
        }
        names.sort_unstable();
        Ok(names)
    }
}

struct DirectoryStream(*mut libc::DIR);

impl Drop for DirectoryStream {
    fn drop(&mut self) {
        // SAFETY: this is the sole owner of a successful fdopendir result.
        unsafe { libc::closedir(self.0) };
    }
}

fn stamp(meta: &Metadata) -> [u64; 9] {
    [
        meta.dev(),
        meta.ino(),
        meta.mode().into(),
        meta.nlink(),
        meta.len(),
        meta.mtime() as u64,
        meta.mtime_nsec() as u64,
        meta.ctime() as u64,
        meta.ctime_nsec() as u64,
    ]
}

fn hash_file(mut file: &File, mut remaining: u64, tree: &mut Sha256) -> Result<()> {
    let mut buffer = [0; 16 * 1024];
    while remaining > 0 {
        let count = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..count])?;
        tree.update(&buffer[..count]);
        remaining -= count as u64;
    }
    ensure!(
        file.read(&mut buffer[..1])? == 0,
        "Private artifact size changed"
    );
    Ok(())
}

fn not_known_secret_filename(bytes: &[u8]) -> bool {
    let name = bytes.to_ascii_lowercase();
    !matches!(
        name.as_slice(),
        b".git"
            | b".git-credentials"
            | b".credentials"
            | b".docker"
            | b".kube"
            | b".netrc"
            | b".npmrc"
            | b".ssh"
            | b".aws"
            | b".gnupg"
            | b"auth.json"
            | b"credentials"
            | b"credentials.json"
            | b"id_rsa"
            | b"id_dsa"
            | b"id_ecdsa"
            | b"id_ed25519"
            | b".env"
    ) && !name.starts_with(b".env.")
        && !name.ends_with(b".pem")
        && !name.ends_with(b".key")
        && !name.ends_with(b".p12")
        && !name.ends_with(b".pfx")
}

fn read_only_mount(file: &File) -> Result<bool> {
    let mut stat = std::mem::MaybeUninit::uninit();
    // SAFETY: fstatvfs initializes stat on success, and the fd is borrowed.
    if unsafe { libc::fstatvfs(file.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: fstatvfs succeeded.
    Ok(unsafe { stat.assume_init() }.f_flag & libc::ST_RDONLY != 0)
}

fn open_child(parent: &File, name: &CStr) -> Result<File> {
    // Inspect the pinned inode before opening it for data. Even a swap to a
    // device or FIFO cannot cause a device open or block the reader.
    let pinned = open_at(
        parent.as_raw_fd(),
        name,
        libc::O_PATH,
        libc::RESOLVE_BENEATH | libc::RESOLVE_NO_SYMLINKS | libc::RESOLVE_NO_XDEV,
    )?;
    let meta = pinned.metadata()?;
    ensure!(
        meta.is_dir() || (meta.is_file() && meta.nlink() == 1),
        "Unsupported private artifact entry"
    );
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOATIME | libc::O_NONBLOCK)
        .open(format!("/proc/self/fd/{}", pinned.as_raw_fd()))?;
    ensure!(
        stamp(&file.metadata()?) == stamp(&meta),
        "Private artifact changed during open"
    );
    Ok(file)
}

fn open_at(parent: RawFd, path: &CStr, flags: i32, resolve: u64) -> Result<File> {
    // SAFETY: Linux open_how is an extensible integer struct with zero defaults.
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = (flags | libc::O_CLOEXEC) as u64;
    how.resolve = resolve;
    // SAFETY: path and how live for the call; success returns a fresh descriptor.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            parent,
            path.as_ptr(),
            &how,
            size_of_val(&how),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: the successful openat2 fd has no other owner.
    Ok(unsafe { File::from_raw_fd(fd as RawFd) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{coding_link::sandbox::Allocation, serialized_spawn::SerializedSpawn};
    use std::{
        fs,
        os::unix::{
            fs::{PermissionsExt, symlink},
            net::UnixListener,
        },
        process::{Command, Stdio},
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        thread,
        time::{Duration, Instant},
    };
    use tempfile::{TempDir, tempdir};

    fn mode(path: &Path, bits: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
    }

    fn directory() -> TempDir {
        let dir = tempdir().unwrap();
        mode(dir.path(), 0o700);
        dir
    }

    fn pin(dir: &TempDir) -> DirectoryIdentity {
        DirectoryIdentity::pin(dir.path()).unwrap()
    }

    fn snapshot(root: &DirectoryIdentity) -> PrivateSnapshot {
        let reservation = SourceReservation::acquire(root).unwrap();
        snapshot_source(&reservation, &PickupLimits::default()).unwrap()
    }

    fn sealed_file(dir: &TempDir, name: &str, bytes: &[u8]) {
        let path = dir.path().join(name);
        fs::write(&path, bytes).unwrap();
        mode(&path, 0o400);
    }

    #[test]
    fn distinct_private_copy_matches_all_edits_and_requires_both_commitments() {
        let source = directory();
        let copy = directory();
        sealed_file(&source, "tracked", b"original");
        let from = pin(&source);
        let clean = snapshot(&from);
        assert!(
            !PrivateCommitment::compare(clean.digest(), &clean)
                .unwrap()
                .is_dirty()
        );
        fs::remove_file(source.path().join("tracked")).unwrap();
        sealed_file(&source, "tracked", b"edited\0bytes");
        sealed_file(&source, ".untracked", b"uncommitted");
        sealed_file(&copy, ".untracked", b"uncommitted");
        sealed_file(&copy, "tracked", b"edited\0bytes");
        for dir in [&source, &copy] {
            fs::create_dir(dir.path().join("empty")).unwrap();
            mode(&dir.path().join("empty"), 0o500);
            mode(dir.path(), 0o500);
        }
        let to = pin(&copy);
        let before = fs::metadata(source.path().join("tracked")).unwrap();
        let changed = snapshot(&from);
        let mut expected = PrivateCommitment::compare(clean.digest(), &changed).unwrap();
        assert!(expected.is_dirty());
        let limits = PickupLimits::default();
        let verified = verify_pickup(&from, &to, &expected, &limits).unwrap();
        assert!(verified.is_dirty());
        assert_eq!(verified.digest(), changed.digest());
        let after = fs::metadata(source.path().join("tracked")).unwrap();
        assert_eq!(stamp(&before), stamp(&after));
        assert_eq!(
            (before.atime(), before.atime_nsec()),
            (after.atime(), after.atime_nsec())
        );
        let other = PrivateCommitment::compare(changed.digest(), &changed).unwrap();
        assert_ne!(expected.dirty_digest(), other.dirty_digest());
        expected.dirty_digest = other.dirty_digest;
        assert!(verify_pickup(&from, &to, &expected, &limits).is_err());
        mode(source.path(), 0o700);
        mode(copy.path(), 0o700);
    }

    #[test]
    fn pickup_rejects_changed_added_deleted_renamed_and_chmod_even_when_nonwritable() {
        let source = directory();
        sealed_file(&source, "tracked", b"expected");
        mode(source.path(), 0o500);
        let from = pin(&source);
        let clean = snapshot(&from);
        let expected = PrivateCommitment::compare(clean.digest(), &clean).unwrap();
        for change in [
            "changed",
            "added",
            "deleted",
            "renamed",
            "mode",
            "empty directory",
        ] {
            let copy = directory();
            if change != "deleted" {
                let name = if change == "renamed" {
                    "Tracked"
                } else {
                    "tracked"
                };
                sealed_file(
                    &copy,
                    name,
                    if change == "changed" {
                        b"modified"
                    } else {
                        b"expected"
                    },
                );
            }
            if change == "added" {
                sealed_file(&copy, "untracked", b"");
            }
            if change == "mode" {
                mode(&copy.path().join("tracked"), 0o500);
            }
            if change == "empty directory" {
                fs::create_dir(copy.path().join("empty")).unwrap();
                mode(&copy.path().join("empty"), 0o500);
            }
            mode(copy.path(), 0o500);
            let result = verify_pickup(&from, &pin(&copy), &expected, &PickupLimits::default());
            assert_eq!(
                result.err().unwrap().to_string(),
                "Private pickup commitment mismatch",
                "{change}"
            );
            mode(copy.path(), 0o700);
        }
        mode(source.path(), 0o700);
    }

    #[test]
    fn same_digest_never_authorizes_writable_or_aliased_pickup() {
        let source = directory();
        let copy = directory();
        let from = pin(&source);
        let to = pin(&copy);
        let limits = PickupLimits::default();
        for dir in [&source, &copy] {
            fs::write(dir.path().join("file"), b"same").unwrap();
            mode(&dir.path().join("file"), 0o600);
        }
        for root_mode in [0o700, 0o500] {
            mode(source.path(), root_mode);
            mode(copy.path(), root_mode);
            let clean = snapshot(&from);
            assert_eq!(snapshot(&to).digest(), clean.digest());
            let expected = PrivateCommitment::compare(clean.digest(), &clean).unwrap();
            assert!(verify_pickup(&from, &pin(&source), &expected, &limits).is_err());
            let error = verify_pickup(&from, &to, &expected, &limits).err().unwrap();
            assert_eq!(error.to_string(), "Writable private pickup");
        }
        mode(source.path(), 0o700);
        mode(copy.path(), 0o700);
    }

    #[test]
    fn reservation_contends_with_actual_writer_and_fails_after_root_replacement() {
        let root = directory();
        let sessions = directory();
        let path = root.path().join("work");
        fs::create_dir(&path).unwrap();
        mode(&path, 0o700);
        let source = DirectoryIdentity::pin(&path).unwrap();
        let writer = Allocation::acquire(&path, sessions.path(), &[]).unwrap();
        assert!(SourceReservation::acquire(&source).is_err());
        drop(writer);
        let guard = SourceReservation::acquire(&source).unwrap();
        assert!(Allocation::acquire(&path, sessions.path(), &[]).is_err());
        assert!(SourceReservation::acquire(&source).is_err());
        snapshot_source(&guard, &PickupLimits::default()).unwrap();
        fs::rename(&path, root.path().join("moved")).unwrap();
        fs::create_dir(&path).unwrap();
        mode(&path, 0o700);
        assert!(snapshot_source(&guard, &PickupLimits::default()).is_err());
        drop(guard);
        assert!(SourceReservation::acquire(&source).is_err());
    }

    #[test]
    fn successor_replacement_and_root_aliases_fail_closed() {
        const EMPTY_0500_ROOT_DIGEST: &str =
            "f81d66e2105fb938bd10d3115fec4c9b815969eb64b651e7aa767f90ba605b72";

        let source = directory();
        let parent = directory();
        let dest = parent.path().join("copy");
        fs::create_dir(&dest).unwrap();
        mode(&dest, 0o755);
        assert!(DirectoryIdentity::pin(&dest).is_err());
        mode(&dest, 0o500);
        mode(source.path(), 0o500);
        let from = pin(&source);
        let clean = snapshot(&from);
        assert_eq!(clean.digest().as_str(), EMPTY_0500_ROOT_DIGEST);
        let expected = PrivateCommitment::compare(clean.digest(), &clean).unwrap();
        let to = DirectoryIdentity::pin(&dest).unwrap();
        let limits = PickupLimits::default();
        verify_pickup(&from, &to, &expected, &limits).unwrap();
        fs::rename(&dest, parent.path().join("moved")).unwrap();
        fs::create_dir(&dest).unwrap();
        mode(&dest, 0o500);
        assert!(verify_pickup(&from, &to, &expected, &limits).is_err());
        symlink(parent.path(), parent.path().join("alias")).unwrap();
        for name in ["alias/copy", "./copy", "moved/../copy", "copy/."] {
            assert!(DirectoryIdentity::pin(&parent.path().join(name)).is_err());
        }
    }

    #[test]
    fn unsupported_entries_abort_the_whole_tree_without_disclosing_contents() {
        let root = directory();
        let outside = directory();
        let other = outside.path().join("unrelated");
        fs::write(&other, b"not part of the artifact").unwrap();
        let guard_root = pin(&root);
        let guard = SourceReservation::acquire(&guard_root).unwrap();
        let check = || {
            let error = snapshot_source(&guard, &PickupLimits::default())
                .err()
                .unwrap();
            assert!(!format!("{error:?}").contains("not part of the artifact"));
        };
        let path = root.path().join("entry");
        symlink(&other, &path).unwrap();
        check();
        fs::remove_file(&path).unwrap();
        fs::hard_link(&other, &path).unwrap();
        check();
        fs::remove_file(&path).unwrap();
        let _socket = UnixListener::bind(&path).unwrap();
        check();
        fs::remove_file(&path).unwrap();
        let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: fifo is a valid temporary pathname for the duration of mkfifo.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        check();
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        for excluded in [
            ".git",
            ".GIT",
            ".git-credentials",
            ".env",
            ".env.local",
            "secret.pem",
            "auth.json",
            ".ssh",
        ] {
            let entry = path.join(excluded);
            fs::write(&entry, b"not part of the artifact").unwrap();
            check();
            fs::remove_file(entry).unwrap();
        }
    }

    #[test]
    fn budgets_apply_to_entire_tree_and_oversized_sparse_files() {
        let root = directory();
        let child = root.path().join("d");
        fs::create_dir(&child).unwrap();
        fs::write(root.path().join("a"), b"ab").unwrap();
        fs::write(child.join("b"), b"cd").unwrap();
        let source = pin(&root);
        let guard = SourceReservation::acquire(&source).unwrap();
        let exact = PickupLimits {
            max_entries: 3,
            max_bytes: 4,
            max_depth: 2,
            max_path_bytes: 3,
        };
        snapshot_source(&guard, &exact).unwrap();
        for limits in [
            PickupLimits {
                max_entries: 2,
                ..exact
            },
            PickupLimits {
                max_bytes: 3,
                ..exact
            },
            PickupLimits {
                max_depth: 1,
                ..exact
            },
            PickupLimits {
                max_path_bytes: 2,
                ..exact
            },
            PickupLimits {
                max_depth: usize::MAX,
                ..exact
            },
        ] {
            assert!(snapshot_source(&guard, &limits).is_err());
        }
        let limits = PickupLimits::default();
        File::create(root.path().join("sparse"))
            .unwrap()
            .set_len(limits.max_bytes + 1)
            .unwrap();
        assert!(snapshot_source(&guard, &limits).is_err());
    }

    #[test]
    fn raw_names_and_replacement_evidence_are_not_lossy() {
        let root = directory();
        let source = pin(&root);
        let guard = SourceReservation::acquire(&source).unwrap();
        let limits = PickupLimits::default();
        let file = root.path().join(OsStr::from_bytes(b"a\xff"));
        let replacement = root.path().join(OsStr::from_bytes(b"a\xfe"));
        fs::write(&file, b"same").unwrap();
        let before = Pass::run(guard.source(), &limits, false).unwrap();
        fs::rename(&file, &replacement).unwrap();
        assert_ne!(
            before.0,
            *snapshot_source(&guard, &limits).unwrap().digest()
        );
        fs::write(&file, b"same").unwrap();
        fs::remove_file(&replacement).unwrap();
        let after = Pass::run(guard.source(), &limits, false).unwrap();
        assert_eq!(before.0, after.0);
        assert_ne!(before.1, after.1);
    }

    #[test]
    fn dropped_reservation_releases_lock_across_concurrent_child_spawns() {
        let root = directory();
        let source = pin(&root);
        let held = SourceReservation::acquire(&source).unwrap();
        assert!(SourceReservation::acquire(&source).is_err());
        drop(held);

        let exe = std::env::current_exe().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let spawner_stop = Arc::clone(&stop);
        let spawner_count = Arc::clone(&spawns);
        let spawner = thread::spawn(move || {
            while !spawner_stop.load(Ordering::Relaxed) {
                let status = Command::new(&exe)
                    .args(["--exact", "__pickup_lock_race_noop__", "--quiet"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status_serialized()
                    .unwrap();
                assert!(status.success());
                spawner_count.fetch_add(1, Ordering::Relaxed);
            }
        });

        let wait_start = Instant::now();
        while spawns.load(Ordering::Relaxed) == 0 && wait_start.elapsed() < Duration::from_secs(5) {
            thread::yield_now();
        }
        assert!(spawns.load(Ordering::Relaxed) > 0, "spawner did not start");

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut attempts = 0usize;
        let mut failures = 0usize;
        let mut first_error = None;
        while (attempts < 2_000 || spawns.load(Ordering::Relaxed) < 64) && Instant::now() < deadline
        {
            let guard = match SourceReservation::acquire(&source) {
                Ok(guard) => guard,
                Err(error) => {
                    failures += 1;
                    if first_error.is_none() {
                        first_error = Some(format!("{error:#}"));
                    }
                    attempts += 1;
                    thread::yield_now();
                    continue;
                }
            };
            drop(guard);
            attempts += 1;
        }

        stop.store(true, Ordering::Relaxed);
        spawner.join().unwrap();
        let total_spawns = spawns.load(Ordering::Relaxed);
        assert_eq!(
            failures, 0,
            "{failures}/{attempts} acquisitions failed across {total_spawns} child spawns; first error: {first_error:?}"
        );
    }
}
