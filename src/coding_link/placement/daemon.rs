use std::{
    ffi::OsString,
    fs::Metadata,
    path::{Path, PathBuf},
    process::Stdio,
};

use anyhow::{Context, Result, anyhow, ensure};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::{io::AsyncReadExt, net::UnixStream, process::Command};
use uuid::Uuid;

use super::linux::{self, Executable, Peer, ProcessBirth};
use crate::{
    rex::{BlockId, HostId, SessionId, WindowId, WorkerBinding, validate_coding_server},
    serialized_spawn::SerializedTokioSpawn,
};

const MAX_REPLY: u64 = 256 * 1024;

pub(super) struct Daemon {
    socket: PathBuf,
    socket_file: Metadata,
    endpoint: String,
    host: HostId,
    instance: Uuid,
    peer: Peer,
}

impl Daemon {
    pub(super) async fn connect(
        rex: Executable,
        socket: &Path,
        host: &HostId,
        instance: Uuid,
    ) -> Result<Self> {
        let endpoint = format!(
            "unix://{}",
            socket.to_str().context("invalid Rex endpoint")?
        );
        validate_coding_server(&endpoint)?;
        ensure!(!instance.is_nil(), "missing Rex instance");
        let socket_file = linux::private_socket(socket)?;
        let peer = Peer::pin(&UnixStream::connect(socket).await?, rex)?;
        let daemon = Self {
            socket_file,
            socket: socket.into(),
            endpoint,
            host: host.clone(),
            instance,
            peer,
        };
        daemon.verify_identity().await?;
        Ok(daemon)
    }

    pub(super) fn birth(&self) -> ProcessBirth {
        self.peer.birth()
    }

    fn check_endpoint(&self) -> Result<()> {
        ensure!(
            linux::same_file(&self.socket_file, &linux::private_socket(&self.socket)?),
            "Rex socket replaced"
        );
        self.peer.check()
    }

    async fn call<T: DeserializeOwned>(&self, args: &[&str], command: &[OsString]) -> Result<T> {
        self.check_endpoint()?;
        let mut child = Command::new(self.peer.executable())
            .env_clear()
            .current_dir(self.socket.parent().context("missing Rex directory")?)
            .args(["-S", &self.endpoint, "--autostart=false", "--timeout=3s"])
            .args(args)
            .args(command)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn_serialized()?;
        let mut reply = Vec::new();
        let mut stdout = child
            .stdout
            .take()
            .context("missing Rex stdout")?
            .take(MAX_REPLY + 1);
        ensure!(
            stdout.read_to_end(&mut reply).await? <= MAX_REPLY as usize,
            "oversized Rex reply"
        );
        ensure!(child.wait().await?.success(), "private Rex request failed");
        self.check_endpoint()?;
        serde_json::from_slice(&reply).map_err(|_| anyhow!("unsupported Rex reply"))
    }

    async fn verify_identity(&self) -> Result<()> {
        let status: Status = self.call(&["server", "status", "--json"], &[]).await?;
        let [listener] = status.listeners;
        ensure!(
            listener.primary
                && listener.endpoint == self.endpoint
                && listener.transport == "unix"
                && listener.admission == "peer_credentials"
                && listener.addresses[0] == self.socket,
            "unexpected Rex listener"
        );
        let identity: Identity = self.call(&["whoami", "--json"], &[]).await?;
        ensure!(
            identity == status.identity
                && identity.endpoint == self.endpoint
                && identity.host_id == self.host
                && identity.instance_id == self.instance
                && identity.pid == self.birth().pid
                && identity.api_revision == 46
                && identity.rex_version == "1.0.2-snapshot.3271",
            "wrong Rex server"
        );
        Ok(())
    }

    pub(super) async fn create(&self, cwd: &Path, argv: &[OsString]) -> Result<WorkerBinding> {
        let result: Created = self
            .call(
                &[
                    "new",
                    "coding-link",
                    "--cwd",
                    cwd.to_str().context("invalid link cwd")?,
                    "--window",
                    "coding-link",
                    "--shell=none",
                    "--keep-open",
                    "--json",
                    "--",
                ],
                argv,
            )
            .await?;
        let [window] = result.initial_windows;
        let [block_id] = window.block_ids;
        Ok(WorkerBinding {
            session_id: result.session_id,
            window_id: window.window_id,
            block_id,
            revision: window.revision,
        })
    }

    pub(super) async fn inspect(
        &self,
        pane: &WorkerBinding,
        link: ProcessBirth,
        exe: &Path,
        cwd: &Path,
    ) -> Result<()> {
        let session = pane.session_id.as_str();
        let block = pane.block_id.as_str();
        let view: Session = self
            .call(&["session", "inspect", session, "--json"], &[])
            .await?;
        let [window] = view.windows;
        let [layer] = window.layers;
        let [placed] = layer.blocks;
        ensure!(
            view.session_id == pane.session_id
                && view.active_window_id == pane.window_id
                && window.window_id == pane.window_id
                && window.focused_block_id == pane.block_id
                && placed.block_id == pane.block_id
                && placed.host_id == self.host
                && placed.flavor == "com.superlogical.terminal.shell",
            "wrong Rex session placement"
        );
        let info: BlockInfo = self
            .call(&["block", "inspect", block, "-s", session, "--json"], &[])
            .await?;
        ensure!(
            info.session_id == pane.session_id
                && info.block.window_id == pane.window_id
                && info.block.placement == "placed"
                && info.block.identity == placed,
            "wrong Rex block placement"
        );
        let process: Terminal = self
            .call(
                &["block", "call", "-s", session, "-b", block, "process", "{}"],
                &[],
            )
            .await?;
        process.verify(link.pid, exe, cwd)?;
        self.verify_identity().await
    }
}

#[derive(Deserialize, PartialEq)]
struct Identity {
    pid: u32,
    instance_id: Uuid,
    host_id: HostId,
    endpoint: String,
    rex_version: String,
    api_revision: u32,
}

#[derive(Deserialize)]
struct Status {
    #[serde(flatten)]
    identity: Identity,
    listeners: [Listener; 1],
}

#[derive(Deserialize)]
struct Listener {
    primary: bool,
    transport: String,
    endpoint: String,
    admission: String,
    addresses: [PathBuf; 1],
}

#[derive(Deserialize)]
struct Created {
    session_id: SessionId,
    initial_windows: [InitialWindow; 1],
}

#[derive(Deserialize)]
struct InitialWindow {
    window_id: WindowId,
    revision: u64,
    block_ids: [BlockId; 1],
}

#[derive(Deserialize)]
struct Session {
    session_id: SessionId,
    active_window_id: WindowId,
    windows: [Window; 1],
}

#[derive(Deserialize)]
struct Window {
    window_id: WindowId,
    focused_block_id: BlockId,
    layers: [Layer; 1],
}

#[derive(Deserialize)]
struct Layer {
    blocks: [Block; 1],
}

#[derive(Deserialize, PartialEq)]
struct Block {
    block_id: BlockId,
    host_id: HostId,
    flavor: String,
}

#[derive(Deserialize)]
struct BlockInfo {
    session_id: SessionId,
    block: PlacedBlock,
}

#[derive(Deserialize)]
struct PlacedBlock {
    window_id: WindowId,
    placement: String,
    #[serde(flatten)]
    identity: Block,
}

#[derive(Deserialize)]
struct Terminal {
    #[serde(rename = "last_exit")]
    _last_exit: (),
    child: Child,
    foreground: Child,
}

impl Terminal {
    fn verify(&self, pid: u32, exe: &Path, cwd: &Path) -> Result<()> {
        let child = &self.child;
        ensure!(
            self.foreground == *child
                && child.pid == pid
                && child.user_id == linux::uid()
                && exe
                    .file_name()
                    .is_some_and(|name| name == child.name.as_str())
                && child.path == exe
                && child.invoked_path == exe
                && child.argv0 == exe
                && child.cwd == cwd,
            "wrong Rex foreground process"
        );
        Ok(())
    }
}

#[derive(Deserialize, PartialEq)]
struct Child {
    name: String,
    pid: u32,
    user_id: u32,
    path: PathBuf,
    invoked_path: PathBuf,
    argv0: PathBuf,
    cwd: PathBuf,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn report() -> Value {
        let process = json!({
            "name": "link", "pid": 300, "user_id": linux::uid(),
            "path": "/bin/link", "invoked_path": "/bin/link", "argv0": "/bin/link", "cwd": "/work"
        });
        json!({"child": process, "foreground": process, "last_exit": null})
    }

    fn accepted(report: Value) -> bool {
        serde_json::from_value::<Terminal>(report).is_ok_and(|terminal| {
            terminal
                .verify(300, Path::new("/bin/link"), Path::new("/work"))
                .is_ok()
        })
    }

    #[test]
    fn both_rex_processes_must_match_the_registered_foreground_link() {
        assert!(accepted(report()));
        for field in ["child", "foreground", "last_exit"] {
            let mut partial = report();
            partial.as_object_mut().unwrap().remove(field);
            assert!(!accepted(partial), "missing {field}");
        }
        for field in [
            "pid",
            "user_id",
            "name",
            "path",
            "invoked_path",
            "argv0",
            "cwd",
        ] {
            let mut other = report();
            other["foreground"][field] = match field {
                "pid" => json!(301),
                "user_id" => json!(linux::uid() ^ 1),
                _ => json!("/other"),
            };
            assert!(!accepted(other.clone()), "wrong foreground {field}");
            other["child"] = other["foreground"].clone();
            assert!(!accepted(other), "wrong link {field}");
        }
        let mut exited = report();
        exited["last_exit"] = json!({"exit_code": 0});
        assert!(!accepted(exited));
    }
}
