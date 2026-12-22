use std::path::Path;

use serde_json::{json, Value};
use toml_edit::{value, DocumentMut, Item, Table};

const RELAY_BLOCK_MARKER: &str = "<!-- agent-relay-v2 -->";
const RELAY_SNIPPET: &str = "\n<!-- agent-relay-v2 -->\n## Agent Relay v2 Coordination\nUse `relay_register`, `relay_claim`, `relay_send`, `relay_inbox`, `relay_ack`, and `relay_ask_human` via the `agent-relay` MCP server.\n<!-- /agent-relay-v2 -->\n";

/// Idempotently configures `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, `.opencode/plugins/agent-relay.mjs`,
/// and optional Codex `config.toml`.
pub fn run_setup(project_dir: &Path, codex_toml_path: Option<&Path>) -> anyhow::Result<Value> {
    let mut updated = Vec::new();

    for md_name in ["AGENTS.md", "CLAUDE.md"] {
        let p = project_dir.join(md_name);
        let existing = std::fs::read_to_string(&p).unwrap_or_default();
        if !existing.contains(RELAY_BLOCK_MARKER) {
            std::fs::write(&p, format!("{existing}{RELAY_SNIPPET}"))?;
            updated.push(md_name.to_string());
        }
    }

    // Idempotent `.mcp.json`
    let mcp_path = project_dir.join(".mcp.json");
    let mut mcp_json: Value = std::fs::read_to_string(&mcp_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "mcpServers": {} }));
    if let Some(servers) = mcp_json
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
    {
        if !servers.contains_key("agent-relay") {
            servers.insert(
                "agent-relay".into(),
                json!({
                    "command": "agent-relay",
                    "args": ["mcp", "--channel"]
                }),
            );
            std::fs::write(&mcp_path, serde_json::to_string_pretty(&mcp_json)?)?;
            updated.push(".mcp.json".into());
        }
    }

    // Idempotent OpenCode plugin loader (`.opencode/plugins/agent-relay.mjs`)
    let opencode_dir = project_dir.join(".opencode").join("plugins");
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

    // Idempotent Codex TOML via `toml_edit`
    if let Some(toml_path) = codex_toml_path {
        let raw = std::fs::read_to_string(toml_path).unwrap_or_default();
        let mut doc: DocumentMut = raw.parse().unwrap_or_default();
        if doc.get("mcp_servers").is_none() {
            doc["mcp_servers"] = Item::Table(Table::new());
        }
        if doc["mcp_servers"].get("agent-relay").is_none() {
            let mut tbl = Table::new();
            tbl["command"] = value("agent-relay");
            doc["mcp_servers"]["agent-relay"] = Item::Table(tbl);
            if let Some(parent) = toml_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(toml_path, doc.to_string())?;
            updated.push(toml_path.display().to_string());
        }
    }

    Ok(json!({ "ok": true, "updated": updated }))
}
