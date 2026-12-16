use super::*;
use std::{
    net::{TcpListener, TcpStream},
    os::unix::fs::{DirBuilderExt, symlink},
};
use tempfile::tempdir;

fn directory(parent: &Path, name: &str) -> PathBuf {
    let path = parent.join(name);
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .unwrap();
    path
}

#[test]
fn contended_set_releases_partial_locks_without_disturbing_the_other_holder() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let other = directory(root.path(), "other");
    let port = directory(root.path(), "port");
    let held = File::open(&port).unwrap();
    fs2::FileExt::lock_exclusive(&held).unwrap();
    let resources = [
        HostResource::tool_lock(other.clone()).unwrap(),
        HostResource::tool_lock(port.clone()).unwrap(),
    ];
    let acquire = || Allocation::acquire(&workspace, &sessions, &resources);
    assert!(acquire().is_err());
    for path in [&workspace, &sessions, &other] {
        File::open(path).unwrap().try_lock().unwrap();
    }
    assert!(File::open(&port).unwrap().try_lock().is_err());
    drop(held);
    let active = acquire().unwrap();
    assert!(acquire().is_err());
    drop(active);
    acquire().unwrap();
}

#[test]
fn never_mount_an_exclusive_host_lock_in_the_writers_private_tree() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let nested = directory(&workspace, "tool-lock");
    let inside = HostResource::tool_lock(nested).unwrap();
    assert!(Allocation::acquire(&workspace, &sessions, &[inside]).is_err());
}

#[test]
fn replacing_a_host_lock_cannot_redirect_an_existing_grant() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let path = directory(root.path(), "tool");
    let approved = HostResource::tool_lock(path.clone()).unwrap();
    std::fs::rename(&path, root.path().join("outside")).unwrap();
    let replacement = directory(root.path(), "tool");
    assert!(Allocation::acquire(&workspace, &sessions, &[approved]).is_err());
    let approved = HostResource::tool_lock(replacement).unwrap();
    Allocation::acquire(&workspace, &sessions, &[approved]).unwrap();
}

#[test]
fn ports_and_tool_locks_are_reserved_together_without_a_listener() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let tool = directory(root.path(), "tool");
    let outside = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = outside.local_addr().unwrap();
    let resources = [
        HostResource::tool_lock(tool.clone()).unwrap(),
        HostResource::LoopbackTcp {
            port: NonZeroU16::new(address.port()).unwrap(),
        },
    ];
    let acquire = || Allocation::acquire(&workspace, &sessions, &resources);
    assert!(acquire().is_err());
    File::open(&tool).unwrap().try_lock().unwrap();
    assert!(TcpListener::bind(address).is_err());
    drop(outside);
    let active = acquire().unwrap();
    assert!(File::open(&tool).unwrap().try_lock().is_err());
    assert!(TcpListener::bind(address).is_err());
    assert!(TcpStream::connect(address).is_err());
    drop(active);
    TcpListener::bind(address).unwrap();
    File::open(tool).unwrap().try_lock().unwrap();
}

#[test]
fn an_ipv6_holder_excludes_the_whole_set() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let tool = directory(root.path(), "tool");
    let free_on_ipv4 = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = NonZeroU16::new(free_on_ipv4.local_addr().unwrap().port()).unwrap();
    let outside = match TcpListener::bind((Ipv6Addr::LOCALHOST, port.get())) {
        Ok(listener) => listener,
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::EAFNOSUPPORT | libc::EADDRNOTAVAIL)
            ) =>
        {
            return;
        }
        Err(error) => panic!("cannot bind IPv6 loopback: {error}"),
    };
    drop(free_on_ipv4);
    let address = outside.local_addr().unwrap();
    let resources = [
        HostResource::tool_lock(tool.clone()).unwrap(),
        HostResource::LoopbackTcp { port },
    ];
    let acquire = || Allocation::acquire(&workspace, &sessions, &resources);
    assert!(acquire().is_err());
    TcpListener::bind((Ipv4Addr::LOCALHOST, port.get())).unwrap();
    File::open(&tool).unwrap().try_lock().unwrap();
    drop(outside);
    let active = acquire().unwrap();
    assert!(TcpListener::bind(address).is_err());
    assert!(TcpStream::connect(address).is_err());
    assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port.get())).is_err());
    drop(active);
    TcpListener::bind(address).unwrap();
}

#[test]
fn no_start_through_an_alias_or_into_a_preexisting_session() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let alias = root.path().join("alias");
    symlink(root.path(), &alias).unwrap();
    for invalid in [
        alias.join("checkout"),
        workspace.join("../checkout"),
        sessions.clone(),
    ] {
        assert!(Allocation::acquire(&invalid, &sessions, &[]).is_err());
    }
    std::fs::write(sessions.join("old.jsonl"), b"retained").unwrap();
    assert!(Allocation::acquire(&workspace, &sessions, &[]).is_err());
    assert_eq!(
        std::fs::read(sessions.join("old.jsonl")).unwrap(),
        b"retained"
    );
}

#[test]
fn dropped_allocation_releases_its_locks_while_a_child_still_holds_the_descriptors() {
    let root = tempdir().unwrap();
    let workspace = directory(root.path(), "checkout");
    let sessions = directory(root.path(), "sessions");
    let tool = directory(root.path(), "tool");
    let resources = [HostResource::tool_lock(tool).unwrap()];
    let allocation = Allocation::acquire(&workspace, &sessions, &resources).unwrap();
    let inherited: Vec<File> = [&allocation.workspace, &allocation.sessions]
        .into_iter()
        .chain(&allocation.locks)
        .map(|held| held.0.try_clone().unwrap())
        .collect();
    drop(allocation);
    Allocation::acquire(&workspace, &sessions, &resources).unwrap();
    drop(inherited);
}
