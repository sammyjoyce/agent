use std::{
    fs::{self, Metadata},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChildIdentity {
    pub pid: u32,
    pub start_ticks: u64,
    pub cwd: PathBuf,
    pub pid_namespace: u64,
    pub mount_namespace: u64,
    pub network_namespace: u64,
}

pub(super) struct Container {
    launcher: u32,
    bwrap: PathBuf,
    node: PathBuf,
    work: Metadata,
    sessions: Metadata,
}

fn only_child(pid: u32) -> Result<u32> {
    let children = fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))?;
    children
        .trim()
        .parse()
        .context("Expected one writer process")
}

fn check_mount(path: &Path, expected: &Metadata) -> Result<()> {
    let actual = fs::metadata(path)?;
    ensure!(
        (actual.dev(), actual.ino()) == (expected.dev(), expected.ino()),
        "Writer mount changed"
    );
    Ok(())
}

fn private_namespace(base: &Path, name: &str) -> Result<u64> {
    let number = fs::metadata(base.join("ns").join(name))?.ino();
    ensure!(
        number != fs::metadata(Path::new("/proc/self/ns").join(name))?.ino(),
        "Writer shares a host namespace"
    );
    Ok(number)
}

impl Container {
    pub(super) fn new(
        launcher: u32,
        bwrap: PathBuf,
        node: PathBuf,
        work: Metadata,
        sessions: Metadata,
    ) -> Self {
        Self {
            launcher,
            bwrap,
            node,
            work,
            sessions,
        }
    }

    pub(super) fn inspect(&self) -> Result<ChildIdentity> {
        let reaper = only_child(self.launcher)?;
        let pid = only_child(reaper)?;
        for ancestor in [self.launcher, reaper] {
            ensure!(
                fs::read_link(format!("/proc/{ancestor}/exe"))? == self.bwrap,
                "Writer launcher changed"
            );
        }
        let base = PathBuf::from(format!("/proc/{pid}"));
        ensure!(
            fs::read_link(base.join("exe"))? == self.node,
            "Writer executable changed"
        );
        let cwd = fs::read_link(base.join("cwd"))?;
        ensure!(cwd == Path::new("/work"), "Unexpected writer directory");
        check_mount(&base.join("cwd"), &self.work)?;
        check_mount(&base.join("root/sessions"), &self.sessions)?;
        let stat = fs::read_to_string(base.join("stat"))?;
        let start_ticks = stat
            .rsplit_once(") ")
            .and_then(|(_, fields)| fields.split_ascii_whitespace().nth(19))
            .context("Missing writer birth")?
            .parse()?;
        let identity = ChildIdentity {
            pid,
            start_ticks,
            cwd,
            pid_namespace: private_namespace(&base, "pid")?,
            network_namespace: private_namespace(&base, "net")?,
            mount_namespace: private_namespace(&base, "mnt")?,
        };
        ensure!(
            only_child(self.launcher)? == reaper && only_child(reaper)? == pid,
            "Writer ancestry changed"
        );
        Ok(identity)
    }
}
