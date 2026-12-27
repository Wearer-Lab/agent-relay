use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Real local Docker / SSH sandbox execution adapter (Phase 10 Tier 3 self-hosted).
pub fn exec_in_docker_or_ssh(target: &str, command: &str) -> anyhow::Result<SandboxExecResult> {
    let output = if let Some(container) = target.strip_prefix("docker:") {
        Command::new("docker")
            .args(["exec", container, "sh", "-lc", command])
            .output()?
    } else if let Some(host) = target.strip_prefix("ssh:") {
        Command::new("ssh")
            .args(["-o", "BatchMode=yes", host, command])
            .output()?
    } else {
        anyhow::bail!(
            "unsupported sandbox target '{target}' (use docker:<name> or ssh:<user@host>)"
        );
    };

    Ok(SandboxExecResult {
        exit_code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
    })
}

/// Generates systemd unit + Docker Compose + Cloudflare Tunnel deployment artifacts
/// for `agent-relay remote host` (Phase 4 & Phase 10).
///
/// The tunnel may lead to this daemon's gateway and to nothing else, also when another program already holds
/// the gateway port. With systemd the tunnel unit stops with the daemon and starts only when that port gives
/// the gateway's own `/health` answer. With Docker the tunnel lives in the daemon's network, where no other
/// program can listen.
pub fn generate_remote_host_plan(hostname: &str, data_dir: &str) -> Value {
    let systemd_unit = format!(
        "[Unit]\nDescription=Agent Relay v2 Daemon\nAfter=network-online.target\n\n\
         [Service]\nEnvironment=AGENT_RELAY_GATEWAY_PORT=47821\nExecStart=/usr/local/bin/agent-relay --db {data_dir}/relay.db daemon --http 127.0.0.1:47820\n\
         Restart=always\nRestartSec=2\n\n[Install]\nWantedBy=default.target\n"
    );
    let gateway_answers =
        "curl -fsS --max-time 5 http://127.0.0.1:47821/health | grep -qx \"{.ok.:true}\"";
    let tunnel_unit = format!(
        "[Unit]\nDescription=Agent Relay v2 tunnel\nBindsTo=agent-relay.service\nAfter=agent-relay.service\n\n\
         [Service]\nExecStartPre=/bin/sh -c '{gateway_answers}'\n\
         ExecStart=/usr/local/bin/cloudflared tunnel run --url http://127.0.0.1:47821 agent-relay\n\
         Restart=always\nRestartSec=2\n\n[Install]\nWantedBy=agent-relay.service\n"
    );
    let compose = format!(
        "services:\n  agent-relay:\n    image: ghcr.io/wearer-lab/agent-relay:v2\n    \
         restart: unless-stopped\n    volumes:\n      - {data_dir}:/data\n    \
         environment:\n      AGENT_RELAY_GATEWAY_PORT: \"47821\"\n    \
         command: [\"--db\", \"/data/relay.db\", \"daemon\", \"--http\", \"0.0.0.0:47820\"]\n  \
         tunnel:\n    image: cloudflare/cloudflared:latest\n    restart: unless-stopped\n    \
         network_mode: \"service:agent-relay\"\n    depends_on:\n      - agent-relay\n    \
         volumes:\n      - ${{HOME}}/.cloudflared:/home/nonroot/.cloudflared:ro\n    \
         command: [\"tunnel\", \"run\", \"--url\", \"http://127.0.0.1:47821\", \"agent-relay\"]\n"
    );
    let cloudflared = format!("cloudflared tunnel route dns agent-relay {hostname}\n");
    json!({
        "hostname": hostname,
        "systemdUnit": systemd_unit,
        "tunnelUnit": tunnel_unit,
        "dockerCompose": compose,
        "cloudflared": cloudflared
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_remote_host_plan() {
        let plan = generate_remote_host_plan("relay.example.com", "/var/lib/agent-relay");
        assert!(plan["systemdUnit"]
            .as_str()
            .unwrap()
            .contains("agent-relay"));
        assert!(plan["cloudflared"]
            .as_str()
            .unwrap()
            .contains("relay.example.com"));
    }

    #[test]
    fn the_tunnel_leads_to_the_gateway_of_this_daemon_only() {
        let plan = generate_remote_host_plan("relay.example.com", "/var/lib/agent-relay");
        let unit = plan["tunnelUnit"].as_str().unwrap();
        assert!(unit.contains("BindsTo=agent-relay.service\n"));
        assert!(unit.contains(
            "ExecStartPre=/bin/sh -c 'curl -fsS --max-time 5 http://127.0.0.1:47821/health | grep -qx \"{.ok.:true}\"'\n"
        ));
        assert!(plan["dockerCompose"]
            .as_str()
            .unwrap()
            .contains("network_mode: \"service:agent-relay\""));
        // No command starts a tunnel outside the two that are tied to the daemon.
        assert!(!plan["cloudflared"].as_str().unwrap().contains("tunnel run"));
    }
}
