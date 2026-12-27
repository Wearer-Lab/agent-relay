use std::process::{Child, Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelProvider {
    Tailscale,
    Cloudflare,
    Ngrok,
}

impl TunnelProvider {
    pub fn parse(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "tailscale" => Self::Tailscale,
            "ngrok" => Self::Ngrok,
            _ => Self::Cloudflare,
        }
    }
}

/// Spawns a managed tunnel process (`tailscale funnel`, `cloudflared tunnel`, or `ngrok http`)
/// pointing at the daemon's gateway port (`gateway` in `/health`), never at its local port.
pub fn spawn_tunnel(
    provider: TunnelProvider,
    local_port: u16,
    named_tunnel: Option<&str>,
) -> anyhow::Result<Child> {
    let target_url = format!("{scheme}://127.0.0.1:{local_port}", scheme = "http");
    let mut cmd = match provider {
        TunnelProvider::Tailscale => {
            let mut c = Command::new("tailscale");
            c.args(["funnel", &local_port.to_string()]);
            c
        }
        TunnelProvider::Cloudflare => {
            let mut c = Command::new("cloudflared");
            if let Some(name) = named_tunnel {
                c.args(["tunnel", "run", name]);
            } else {
                c.args(["tunnel", "--url", &target_url]);
            }
            c
        }
        TunnelProvider::Ngrok => {
            let mut c = Command::new("ngrok");
            c.args(["http", &local_port.to_string()]);
            c
        }
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(cmd.spawn()?)
}

/// Generates OS-native service definitions for `agent-relay remote persist`
/// (macOS launchd plist, Linux systemd user service, Windows Task Scheduler command).
pub fn generate_persist_manifests(binary_path: &str, data_dir: &str, port: u16) -> Value {
    let launchd_plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.wearer-lab.agent-relay</string>
  <key>ProgramArguments</key><array>
    <string>{binary_path}</string>
    <string>--db</string><string>{data_dir}/relay.db</string>
    <string>daemon</string>
    <string>--http</string><string>127.0.0.1:{port}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>"#
    );

    let systemd_service = format!(
        "[Unit]\nDescription=Agent Relay v2 Daemon\nAfter=network-online.target\n\n\
         [Service]\nExecStart={binary_path} --db {data_dir}/relay.db daemon --http 127.0.0.1:{port}\n\
         Restart=always\nRestartSec=2\n\n[Install]\nWantedBy=default.target\n"
    );

    let windows_task_cmd = format!(
        "schtasks /Create /TN \"AgentRelayV2\" /SC ONLOGON /TR \"\\\"{binary_path}\\\" --db \\\"{data_dir}\\relay.db\\\" daemon --http 127.0.0.1:{port}\" /F"
    );

    json!({
        "macosLaunchdPlist": launchd_plist,
        "linuxSystemdUnit": systemd_service,
        "windowsTaskCommand": windows_task_cmd
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_all_three_os_persist_manifests() {
        let m = generate_persist_manifests("/usr/local/bin/agent-relay", "/tmp/relay", 47820);
        assert!(m["macosLaunchdPlist"]
            .as_str()
            .unwrap()
            .contains("com.wearer-lab.agent-relay"));
        assert!(m["linuxSystemdUnit"]
            .as_str()
            .unwrap()
            .contains("ExecStart="));
        assert!(m["windowsTaskCommand"]
            .as_str()
            .unwrap()
            .contains("schtasks"));
    }
}
