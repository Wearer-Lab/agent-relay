use std::path::Path;

use serde_json::{json, Value};
use toml_edit::{value, Array, DocumentMut, Item, Table};

const RELAY_BLOCK_MARKER: &str = "<!-- agent-relay-v2 -->";
const RELAY_SNIPPET: &str = "\n<!-- agent-relay-v2 -->\n## Agent Relay v2 Coordination\nUse `relay_register`, `relay_claim`, `relay_send`, `relay_inbox`, `relay_ack`, and `relay_ask_human` via the `agent-relay` MCP server.\n<!-- /agent-relay-v2 -->\n";

fn is_v2_mcp_entry(entry: &Value) -> bool {
    let cmd = entry.get("command").and_then(Value::as_str).unwrap_or("");
    let args: Vec<&str> = entry
        .get("args")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let cmd_ok = cmd == "agent-relay"
        || cmd.ends_with("/agent-relay")
        || cmd.ends_with("\\agent-relay.exe")
        || cmd == "agent-relay.exe";
    cmd_ok && args.first().copied() == Some("mcp")
}

/// Idempotently configures `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, `.opencode/plugins/agent-relay.mjs`,
/// and optional Codex `config.toml`. Rewires legacy Node-era `agent-relay` entries in place and retires
/// legacy `.opencode/plugins/agent-relay.js` so v1 and v2 plugins do not load simultaneously.
pub fn run_setup(project_dir: &Path, codex_toml_path: Option<&Path>) -> anyhow::Result<Value> {
    let mut updated: Vec<String> = Vec::new();
    let mut rewired: Vec<Value> = Vec::new();
    let mut retired_legacy: Vec<String> = Vec::new();

    for md_name in ["AGENTS.md", "CLAUDE.md"] {
        let p = project_dir.join(md_name);
        let existing = std::fs::read_to_string(&p).unwrap_or_default();
        if !existing.contains(RELAY_BLOCK_MARKER) {
            std::fs::write(&p, format!("{existing}{RELAY_SNIPPET}"))?;
            updated.push(md_name.to_string());
        }
    }

    // Idempotent `.mcp.json` (inserts or rewires legacy Node/npx entries in place, preserving `env`)
    let mcp_path = project_dir.join(".mcp.json");
    let mut mcp_json: Value = std::fs::read_to_string(&mcp_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "mcpServers": {} }));
    if mcp_json.get("mcpServers").is_none() {
        if let Some(obj) = mcp_json.as_object_mut() {
            obj.insert("mcpServers".into(), json!({}));
        }
    }
    if let Some(servers) = mcp_json
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
    {
        let existing = servers.get("agent-relay").cloned();
        let needs_write = match &existing {
            None => true,
            Some(entry) => !is_v2_mcp_entry(entry),
        };
        if needs_write {
            let mut next_entry = json!({
                "command": "agent-relay",
                "args": ["mcp", "--channel"]
            });
            if let Some(prev_env) = existing.as_ref().and_then(|e| e.get("env")).cloned() {
                if let Some(obj) = next_entry.as_object_mut() {
                    obj.insert("env".into(), prev_env);
                }
            }
            if let Some(prev) = existing {
                rewired.push(json!({
                    "file": ".mcp.json",
                    "previousCommand": prev.get("command").cloned().unwrap_or(Value::Null),
                    "previousArgs": prev.get("args").cloned().unwrap_or(Value::Null),
                    "newCommand": "agent-relay",
                    "newArgs": ["mcp", "--channel"]
                }));
            }
            servers.insert("agent-relay".into(), next_entry);
            std::fs::write(&mcp_path, serde_json::to_string_pretty(&mcp_json)?)?;
            updated.push(".mcp.json".into());
        }
    }

    // Idempotent OpenCode plugin loader (`.opencode/plugins/agent-relay.mjs`) + retire legacy `.js`
    let opencode_dir = project_dir.join(".opencode").join("plugins");
    let legacy_opencode_plugin = opencode_dir.join("agent-relay.js");
    if legacy_opencode_plugin.exists() {
        let backup = opencode_dir.join("agent-relay.js.v1-backup");
        if backup.exists() {
            let _ = std::fs::remove_file(&legacy_opencode_plugin);
        } else {
            std::fs::rename(&legacy_opencode_plugin, &backup)?;
        }
        retired_legacy.push(".opencode/plugins/agent-relay.js -> agent-relay.js.v1-backup".into());
    }
    let opencode_plugin = opencode_dir.join("agent-relay.mjs");
    if !opencode_plugin.exists() {
        std::fs::create_dir_all(&opencode_dir)?;
        let plugin_src = concat!(
            "// Agent Relay v2 OpenCode plugin loader\n",
            "export const AgentRelayPlugin = async ({ project }) => ({\n",
            "  name: 'agent-relay-v2',\n",
            "  project: project?.path ?? process.cwd(),\n",
            "  mcp: { command: 'agent-relay', args: ['mcp', '--channel'] }\n",
            "});\n",
            "export default AgentRelayPlugin;\n"
        );
        std::fs::write(&opencode_plugin, plugin_src)?;
        updated.push(".opencode/plugins/agent-relay.mjs".into());
    }

    // Idempotent Codex TOML via `toml_edit` (inserts or rewires legacy Node/npx entries in place)
    if let Some(toml_path) = codex_toml_path {
        let raw = std::fs::read_to_string(toml_path).unwrap_or_default();
        let mut doc: DocumentMut = raw.parse().unwrap_or_default();
        if doc.get("mcp_servers").is_none() {
            doc["mcp_servers"] = Item::Table(Table::new());
        }
        let existing_cmd = doc["mcp_servers"]
            .get("agent-relay")
            .and_then(|item| item.get("command"))
            .and_then(|c| c.as_str())
            .map(ToString::to_string);
        let existing_first_arg = doc["mcp_servers"]
            .get("agent-relay")
            .and_then(|item| item.get("args"))
            .and_then(|a| a.as_array())
            .and_then(|arr| arr.get(0))
            .and_then(|v| v.as_str())
            .map(ToString::to_string);

        let is_current = existing_cmd.as_deref().is_some_and(|c| {
            c == "agent-relay"
                || c == "agent-relay.exe"
                || c.ends_with("/agent-relay")
                || c.ends_with("\\agent-relay.exe")
        }) && existing_first_arg.as_deref() == Some("mcp");

        if !is_current {
            if let Some(prev_cmd) = existing_cmd {
                rewired.push(json!({
                    "file": toml_path.display().to_string(),
                    "previousCommand": prev_cmd,
                    "newCommand": "agent-relay",
                    "newArgs": ["mcp"]
                }));
            }
            let existing_env = doc["mcp_servers"]
                .get("agent-relay")
                .and_then(|item| item.get("env"))
                .cloned();
            let mut tbl = Table::new();
            tbl["command"] = value("agent-relay");
            let mut args = Array::new();
            args.push("mcp");
            tbl["args"] = value(args);
            if let Some(env_item) = existing_env {
                tbl["env"] = env_item;
            }
            doc["mcp_servers"]["agent-relay"] = Item::Table(tbl);
            if let Some(parent) = toml_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(toml_path, doc.to_string())?;
            updated.push(toml_path.display().to_string());
        }
    }

    Ok(json!({
        "ok": true,
        "updated": updated,
        "rewired": rewired,
        "retiredLegacy": retired_legacy
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_rewires_legacy_node_configs_and_retires_old_opencode_js() {
        let dir = std::env::temp_dir().join(format!("relay-setup-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let proj = dir.as_path();

        // Seed legacy v0.9 `.mcp.json` pointing at node.exe + old bin path
        std::fs::write(
            proj.join(".mcp.json"),
            json!({
                "mcpServers": {
                    "agent-relay": {
                        "command": "node.exe",
                        "args": ["C:\\old\\bin\\agent-relay.mjs", "mcp"],
                        "env": { "AGENT_RELAY_PROJECT": "C:\\repo" }
                    },
                    "other": { "command": "npx", "args": ["other-mcp"] }
                }
            })
            .to_string(),
        )
        .unwrap();

        // Seed legacy OpenCode `.js` plugin
        let oc_dir = proj.join(".opencode").join("plugins");
        std::fs::create_dir_all(&oc_dir).unwrap();
        std::fs::write(oc_dir.join("agent-relay.js"), "// legacy v0.9").unwrap();

        // Seed legacy Codex `config.toml`
        let codex_toml = dir.join("config.toml");
        std::fs::write(
            &codex_toml,
            "[mcp_servers.agent-relay]\ncommand = \"node\"\nargs = [\"/old/agent-relay.mjs\", \"mcp\"]\n",
        )
        .unwrap();

        let res = run_setup(proj, Some(&codex_toml)).unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["rewired"].as_array().unwrap().len(), 2);
        assert_eq!(res["retiredLegacy"].as_array().unwrap().len(), 1);

        // Verify `.mcp.json` was rewired in place and preserved `env` and sibling servers
        let mcp: Value =
            serde_json::from_str(&std::fs::read_to_string(proj.join(".mcp.json")).unwrap())
                .unwrap();
        assert_eq!(mcp["mcpServers"]["agent-relay"]["command"], "agent-relay");
        assert_eq!(
            mcp["mcpServers"]["agent-relay"]["args"],
            json!(["mcp", "--channel"])
        );
        assert_eq!(
            mcp["mcpServers"]["agent-relay"]["env"]["AGENT_RELAY_PROJECT"],
            "C:\\repo"
        );
        assert_eq!(mcp["mcpServers"]["other"]["command"], "npx");

        // Verify legacy `.js` plugin was retired and `.mjs` created
        assert!(!oc_dir.join("agent-relay.js").exists());
        assert!(oc_dir.join("agent-relay.js.v1-backup").exists());
        assert!(oc_dir.join("agent-relay.mjs").exists());

        // Verify Codex TOML was rewired
        let toml_out = std::fs::read_to_string(&codex_toml).unwrap();
        assert!(toml_out.contains("command = \"agent-relay\""));
        assert!(toml_out.contains("args = [\"mcp\"]"));

        // Second run is a clean no-op
        let res2 = run_setup(proj, Some(&codex_toml)).unwrap();
        assert!(res2["updated"].as_array().unwrap().is_empty());
        assert!(res2["rewired"].as_array().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
