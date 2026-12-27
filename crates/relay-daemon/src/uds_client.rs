use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Single-frame Unix Domain Socket RPC client for <4ms local CLI & MCP calls (Phase 3).
#[cfg(unix)]
pub async fn uds_rpc(socket_path: &Path, payload: &Value) -> anyhow::Result<Value> {
    let stream = tokio::net::UnixStream::connect(socket_path).await?;
    let (read_half, mut write_half) = stream.into_split();
    let mut line = serde_json::to_string(payload)?;
    line.push('\n');
    write_half.write_all(line.as_bytes()).await?;
    write_half.shutdown().await?;

    let mut reader = BufReader::new(read_half);
    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).await?;
    let parsed: Value = serde_json::from_str(resp_line.trim())?;
    Ok(parsed)
}

/// Whether a failed call means that no relay listens at that path. Any other failure comes from a relay
/// that runs, and a second one would not help.
fn no_relay_listens(error: &anyhow::Error) -> bool {
    use std::io::ErrorKind::{ConnectionRefused, NotFound};
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|e| matches!(e.kind(), NotFound | ConnectionRefused))
}

/// Starts a relay that outlives this command. On Windows a child also receives every inheritable handle of
/// its parent, so the relay would hold this command's output open and its caller would wait forever.
fn start_relay(socket_path: &Path, db_path: &Path) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let mut relay = std::process::Command::new(exe);
    relay
        .args([
            "--db",
            &db_path.display().to_string(),
            "--uds",
            &socket_path.display().to_string(),
            "daemon",
            "--http",
            "127.0.0.1:0",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        relay.creation_flags(CREATE_NO_WINDOW);
        keep_own_output();
    }
    let _ = relay.spawn();
}

/// Marks the standard handles of this process as not inheritable.
#[cfg(windows)]
fn keep_own_output() {
    use std::os::windows::io::{AsRawHandle, RawHandle};
    const HANDLE_FLAG_INHERIT: u32 = 1;
    extern "system" {
        fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
    }
    for handle in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        // SAFETY: the call only changes a flag, and it refuses a handle that is not valid.
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }
}

/// Attempts a single-frame RPC. When no relay listens, starts `agent-relay daemon` in the background and
/// retries until it answers (eliminating `startup.lock` polling).
pub async fn uds_rpc_or_spawn(
    socket_path: &Path,
    db_path: &Path,
    payload: &Value,
) -> anyhow::Result<Value> {
    match uds_rpc(socket_path, payload).await {
        Err(error) if no_relay_listens(&error) => start_relay(socket_path, db_path),
        answered => return answered,
    }
    // Cold daemon startup on a busy/slow runner can take well over a second;
    // wait up to ~5s for the fresh socket rather than falling back prematurely.
    for _ in 0..200 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        match uds_rpc(socket_path, payload).await {
            Err(error) if no_relay_listens(&error) => {}
            answered => return answered,
        }
    }
    uds_rpc(socket_path, payload).await
}

/// Persistent UDS `subscribe` stream: yields live NDJSON push frames for `(project, agent_id)`.
#[cfg(unix)]
pub async fn uds_subscribe(
    socket_path: &Path,
    project: &str,
    agent_id: &str,
    after_cursor: i64,
    mut on_event: impl FnMut(Value),
) -> anyhow::Result<()> {
    let stream = tokio::net::UnixStream::connect(socket_path).await?;
    let (read_half, mut write_half) = stream.into_split();
    let sub_frame = json!({
        "op": "subscribe",
        "project": project,
        "params": {
            "agentId": agent_id,
            "afterCursor": after_cursor
        }
    });
    let mut line = serde_json::to_string(&sub_frame)?;
    line.push('\n');
    write_half.write_all(line.as_bytes()).await?;
    write_half.flush().await?;

    let mut lines = BufReader::new(read_half).lines();
    while let Ok(Some(l)) = lines.next_line().await {
        if let Ok(v) = serde_json::from_str::<Value>(&l) {
            on_event(v);
        }
    }
    Ok(())
}

/// Opens the relay's pipe. Between two callers every instance is in use for a moment, which is a relay at
/// work and not a missing one, so this waits for the next instance.
#[cfg(windows)]
async fn open_pipe(
    pipe_path: &Path,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;
    let pipe_name = pipe_path.to_string_lossy();
    for _ in 0..200 {
        match ClientOptions::new().open(pipe_name.as_ref()) {
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(Duration::from_millis(25)).await
            }
            opened => return opened,
        }
    }
    ClientOptions::new().open(pipe_name.as_ref())
}

#[cfg(windows)]
pub async fn uds_rpc(pipe_path: &Path, payload: &Value) -> anyhow::Result<Value> {
    let client = open_pipe(pipe_path).await?;
    let (read_half, mut write_half) = tokio::io::split(client);
    let mut line = serde_json::to_string(payload)?;
    line.push('\n');
    write_half.write_all(line.as_bytes()).await?;
    write_half.flush().await?;
    let mut reader = BufReader::new(read_half);
    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).await?;
    Ok(serde_json::from_str(resp_line.trim())?)
}

/// Persistent Named Pipe `subscribe` stream on Windows: yields live NDJSON push frames for `(project, agent_id)`.
#[cfg(windows)]
pub async fn uds_subscribe(
    pipe_path: &Path,
    project: &str,
    agent_id: &str,
    after_cursor: i64,
    mut on_event: impl FnMut(Value),
) -> anyhow::Result<()> {
    let client = open_pipe(pipe_path).await?;
    let (read_half, mut write_half) = tokio::io::split(client);
    let sub_frame = json!({
        "op": "subscribe",
        "project": project,
        "params": {
            "agentId": agent_id,
            "afterCursor": after_cursor
        }
    });
    let mut line = serde_json::to_string(&sub_frame)?;
    line.push('\n');
    write_half.write_all(line.as_bytes()).await?;
    write_half.flush().await?;

    let mut lines = BufReader::new(read_half).lines();
    while let Ok(Some(l)) = lines.next_line().await {
        if let Ok(v) = serde_json::from_str::<Value>(&l) {
            on_event(v);
        }
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

    fn pipe_name() -> std::path::PathBuf {
        format!(r"\\.\pipe\agent-relay-test-{}", uuid::Uuid::new_v4()).into()
    }

    #[tokio::test]
    async fn a_busy_pipe_is_a_relay_at_work() {
        let pipe = pipe_name();
        let busy = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe)
            .unwrap();
        let _caller = ClientOptions::new().open(&pipe).unwrap();
        busy.connect().await.unwrap();

        let name = pipe.clone();
        let relay = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let next = ServerOptions::new().create(&name).unwrap();
            next.connect().await.unwrap();
            let (read, mut write) = tokio::io::split(next);
            let mut asked = String::new();
            BufReader::new(read).read_line(&mut asked).await.unwrap();
            write.write_all(b"{\"ok\":true}\n").await.unwrap();
            write.flush().await.unwrap();
            asked
        });
        let answer = uds_rpc(&pipe, &json!({ "op": "status" })).await.unwrap();
        assert_eq!(answer["ok"], true);
        assert_eq!(relay.await.unwrap(), "{\"op\":\"status\"}\n");
    }

    #[tokio::test]
    async fn only_a_missing_pipe_starts_a_relay() {
        let missing = uds_rpc(&pipe_name(), &json!({})).await.unwrap_err();
        assert!(no_relay_listens(&missing));
        assert!(!no_relay_listens(&anyhow::anyhow!("not JSON")));
    }
}
