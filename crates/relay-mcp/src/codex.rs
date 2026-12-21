use std::path::Path;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio_tungstenite::tungstenite::Message as WsMsg;

/// Native `tokio-tungstenite` Codex App Server bridge (Phase 6).
/// Connects to a Codex WebSocket endpoint and forwards incoming Agent Relay UDS push events
/// as `thread/steer` JSON-RPC frames without polling.
pub async fn run_codex_bridge(
    uds_socket: &Path,
    project: &str,
    agent_id: &str,
    codex_ws_url: &str,
    thread_id: &str,
) -> anyhow::Result<()> {
    let (ws_stream, _) = tokio_tungstenite::connect_async(codex_ws_url).await?;
    let (mut ws_write, mut ws_read) = ws_stream.split();

    // Drain incoming Codex frames in background
    let drain = tokio::spawn(async move {
        while let Some(Ok(_)) = ws_read.next().await {}
    });

    #[cfg(unix)]
    {
        let stream = tokio::net::UnixStream::connect(uds_socket).await?;
        let (read_half, mut write_half) = stream.into_split();
        let sub = json!({
            "op": "subscribe",
            "project": project,
            "params": { "agentId": agent_id }
        });
        let mut line = serde_json::to_string(&sub)?;
        line.push('\n');
        write_half.write_all(line.as_bytes()).await?;
        write_half.flush().await?;

        let mut lines = BufReader::new(read_half).lines();
        let mut seq = 1u64;
        while let Ok(Some(raw)) = lines.next_line().await {
            if let Ok(evt) = serde_json::from_str::<Value>(&raw) {
                let to = evt.get("to").and_then(Value::as_str).unwrap_or("");
                if to == agent_id || to == "*" || to == "*all" {
                    let steer = json!({
                        "jsonrpc": "2.0",
                        "id": seq,
                        "method": "thread/steer",
                        "params": {
                            "threadId": thread_id,
                            "input": format!("New Agent Relay message: {evt}")
                        }
                    });
                    seq += 1;
                    if ws_write.send(WsMsg::Text(steer.to_string())).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    drain.abort();
    Ok(())
}
