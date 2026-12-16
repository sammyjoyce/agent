use super::*;
use std::os::unix::fs::{DirBuilderExt, symlink};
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
    let acquire = || {
        Allocation::acquire(
            &workspace,
            &sessions,
            vec![File::open(&other).unwrap(), File::open(&port).unwrap()],
        )
    };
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
        assert!(Allocation::acquire(&invalid, &sessions, vec![]).is_err());
    }
    std::fs::write(sessions.join("old.jsonl"), b"retained").unwrap();
    assert!(Allocation::acquire(&workspace, &sessions, vec![]).is_err());
    assert_eq!(
        std::fs::read(sessions.join("old.jsonl")).unwrap(),
        b"retained"
    );
}
