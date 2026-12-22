use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use relay_store::RelayStore;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tracing::{info, warn};

/// Peer-Leader outbound WebSocket fleet node client (`agent-relay node join <leader-url>`).
/// Connects outbound to the Leader daemon, registers this machine, syncs `fleet_settings`,
/// and multiplexes this machine's local rooms and agents into the Leader's `/api/v1/ws` bus
/// with automatic exponential-backoff reconnection.
pub async fn run_fleet_node(
    leader_ws_url: &str,
    bearer_token: Option<&str>,
    node_id: &str,
    hostname: &str,
    platform: &str,
    local_store: RelayStore,
    once: bool,
) -> anyhow::Result<()> {
    let mut backoff_secs = 1u64;

    loop {
        let mut req = leader_ws_url.into_client_request()?;
        if let Some(tok) = bearer_token {
            req.headers_mut().insert(
                "Authorization",
                format!("Bearer {tok}").parse()?,
            );
        }

        match tokio_tungstenite::connect_async(req).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 1;
                info!("fleet node '{node_id}' connected to leader {leader_ws_url}");
                let (mut write, mut read) = ws_stream.split();

                // 1. Register this node on the Leader
                let join_req = json!({
                    "op": "node_join",
                    "params": {
                        "nodeId": node_id,
                        "hostname": hostname,
                        "platform": platform
                    }
                });
                write.send(WsMsg::Text(join_req.to_string())).await?;

                // 2. Push local rooms + agents snapshot so Leader multiplexes this node onto /api/v1/ws
                let rooms = local_store.list_rooms_summary().unwrap_or_default();
                let mut all_agents = Vec::new();
                for r in &rooms {
                    if let Some(rid) = r.get("id").and_then(Value::as_str) {
                        if let Ok(agents) = local_store.list_agents(rid) {
                            all_agents.extend(agents);
                        }
                    }
                }
                let sync_req = json!({
                    "op": "fleet_sync",
                    "params": {
                        "nodeId": node_id,
                        "rooms": rooms,
                        "agents": all_agents
                    }
                });
                write.send(WsMsg::Text(sync_req.to_string())).await?;

                // 3. Request current fleet_settings to sync locally
                let settings_req = json!({
                    "op": "fleet_settings_get",
                    "params": {}
                });
                write.send(WsMsg::Text(settings_req.to_string())).await?;

                let mut sync_tick = tokio::time::interval(Duration::from_secs(15));
                sync_tick.tick().await;

                loop {
                    tokio::select! {
                        maybe_msg = read.next() => {
                            let Some(Ok(msg)) = maybe_msg else { break; };
                            if let WsMsg::Text(txt) = msg {
                                if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                                    if let Some(settings) = val.pointer("/result/settings").and_then(Value::as_object) {
                                        for (k, v) in settings {
                                            let _ = local_store.set_fleet_setting(k, v);
                                        }
                                        info!("synced {} fleet settings from leader", settings.len());
                                        if once {
                                            return Ok(());
                                        }
                                    }
                                }
                            }
                        }
                        _ = sync_tick.tick(), if !once => {
                            let rooms = local_store.list_rooms_summary().unwrap_or_default();
                            let sync_req = json!({
                                "op": "fleet_sync",
                                "params": { "nodeId": node_id, "rooms": rooms }
                            });
                            if write.send(WsMsg::Text(sync_req.to_string())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                if once {
                    return Ok(());
                }
            }
            Err(e) => {
                if once {
                    return Err(e.into());
                }
                warn!("fleet node connect failed ({e}); retrying in {backoff_secs}s");
            }
        }

        tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
        backoff_secs = (backoff_secs * 2).min(30);
    }
}
