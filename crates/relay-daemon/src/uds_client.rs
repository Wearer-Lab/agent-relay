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

/// Attempts a single-frame UDS RPC; on `ENOENT` or `ECONNREFUSED`, auto-spawns the local
/// `agent-relay daemon` in the background and retries once ready (eliminating `startup.lock` polling).
#[cfg(unix)]
pub async fn uds_rpc_or_spawn(
    socket_path: &Path,
    db_path: &Path,
    payload: &Value,
) -> anyhow::Result<Value> {
    match uds_rpc(socket_path, payload).await {
        Ok(v) => Ok(v),
        Err(_) => {
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe)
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
                    .stderr(Stdio::null())
                    .spawn();
            }
            // Cold daemon startup on a busy/slow runner can take well over a second;
            // wait up to ~5s for the fresh socket rather than falling back prematurely.
            for _ in 0..200 {
                tokio::time::sleep(Duration::from_millis(25)).await;
                if let Ok(v) = uds_rpc(socket_path, payload).await {
                    return Ok(v);
                }
            }
            uds_rpc(socket_path, payload).await
        }
    }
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

#[cfg(windows)]
pub async fn uds_rpc(pipe_path: &Path, payload: &Value) -> anyhow::Result<Value> {
    use tokio::net::windows::named_pipe::ClientOptions;
    let pipe_name = pipe_path.to_string_lossy();
    let client = ClientOptions::new().open(pipe_name.as_ref())?;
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

#[cfg(windows)]
pub async fn uds_rpc_or_spawn(
    pipe_path: &Path,
    db_path: &Path,
    payload: &Value,
) -> anyhow::Result<Value> {
    match uds_rpc(pipe_path, payload).await {
        Ok(v) => Ok(v),
        Err(_) => {
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe)
                    .args([
                        "--db",
                        &db_path.display().to_string(),
                        "--uds",
                        &pipe_path.display().to_string(),
                        "daemon",
                        "--http",
                        "127.0.0.1:0",
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
            // Cold daemon startup on a busy/slow runner can take well over a second;
            // wait up to ~5s for the fresh named pipe rather than falling back prematurely.
            for _ in 0..200 {
                tokio::time::sleep(Duration::from_millis(25)).await;
                if let Ok(v) = uds_rpc(pipe_path, payload).await {
                    return Ok(v);
                }
            }
            uds_rpc(pipe_path, payload).await
        }
    }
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
    use tokio::net::windows::named_pipe::ClientOptions;
    let pipe_name = pipe_path.to_string_lossy();
    let client = ClientOptions::new().open(pipe_name.as_ref())?;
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
