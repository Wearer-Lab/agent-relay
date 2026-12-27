mod setup;

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use futures_util::StreamExt;
use relay_core::{AgentRole, ClaimScope, Urgency};
use relay_store::ops_ext::REMOTE_TOKEN_TTL_HOURS;
use relay_store::RelayStore;
use serde_json::{json, Value};
use sysinfo::{Disks, System};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMsg;

fn default_db_path() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.is_empty() {
                return PathBuf::from(local).join("agent-relay").join("relay.db");
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile).join(".agent-relay").join("relay.db");
            }
        }
    }
    #[cfg(unix)]
    {
        if let Ok(home) = std::env::var("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home).join(".agent-relay").join("relay.db");
            }
        }
    }
    PathBuf::from(".agent-relay/relay.db")
}

fn default_uds_path() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(r"\\.\pipe\agent-relay")
    }
    #[cfg(unix)]
    {
        if let Ok(home) = std::env::var("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home).join(".agent-relay").join("relay.sock");
            }
        }
        PathBuf::from(".agent-relay/relay.sock")
    }
}

fn default_http_addr() -> SocketAddr {
    if let Ok(raw) = std::env::var("AGENT_RELAY_HTTP") {
        if let Ok(addr) = raw.trim().parse::<SocketAddr>() {
            return addr;
        }
    }
    if let Ok(port_str) = std::env::var("PORT") {
        if let Ok(port) = port_str.trim().parse::<u16>() {
            return SocketAddr::from(([127, 0, 0, 1], port));
        }
    }
    SocketAddr::from(([127, 0, 0, 1], 47820))
}

fn friendly_local_origin(http: SocketAddr) -> String {
    if let Some(url) = std::env::var("AGENT_RELAY_LOCAL_URL")
        .ok()
        .or_else(|| std::env::var("PORTLESS_URL").ok())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
    {
        return url;
    }
    let alias = std::env::var("AGENT_RELAY_LOCAL_HOST")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "relay.localhost".to_string());
    let scheme = "http";
    if http.port() == 80 {
        format!("{scheme}://{alias}")
    } else {
        format!("{scheme}://{alias}:{}", http.port())
    }
}

fn format_dashboard_url(origin: &str) -> String {
    let base = origin.trim_end_matches('/');
    match std::env::var("AGENT_RELAY_DASHBOARD_SECRET").ok() {
        Some(secret) if !secret.is_empty() => format!("{base}/#{secret}"),
        _ => format!("{base}/"),
    }
}

async fn probe_health_json(origin: &str) -> Option<Value> {
    let health_url = format!("{}/health", origin.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(600))
        .danger_accept_invalid_certs(true)
        .build()
        .ok()?;
    let resp = client.get(&health_url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val = resp.json::<Value>().await.ok()?;
    if val.get("ok").and_then(Value::as_bool) == Some(true) {
        Some(val)
    } else {
        None
    }
}

fn daemon_pid_path(db: &Path) -> PathBuf {
    db.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("daemon.pid")
}

async fn request_graceful_shutdown(origin: &str) {
    let url = format!("{}/api/v1/shutdown", origin.trim_end_matches('/'));
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_millis(600))
        .danger_accept_invalid_certs(true)
        .build()
    else {
        return;
    };
    let mut req = client.post(&url);
    if let Ok(secret) = std::env::var("AGENT_RELAY_DASHBOARD_SECRET") {
        if !secret.is_empty() {
            req = req.bearer_auth(secret);
        }
    }
    let _ = req.send().await;
}

fn terminate_pid(pid: u32) {
    if pid == 0 || pid == std::process::id() {
        return;
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn find_listening_pid_for_port(port: u16) -> Option<u32> {
    #[cfg(unix)]
    {
        let out = Command::new("lsof")
            .args(["-nP", &format!("-tiTCP:{port}"), "-sTCP:LISTEN"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|line| line.trim().parse::<u32>().ok())
    }
    #[cfg(not(unix))]
    {
        let _ = port;
        None
    }
}

fn stop_probe_origins(db: &Path, http: SocketAddr, name: &str) -> Vec<String> {
    let mut origins = Vec::new();
    // A Portless route named `relay.localhost` belongs to the default daemon.
    // Isolated `--db`/`--http` instances (tests, worktree brokers) must only
    // probe their own loopback endpoint and pid file, never another daemon
    // registered on the shared Portless alias.
    if db == default_db_path() {
        origins.push(format!("https://{name}.localhost"));
        origins.push(format!("http://{name}.localhost:1355"));
    }
    origins.push(format!("http://{http}"));
    origins
}

async fn stop_existing_daemon(db: &Path, http: SocketAddr, name: &str) -> bool {
    let origins = stop_probe_origins(db, http, name);

    let mut found_any = false;
    let mut pids: Vec<u32> = Vec::new();

    for origin in &origins {
        if let Some(health) = probe_health_json(origin).await {
            found_any = true;
            if let Some(pid) = health.get("pid").and_then(Value::as_u64) {
                pids.push(pid as u32);
            } else if origin.starts_with("http://127.0.0.1:")
                && health.get("engine").and_then(Value::as_str) == Some("agent-relay-v2-rust")
            {
                if let Some(pid) = find_listening_pid_for_port(http.port()) {
                    pids.push(pid);
                }
            }
            request_graceful_shutdown(origin).await;
        }
    }

    let pid_file = daemon_pid_path(db);
    if let Ok(raw) = std::fs::read_to_string(&pid_file) {
        if let Ok(pid) = raw.trim().parse::<u32>() {
            if !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }

    if !found_any && pids.is_empty() {
        return false;
    }
    // A custom `--db` daemon may have been launched through Portless and only
    // be recorded by its pid file; fall back to signalling that recorded pid
    // instead of guessing another daemon's Portless route.
    if !found_any {
        for &pid in &pids {
            terminate_pid(pid);
        }
    }

    // Wait briefly for graceful HTTP shutdown before sending SIGTERM
    for step in 0..16 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let mut still_up = false;
        for origin in &origins {
            if probe_health_json(origin).await.is_some() {
                still_up = true;
                break;
            }
        }
        if !still_up {
            let _ = std::fs::remove_file(&pid_file);
            return true;
        }
        if step == 3 {
            for &pid in &pids {
                terminate_pid(pid);
            }
        }
    }

    for &pid in &pids {
        terminate_pid(pid);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _ = std::fs::remove_file(&pid_file);
    true
}

fn daemon_matches(
    health: &Value,
    want_portless: bool,
    want_control: bool,
    want_hub: Option<&str>,
) -> bool {
    if health.get("pid").and_then(Value::as_u64).is_none() {
        return false;
    }
    if health
        .get("portless")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        != want_portless
    {
        return false;
    }
    if health
        .get("control")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        != want_control
    {
        return false;
    }
    match want_hub {
        Some(expected_hub) => {
            let expected = relay_daemon::hub_bridge::hub_http_base(expected_hub);
            let current = health
                .get("hub")
                .and_then(Value::as_str)
                .map(relay_daemon::hub_bridge::hub_http_base);
            let connected = health
                .get("hubConnected")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            current.as_deref() == Some(expected.as_str()) && connected
        }
        None => true,
    }
}

async fn wait_for_hub_status(origin: &str) -> Option<Value> {
    let mut latest = probe_health_json(origin).await;
    for _ in 0..14 {
        if let Some(ref h) = latest {
            if h.get("hubConnected").and_then(Value::as_bool) == Some(true) {
                return latest;
            }
            if h.get("hubError").and_then(Value::as_str).is_some() {
                return latest;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        latest = probe_health_json(origin).await;
    }
    latest
}

fn print_hub_status(hub: &str, health: Option<&Value>) {
    let connected = health
        .and_then(|h| h.get("hubConnected"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let err = health
        .and_then(|h| h.get("hubError"))
        .and_then(Value::as_str);
    if connected {
        println!("  Cloud Hub: {hub} (connected)");
    } else if let Some(msg) = err {
        println!("  Cloud Hub: {hub} (error: {msg})");
    } else {
        println!("  Cloud Hub: {hub} (connecting...)");
    }
}

#[allow(clippy::too_many_arguments)]
async fn start_or_ensure_dashboard(
    db: &Path,
    uds: &Path,
    http: SocketAddr,
    control: bool,
    foreground: bool,
    no_portless: bool,
    restart: bool,
    name: &str,
    hub: Option<String>,
    machine_id: Option<String>,
    hub_token: Option<String>,
) -> anyhow::Result<()> {
    let loopback_origin = format!("http://{http}");
    let portless_https = format!("https://{name}.localhost");
    let portless_http = format!("http://{name}.localhost:1355");
    let portless_cmd = if no_portless {
        None
    } else {
        find_portless_cmd()
    };
    let want_portless = portless_cmd.is_some();

    let mut running_origin: Option<(String, Value)> = None;
    for candidate in [&portless_https, &portless_http, &loopback_origin] {
        if let Some(health) = probe_health_json(candidate).await {
            running_origin = Some((candidate.clone(), health));
            break;
        }
    }

    if let Some((ref origin, ref health)) = running_origin {
        if !restart && daemon_matches(health, want_portless, control, hub.as_deref()) {
            let display = if origin.starts_with("http://127.0.0.1:") {
                friendly_local_origin(http)
            } else {
                origin.clone()
            };
            println!("Agent Relay dashboard is already running:");
            println!("  Dashboard: {}", format_dashboard_url(&display));
            println!("  PWA:       {display}/pwa");
            if let Some(ref h) = hub {
                print_hub_status(h, Some(health));
            }
            if origin.starts_with("http://127.0.0.1:") {
                println!("  Loopback:  {loopback_origin}/");
            }
            return Ok(());
        }
        let _ = stop_existing_daemon(db, http, name).await;
    }

    let self_exe = std::env::current_exe()?.display().to_string();
    if foreground {
        if let Some((prog, mut args)) = portless_cmd {
            args.push(name.to_string());
            args.push(self_exe);
            args.extend(build_daemon_args(
                db,
                uds,
                None,
                control,
                hub.as_deref(),
                machine_id.as_deref(),
                hub_token.as_deref(),
            ));
            let status = Command::new(&prog).args(&args).status()?;
            if !status.success() {
                std::process::exit(status.code().unwrap_or(1));
            }
            return Ok(());
        }
        let hub_status = if let Some(hub_url) = hub {
            let mid = machine_id.unwrap_or_else(default_machine_id);
            let tok = load_or_create_hub_token(db, hub_token)?;
            let host = System::host_name().unwrap_or_else(|| mid.clone());
            let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
            let bridge_store = RelayStore::open(db)?;
            let status = Arc::new(relay_daemon::hub_bridge::HubBridgeStatus::new(
                relay_daemon::hub_bridge::hub_http_base(&hub_url),
                mid.clone(),
            ));
            let status_clone = status.clone();
            let tok_path = hub_token_path(db);
            tokio::spawn(async move {
                if let Err(e) = relay_daemon::hub_bridge::run_hub_bridge_with_status(
                    &hub_url,
                    &mid,
                    &tok,
                    &host,
                    &platform,
                    bridge_store,
                    Some(tok_path),
                    Some(status_clone),
                )
                .await
                {
                    eprintln!("[hub-bridge] stopped: {e}");
                }
            });
            Some(status)
        } else {
            None
        };
        relay_daemon::run_daemon_with_hub(
            db.to_path_buf(),
            uds.to_path_buf(),
            http,
            control,
            hub_status,
        )
        .await?;
        return Ok(());
    }

    let log_path = daemon_log_path(db);
    if let Some((prog, prefix_args)) = portless_cmd {
        if !portless_proxy_running() {
            let mut proxy_args = prefix_args.clone();
            proxy_args.extend(["proxy".to_string(), "start".to_string()]);
            let _ = Command::new(&prog).args(&proxy_args).status();
        }
        let mut args = prefix_args;
        args.push(name.to_string());
        args.push(self_exe.clone());
        args.extend(build_daemon_args(
            db,
            uds,
            None,
            control,
            hub.as_deref(),
            machine_id.as_deref(),
            hub_token.as_deref(),
        ));
        let mut child = spawn_detached(&prog, &args, &log_path)?;
        let pid = child.id();
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            for candidate in [&portless_https, &portless_http] {
                if probe_health_json(candidate).await.is_some() {
                    let final_health = if hub.is_some() {
                        wait_for_hub_status(candidate).await
                    } else {
                        probe_health_json(candidate).await
                    };
                    let daemon_pid = final_health
                        .as_ref()
                        .and_then(|h| h.get("pid"))
                        .and_then(Value::as_u64)
                        .unwrap_or(pid as u64);
                    println!("Agent Relay dashboard started in background (portless):");
                    println!("  Dashboard: {}", format_dashboard_url(candidate));
                    println!("  PWA:       {candidate}/pwa");
                    if let Some(ref h) = hub {
                        print_hub_status(h, final_health.as_ref());
                    }
                    println!("  PID:       {daemon_pid}");
                    println!("  Log:       {}", log_path.display());
                    return Ok(());
                }
            }
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
        }
        let _ = child.kill();
        eprintln!(
            "Note: portless did not become ready at {portless_https} (see {}); falling back to direct loopback daemon.",
            log_path.display()
        );
    } else if !no_portless {
        eprintln!("Note: portless/npx not found on PATH; starting direct loopback daemon.");
    }

    let direct_args = build_daemon_args(
        db,
        uds,
        Some(http),
        control,
        hub.as_deref(),
        machine_id.as_deref(),
        hub_token.as_deref(),
    );
    let mut child = spawn_detached(&self_exe, &direct_args, &log_path)?;
    let pid = child.id();
    for _ in 0..34 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if probe_health_json(&loopback_origin).await.is_some() {
            break;
        }
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
    }
    let final_health = if hub.is_some() {
        wait_for_hub_status(&loopback_origin).await
    } else {
        probe_health_json(&loopback_origin).await
    };
    let friendly = friendly_local_origin(http);
    println!("Agent Relay dashboard started in background:");
    println!("  Dashboard: {}", format_dashboard_url(&friendly));
    println!("  PWA:       {friendly}/pwa");
    if let Some(ref h) = hub {
        print_hub_status(h, final_health.as_ref());
    }
    println!("  Loopback:  {loopback_origin}/");
    println!("  PID:       {pid}");
    println!("  Log:       {}", log_path.display());
    Ok(())
}

fn portless_proxy_running() -> bool {
    let addrs = [
        SocketAddr::from(([127, 0, 0, 1], 443)),
        SocketAddr::from(([127, 0, 0, 1], 1355)),
    ];
    addrs
        .iter()
        .any(|addr| TcpStream::connect_timeout(addr, Duration::from_millis(200)).is_ok())
}

fn find_portless_cmd() -> Option<(String, Vec<String>)> {
    if Command::new("portless")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some(("portless".to_string(), Vec::new()));
    }
    if Command::new("npx")
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some((
            "npx".to_string(),
            vec!["--yes".to_string(), "portless".to_string()],
        ));
    }
    None
}

fn daemon_log_path(db: &Path) -> PathBuf {
    db.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("daemon.log")
}

fn build_daemon_args(
    db: &Path,
    uds: &Path,
    http: Option<SocketAddr>,
    control: bool,
    hub: Option<&str>,
    machine_id: Option<&str>,
    hub_token: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "--db".to_string(),
        db.display().to_string(),
        "--uds".to_string(),
        uds.display().to_string(),
        "daemon".to_string(),
    ];
    if let Some(addr) = http {
        args.push("--http".to_string());
        args.push(addr.to_string());
    }
    if control {
        args.push("--control".to_string());
    }
    if let Some(h) = hub {
        args.push("--hub".to_string());
        args.push(h.to_string());
    }
    if let Some(m) = machine_id {
        args.push("--machine-id".to_string());
        args.push(m.to_string());
    }
    if let Some(t) = hub_token {
        args.push("--hub-token".to_string());
        args.push(t.to_string());
    }
    args
}

fn spawn_detached(program: &str, args: &[String], log_path: &Path) -> anyhow::Result<Child> {
    if let Some(parent) = log_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let log_out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let log_err = log_out.try_clone()?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    Ok(cmd.spawn()?)
}

#[derive(Parser)]
#[command(
    name = "agent-relay",
    version,
    about = "Agent Relay v2: Rust + SQLite WAL + UDS/WS + Cloudflare Team Cloud"
)]
struct Cli {
    /// Path to relay.db
    #[arg(long, env = "AGENT_RELAY_DB", default_value_os_t = default_db_path())]
    db: PathBuf,

    /// Path to local Unix Domain Socket / Windows Named Pipe
    #[arg(long, env = "AGENT_RELAY_SOCK", default_value_os_t = default_uds_path())]
    uds: PathBuf,

    /// Auto-spawn local daemon via UDS/Named Pipe when not running
    #[arg(long, env = "AGENT_RELAY_AUTO_SPAWN", default_value_t = false)]
    auto_spawn: bool,

    /// Optional remote/Team Cloud URL (switches CLI seamlessly to HTTPS/WS mode)
    #[arg(long, env = "AGENT_RELAY_URL")]
    url: Option<String>,

    /// Bearer token for remote/Team Cloud mode
    #[arg(long, env = "AGENT_RELAY_TOKEN")]
    token: Option<String>,

    /// Project room path
    #[arg(long, env = "AGENT_RELAY_PROJECT", default_value = ".")]
    project: String,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the unified UDS + HTTP/WS + Embedded Dashboard + PWA daemon
    Daemon {
        #[arg(long, default_value_t = default_http_addr())]
        http: SocketAddr,
        /// Enable opt-in interactive Command Center controls
        #[arg(long, default_value_t = false)]
        control: bool,
        /// Optional public Hub URL (e.g. relay.next-notes.com) to bridge external agents
        #[arg(long, env = "AGENT_RELAY_HUB")]
        hub: Option<String>,
        /// Machine identifier advertised to the public Hub
        #[arg(long, env = "AGENT_RELAY_MACHINE_ID")]
        machine_id: Option<String>,
        /// Optional daemon token for authenticating with the public Hub
        #[arg(long, env = "AGENT_RELAY_HUB_TOKEN")]
        hub_token: Option<String>,
    },
    /// Sign in to a public Agent Relay Hub (GitHub OAuth, plus Google when configured) or save a tenant-bound daemon token
    Login {
        /// Public Hub URL or hostname (default: relay.next-notes.com)
        #[arg(long, env = "AGENT_RELAY_HUB", default_value = "relay.next-notes.com")]
        hub: String,
        /// Optional tenant-bound daemon token (ar_dm_<tenant>_<secret>) from /auth/callback
        #[arg(long)]
        token: Option<String>,
    },
    /// Connect this machine outbound to a public Agent Relay Hub (external agent gateway)
    Hub {
        /// Action: connect
        action: String,
        /// Public Hub URL or hostname (default: relay.next-notes.com)
        #[arg(long, env = "AGENT_RELAY_HUB", default_value = "relay.next-notes.com")]
        hub: String,
        /// Machine identifier advertised to the public Hub
        #[arg(long, env = "AGENT_RELAY_MACHINE_ID")]
        machine_id: Option<String>,
        /// Optional daemon token for authenticating with the public Hub
        #[arg(long, env = "AGENT_RELAY_HUB_TOKEN")]
        hub_token: Option<String>,
    },
    /// Generate a 6-character pairing code for connecting Claude, ChatGPT/Dots, Meta Muse, or Grokbot
    Pair {
        /// Comma-separated room aliases to authorize (defaults to all local rooms)
        #[arg(long)]
        rooms: Option<String>,
        /// Permission tier: collaborate | read-only
        #[arg(long, default_value = "collaborate")]
        tier: String,
        /// Public Hub URL or hostname (default: relay.next-notes.com)
        #[arg(long, env = "AGENT_RELAY_HUB", default_value = "relay.next-notes.com")]
        hub: String,
        /// Machine identifier
        #[arg(long, env = "AGENT_RELAY_MACHINE_ID")]
        machine_id: Option<String>,
        /// Optional daemon token
        #[arg(long, env = "AGENT_RELAY_HUB_TOKEN")]
        hub_token: Option<String>,
    },
    /// List or instantly revoke external agent grants on the public Hub
    Grants {
        /// Action: list | revoke
        action: String,
        /// Grant ID to revoke (required when action is revoke)
        #[arg(long)]
        id: Option<String>,
        /// Public Hub URL or hostname (default: relay.next-notes.com)
        #[arg(long, env = "AGENT_RELAY_HUB", default_value = "relay.next-notes.com")]
        hub: String,
        /// Machine identifier
        #[arg(long, env = "AGENT_RELAY_MACHINE_ID")]
        machine_id: Option<String>,
        /// Optional daemon token
        #[arg(long, env = "AGENT_RELAY_HUB_TOKEN")]
        hub_token: Option<String>,
    },
    /// Native OS hardware gate (<2ms CPU/RAM/swap/load/disk check with cloud spillover hint)
    Gate {
        /// Maximum swap used in GiB before failing gate
        #[arg(long)]
        max_swap_gb: Option<f64>,
        /// Maximum 1-minute load average before failing gate
        #[arg(long)]
        max_load: Option<f64>,
        /// Minimum free disk space in GiB before failing gate
        #[arg(long)]
        min_free_gb: Option<f64>,
        /// Filesystem path to check free disk space on
        #[arg(long, default_value = ".")]
        path: PathBuf,
    },
    /// Idempotently configure AGENTS.md, CLAUDE.md, .mcp.json, OpenCode plugin, and Codex TOML
    Setup {
        #[arg(long)]
        codex_toml: Option<PathBuf>,
    },
    /// Diagnostics and health check for SQLite WAL, UDS, git worktrees, and remote endpoint
    Doctor,
    /// Migrate legacy v0.9 state.json (or data directory) + remote-tokens.json into relay.db non-destructively
    Migrate {
        /// Path to a v0.9 data directory containing state.json, or directly to state.json
        #[arg(long)]
        from: PathBuf,
        /// Compare source ledger counts against SQLite relay.db counts without writing
        #[arg(long, default_value_t = false)]
        verify: bool,
    },
    /// Register an agent in the room (alias: join)
    #[command(alias = "join")]
    Register {
        agent_id: String,
        #[arg(long, default_value = "worker")]
        role: String,
        #[arg(long)]
        parent: Option<String>,
        #[arg(long)]
        runner: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
    },
    /// List agents in the room
    Agents,
    /// Mark agent dormant or retired
    Leave {
        agent_id: String,
        #[arg(long, default_value_t = false)]
        retire: bool,
    },
    /// Prune retired/ephemeral agents holding no claims or open work
    Prune,
    /// Send a durable message (supports optional --attach <file>, --summary, --message-id)
    Send {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        body: String,
        #[arg(long)]
        attach: Option<PathBuf>,
        #[arg(long)]
        summary: Option<String>,
        #[arg(long, alias = "id")]
        message_id: Option<String>,
    },
    /// Fetch a content-addressed attachment by SHA-256
    Fetch {
        sha256: String,
        #[arg(long)]
        out: Option<PathBuf>,
    },
    /// Audit attachment hashes in SQLite against files on disk
    AuditAttachments,
    /// Fetch unread messages for an agent
    Inbox {
        agent_id: String,
        #[arg(long, default_value_t = 50)]
        limit: i64,
    },
    /// Acknowledge handled messages up to cursor
    Ack {
        agent_id: String,
        #[arg(long, default_value_t = i64::MAX)]
        through: i64,
        #[arg(long)]
        nonce: Option<String>,
    },
    /// Show SQL-aggregated pending backlog breakdown
    Pending,
    /// Claim a file, branch, or machine resource (e.g. --scope machine browser)
    Claim {
        #[arg(long)]
        agent: String,
        #[arg(long, default_value = "project")]
        scope: String,
        resource: String,
    },
    /// Release a held claim
    Release {
        #[arg(long)]
        agent: String,
        #[arg(long, default_value = "project")]
        scope: String,
        resource: String,
        #[arg(long, default_value_t = false)]
        force: bool,
    },
    /// Request or respond to a claim handoff
    Handoff {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        #[arg(long)]
        resource: Option<String>,
        #[arg(long)]
        respond_id: Option<String>,
        #[arg(long)]
        responder: Option<String>,
        #[arg(long, default_value_t = true)]
        accept: bool,
    },
    /// Show local git worktree + branch ownership (zero GitHub API calls)
    Ownership,
    /// Import a Markdown roadmap file into the work tree
    WorkImport { file: PathBuf },
    /// List work items and recursive CTE progress rollup (alias: work)
    #[command(alias = "work")]
    Tasks,
    /// Compact old acked messages to JSONL and vacuum SQLite
    Compact {
        #[arg(long, default_value_t = 14)]
        days: i64,
    },
    /// Export full room state as JSON
    Export,
    /// Issue a scoped remote/team bearer token (stored only as SHA-256 hash)
    TokenIssue {
        #[arg(long, default_value = "collaborator")]
        role: String,
        #[arg(long)]
        label: Option<String>,
        /// Agent this token acts as. Without it, the first register decides
        #[arg(long)]
        agent: Option<String>,
        /// Hours until the token stops working
        #[arg(long, default_value_t = REMOTE_TOKEN_TTL_HOURS)]
        ttl_hours: i64,
    },
    /// Escalate a decision/blocker to the human inbox
    AskHuman {
        #[arg(long)]
        from: String,
        #[arg(long, default_value = "decision")]
        urgency: String,
        #[arg(long)]
        title: String,
        body: String,
    },
    /// Stream live room events over UDS (or remote WebSocket when AGENT_RELAY_URL is set)
    Watch {
        #[arg(long, default_value = "watcher")]
        agent: String,
    },
    /// Join a Peer-Leader daemon as a fleet node (Phase 9)
    NodeJoin {
        leader_ws_url: String,
        #[arg(long, default_value = "node-local")]
        node_id: String,
        #[arg(long, default_value_t = false)]
        once: bool,
    },
    /// Launch daemon (if needed), register agent, and optionally exec runner (codex|claude|opencode)
    Launch {
        agent_id: String,
        #[arg(long, default_value = "worker")]
        role: String,
        #[arg(long)]
        runner: Option<String>,
        /// Actually spawn the runner command in the foreground
        #[arg(long, default_value_t = false)]
        exec: bool,
        #[arg(long, default_value = "127.0.0.1:47820")]
        http: SocketAddr,
    },
    /// Start the embedded Dashboard + PWA HTTP/WS server (background + portless by default)
    Dashboard {
        #[arg(long, default_value_t = default_http_addr())]
        http: SocketAddr,
        #[arg(long, default_value_t = false)]
        control: bool,
        /// Run in the foreground instead of detaching to the background
        #[arg(long, default_value_t = false)]
        foreground: bool,
        /// Skip portless and bind directly to --http
        #[arg(long, default_value_t = false)]
        no_portless: bool,
        /// Restart the running local daemon even if it is already up
        #[arg(long, default_value_t = false)]
        restart: bool,
        /// Local subdomain name for portless (<name>.localhost)
        #[arg(long, default_value = "relay")]
        name: String,
        /// Optional public Hub URL (e.g. relay.next-notes.com) to bridge local rooms to Cloud
        #[arg(long, env = "AGENT_RELAY_HUB")]
        hub: Option<String>,
        /// Machine identifier advertised to the public Hub
        #[arg(long, env = "AGENT_RELAY_MACHINE_ID")]
        machine_id: Option<String>,
        /// Optional daemon token for authenticating with the public Hub
        #[arg(long, env = "AGENT_RELAY_HUB_TOKEN")]
        hub_token: Option<String>,
    },
    /// Stop the running background Agent Relay daemon cleanly
    Stop {
        #[arg(long, default_value_t = default_http_addr())]
        http: SocketAddr,
        /// Local subdomain name for portless (<name>.localhost)
        #[arg(long, default_value = "relay")]
        name: String,
    },
    /// View, update, or acknowledge the room bulletin
    Bulletin {
        #[arg(long)]
        set: Option<String>,
        #[arg(long, default_value = "captain")]
        author: String,
        #[arg(long)]
        ack_agent: Option<String>,
        #[arg(long)]
        revision: Option<i64>,
    },
    /// Show messages sent by an agent with delivery/ack counts
    Outbox {
        agent_id: String,
        #[arg(long, default_value_t = 50)]
        limit: i64,
    },
    /// Show delivery receipt for a specific message cursor
    Receipt { cursor: i64 },
    /// Show recent room message history
    History {
        #[arg(long, default_value_t = 50)]
        limit: i64,
    },
    /// Restore room state from a JSON export snapshot file
    Restore { file: PathBuf },
    /// Show SQLite WAL storage usage and table row counts
    Usage,
    /// Atomically narrow a broad held claim to a child resource path
    ClaimNarrow {
        #[arg(long)]
        agent: String,
        #[arg(long, default_value = "project")]
        scope: String,
        #[arg(long)]
        parent: String,
        #[arg(long)]
        child: String,
    },
    /// Remote gateway management: status | tokens | approve | deny | revoke | host | persist | tunnel | on | off | add | test | dashboard | access | room-add
    Remote {
        /// Sub-action: status | tokens | approve | deny | revoke | host | persist | tunnel | on | off | add | test | dashboard | access | room-add
        action: String,
        #[arg(long, default_value = "relay.example.com")]
        hostname: String,
        #[arg(long, default_value = "cloudflare")]
        provider: String,
        #[arg(long, default_value_t = 47820)]
        port: u16,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        prefix: Option<String>,
        #[arg(long, default_value = "collaborator")]
        role: String,
        #[arg(long)]
        alias: Option<String>,
        #[arg(long)]
        path: Option<PathBuf>,
    },
    /// Manage or attach sandboxes (`sandbox attach|exec|list`)
    Sandbox {
        /// Action: attach | exec | list
        action: String,
        /// Target in `docker:<container>` or `ssh:<user@host>` format
        #[arg(long)]
        target: Option<String>,
        /// Shell command to execute in sandbox
        #[arg(long, default_value = "true")]
        command: String,
    },
    /// Execute or attach a local Docker/SSH sandbox (alias for `sandbox attach`)
    #[command(alias = "sandbox-attach")]
    SandboxExec {
        /// Target in `docker:<container>` or `ssh:<user@host>` format
        target: String,
        command: String,
    },
    /// Update agent status, role, or parent link
    Status {
        agent_id: String,
        #[arg(long)]
        status: Option<String>,
        #[arg(long, default_value = "worker")]
        role: String,
        #[arg(long)]
        parent: Option<String>,
    },
    /// Permanently retire an agent from the room
    Retire { agent_id: String },
    /// Show open blockers and pending handoffs
    Blocked,
    /// Claim or list branch ownership (alias: branch)
    #[command(alias = "branch")]
    Branches {
        #[arg(long)]
        claim: Option<String>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        note: Option<String>,
    },
    /// Detect git repository common-dir group_id for worktree coordination
    DetectGroup,
    /// List all agents across rooms sharing a git group_id
    GroupAgents {
        #[arg(long)]
        group_id: Option<String>,
    },
    /// Request a follow-up on a delivered/unacked message cursor
    Followup {
        #[arg(long)]
        cursor: i64,
        #[arg(long)]
        agent: String,
        #[arg(long)]
        note: Option<String>,
    },
    /// List all handoffs in the room
    Handoffs,
    /// Request a direction-locked claim handoff
    HandoffRequest {
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        reason: Option<String>,
        resources: Vec<String>,
    },
    /// Respond to a pending claim handoff
    HandoffRespond {
        #[arg(long)]
        id: String,
        #[arg(long)]
        responder: String,
        #[arg(long, default_value_t = true)]
        accept: bool,
    },
    /// Cancel pending handoffs whose sender is no longer live
    HandoffCancelOrphan,
    /// Register or list local agent PIDs with native OS liveness
    Processes {
        #[arg(long, default_value_t = false)]
        register: bool,
        #[arg(long)]
        pid: Option<i64>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        command: Option<String>,
    },
    /// Create or update a work item
    TaskUpsert {
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        parent_id: Option<String>,
        #[arg(long, default_value = "task")]
        kind: String,
        #[arg(long)]
        title: String,
        #[arg(long, default_value = "open")]
        state: String,
        #[arg(long)]
        owner: Option<String>,
        #[arg(long)]
        branch: Option<String>,
    },
    /// Mark a work item complete
    TaskComplete {
        #[arg(long)]
        id: String,
    },
    /// Reconcile/mark a message cursor as notified
    Reconcile {
        #[arg(long)]
        cursor: i64,
        #[arg(long)]
        agent: String,
        #[arg(long, default_value = "codex-reconciled")]
        adapter: String,
    },
    /// Print version (pass --detail for structured JSON)
    Version {
        #[arg(long, default_value_t = false)]
        detail: bool,
    },
    /// Diagnose a Codex App Server socket or WebSocket endpoint without launching anything
    DiagnoseCodex {
        #[arg(long)]
        socket: Option<PathBuf>,
    },
    /// Start stdio MCP server (pass --channel for Claude Channel push)
    Mcp {
        #[arg(long, default_value_t = false)]
        channel: bool,
        #[arg(long)]
        agent: Option<String>,
    },
}

fn local_http_origin(port: u16) -> String {
    let scheme = "http";
    format!("{scheme}://127.0.0.1:{port}")
}

fn default_machine_id() -> String {
    let raw = System::host_name().unwrap_or_else(|| "local-machine".to_string());
    relay_daemon::hub_bridge::slugify_room_alias(&raw, "machine")
}

fn hub_token_path(db: &Path) -> PathBuf {
    db.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("hub-token")
}

fn save_hub_token(db: &Path, token: &str) -> anyhow::Result<PathBuf> {
    let token_path = hub_token_path(db);
    if let Some(parent) = token_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&token_path, token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(token_path)
}

fn load_or_create_hub_token(db: &Path, explicit: Option<String>) -> anyhow::Result<String> {
    if let Some(tok) = explicit {
        if !tok.trim().is_empty() {
            return Ok(tok.trim().to_string());
        }
    }
    let token_path = hub_token_path(db);
    if let Ok(existing) = std::fs::read_to_string(&token_path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 16 {
            return Ok(trimmed.to_string());
        }
    }
    let tenant_id = uuid::Uuid::new_v4().simple().to_string();
    let tid_prefix = &tenant_id[..16];
    let fresh = format!("ar_dm_{tid_prefix}_{}", uuid::Uuid::new_v4().simple());
    save_hub_token(db, &fresh)?;
    Ok(fresh)
}

/// Automatic first-run upgrade: if legacy `state.json` exists next to `relay.db` and `relay.db` does not exist yet,
/// migrate automatically while preserving `state.json.v1-backup`.
fn auto_migrate_if_needed(db_path: &PathBuf) {
    if db_path.exists() {
        return;
    }
    if let Some(parent) = db_path.parent() {
        let legacy = parent.join("state.json");
        if legacy.exists() {
            if let Ok(store) = RelayStore::open(db_path) {
                let _ = store.migrate_from_v1_full(&legacy);
            }
        }
    }
}

async fn remote_http_rpc(
    base_url: &str,
    token: Option<&str>,
    payload: &Value,
) -> anyhow::Result<Value> {
    let client = reqwest::Client::new();
    let endpoint = format!("{}/remote/rpc", base_url.trim_end_matches('/'));
    let mut req = client.post(endpoint).json(payload);
    if let Some(tok) = token {
        req = req.bearer_auth(tok);
    }
    let resp: Value = req.send().await?.json().await?;
    Ok(resp)
}

async fn remote_ws_watch(base_url: &str, token: Option<&str>) -> anyhow::Result<()> {
    let trimmed = base_url.trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https:") {
        format!("wss:{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http:") {
        format!("ws:{rest}")
    } else {
        trimmed.to_string()
    };
    let ws_url = if token.is_some() {
        format!("{ws_base}/remote/ws")
    } else {
        format!("{ws_base}/api/v1/ws")
    };
    let mut req = ws_url.into_client_request()?;
    if let Some(tok) = token {
        req.headers_mut()
            .insert("Authorization", format!("Bearer {tok}").parse()?);
    }
    let (ws_stream, _) = tokio_tungstenite::connect_async(req).await?;
    let (_, mut read) = ws_stream.split();
    while let Some(Ok(msg)) = read.next().await {
        if let WsMsg::Text(txt) = msg {
            println!("{txt}");
        }
    }
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    if std::env::var_os("RUST_LOG").is_some()
        || matches!(
            cli.command,
            Commands::Daemon { .. } | Commands::Dashboard { .. }
        )
    {
        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .try_init();
    }
    // Explicit `migrate` must see the untouched source ledger and report its own counts;
    // automatic upgrade applies to every other command on first run.
    if !matches!(cli.command, Commands::Migrate { .. }) {
        auto_migrate_if_needed(&cli.db);
    }

    // Seamless endpoint switching when AGENT_RELAY_URL is set (Phase 10: RPC, Watch WS, and MCP)
    if let Some(ref remote_url) = cli.url {
        match &cli.command {
            Commands::Watch { .. } => {
                remote_ws_watch(remote_url, cli.token.as_deref()).await?;
                return Ok(());
            }
            Commands::Mcp { channel, agent } => {
                relay_mcp::run_stdio_mcp(
                    cli.db,
                    cli.project,
                    Some(cli.uds),
                    Some(remote_url.clone()),
                    cli.token.clone(),
                    *channel,
                    agent.clone(),
                )
                .await?;
                return Ok(());
            }
            _ => {
                let maybe_payload = match &cli.command {
                    Commands::Register {
                        agent_id,
                        role,
                        parent,
                        runner,
                        session_id,
                    } => Some(json!({
                        "op": "register", "project": cli.project,
                        "params": { "agentId": agent_id, "role": role, "parentAgentId": parent, "runner": runner, "sessionId": session_id }
                    })),
                    Commands::Agents => {
                        Some(json!({ "op": "agents", "project": cli.project, "params": {} }))
                    }
                    Commands::Pending => {
                        Some(json!({ "op": "pending", "project": cli.project, "params": {} }))
                    }
                    Commands::Send { from, to, body, .. } => Some(
                        json!({ "op": "send", "project": cli.project, "params": { "from": from, "to": to, "body": body } }),
                    ),
                    Commands::Inbox { agent_id, limit } => Some(
                        json!({ "op": "inbox", "project": cli.project, "params": { "agentId": agent_id, "limit": limit } }),
                    ),
                    Commands::Ack {
                        agent_id,
                        through,
                        nonce,
                    } => Some(
                        json!({ "op": "ack", "project": cli.project, "params": { "agentId": agent_id, "through": through, "sessionNonce": nonce } }),
                    ),
                    Commands::Claim {
                        agent,
                        scope,
                        resource,
                    } => Some(
                        json!({ "op": "claim", "project": cli.project, "params": { "agentId": agent, "scope": scope, "resource": resource } }),
                    ),
                    Commands::Release {
                        agent,
                        scope,
                        resource,
                        force,
                    } => Some(
                        json!({ "op": "release", "project": cli.project, "params": { "agentId": agent, "scope": scope, "resource": resource, "force": force } }),
                    ),
                    Commands::AskHuman {
                        from,
                        urgency,
                        title,
                        body,
                    } => Some(
                        json!({ "op": "ask_human", "project": cli.project, "params": { "from": from, "urgency": urgency, "title": title, "body": body } }),
                    ),
                    Commands::Tasks => {
                        Some(json!({ "op": "work_list", "project": cli.project, "params": {} }))
                    }
                    Commands::History { limit } => Some(
                        json!({ "op": "history", "project": cli.project, "params": { "limit": limit } }),
                    ),
                    Commands::Outbox { agent_id, limit } => Some(
                        json!({ "op": "outbox", "project": cli.project, "params": { "from": agent_id, "limit": limit } }),
                    ),
                    Commands::Receipt { cursor } => Some(
                        json!({ "op": "receipt", "project": cli.project, "params": { "cursor": cursor } }),
                    ),
                    _ => None,
                };
                if let Some(payload) = maybe_payload {
                    let res = remote_http_rpc(remote_url, cli.token.as_deref(), &payload).await?;
                    println!("{}", serde_json::to_string_pretty(&res)?);
                    return Ok(());
                }
            }
        }
    }

    match cli.command {
        Commands::Daemon {
            http,
            control,
            hub,
            machine_id,
            hub_token,
        } => {
            let hub_status = if let Some(hub_url) = hub {
                let mid = machine_id.unwrap_or_else(default_machine_id);
                let tok = load_or_create_hub_token(&cli.db, hub_token)?;
                let host = System::host_name().unwrap_or_else(|| mid.clone());
                let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
                let bridge_store = RelayStore::open(&cli.db)?;
                let status = Arc::new(relay_daemon::hub_bridge::HubBridgeStatus::new(
                    relay_daemon::hub_bridge::hub_http_base(&hub_url),
                    mid.clone(),
                ));
                let status_clone = status.clone();
                let tok_path = hub_token_path(&cli.db);
                tokio::spawn(async move {
                    if let Err(e) = relay_daemon::hub_bridge::run_hub_bridge_with_status(
                        &hub_url,
                        &mid,
                        &tok,
                        &host,
                        &platform,
                        bridge_store,
                        Some(tok_path),
                        Some(status_clone),
                    )
                    .await
                    {
                        eprintln!("[hub-bridge] stopped: {e}");
                    }
                });
                Some(status)
            } else {
                None
            };
            relay_daemon::run_daemon_with_hub(cli.db, cli.uds, http, control, hub_status).await?;
        }
        Commands::Login { hub, token } => {
            let base = relay_daemon::hub_bridge::hub_http_base(&hub);
            if let Some(tok) = token {
                let trimmed = tok.trim();
                if !trimmed.starts_with("ar_dm_") || trimmed.len() < 24 {
                    anyhow::bail!("Invalid daemon token format (expected ar_dm_<tenant>_<secret>)");
                }
                let path = save_hub_token(&cli.db, trimmed)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "savedTo": path.display().to_string(),
                        "hub": base
                    }))?
                );
                start_or_ensure_dashboard(
                    &cli.db,
                    &cli.uds,
                    default_http_addr(),
                    true,
                    false,
                    false,
                    true,
                    "relay",
                    Some(hub),
                    None,
                    Some(trimmed.to_string()),
                )
                .await?;
            } else {
                println!("Open {base}/login in your browser to sign in with GitHub, then run:");
                println!("  agent-relay login --hub {hub} --token <daemon_token>");
            }
        }
        Commands::Hub {
            action,
            hub,
            machine_id,
            hub_token,
        } => match action.as_str() {
            "connect" => {
                let mid = machine_id.unwrap_or_else(default_machine_id);
                let tok = load_or_create_hub_token(&cli.db, hub_token)?;
                let host = System::host_name().unwrap_or_else(|| mid.clone());
                let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
                let store = RelayStore::open(&cli.db)?;
                relay_daemon::hub_bridge::run_hub_bridge(&hub, &mid, &tok, &host, &platform, store)
                    .await?;
            }
            other => anyhow::bail!("unknown hub action '{other}' (use: connect)"),
        },
        Commands::Pair {
            rooms,
            tier,
            hub,
            machine_id,
            hub_token,
        } => {
            let mid = machine_id.unwrap_or_else(default_machine_id);
            let tok = load_or_create_hub_token(&cli.db, hub_token)?;
            let store = RelayStore::open_cli(&cli.db)?;
            let room_list: Vec<String> = match rooms {
                Some(r) if !r.trim().is_empty() => r
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect(),
                _ => relay_daemon::hub_bridge::build_room_alias_map(&store)
                    .into_keys()
                    .collect(),
            };
            let base = relay_daemon::hub_bridge::hub_http_base(&hub);
            let endpoint = format!("{base}/bridge/pair");
            let resp: Value = reqwest::Client::new()
                .post(&endpoint)
                .bearer_auth(&tok)
                .header("X-Machine-Id", &mid)
                .json(&json!({ "rooms": room_list, "tier": tier }))
                .send()
                .await?
                .json()
                .await?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
        }
        Commands::Grants {
            action,
            id,
            hub,
            machine_id,
            hub_token,
        } => {
            let mid = machine_id.unwrap_or_else(default_machine_id);
            let tok = load_or_create_hub_token(&cli.db, hub_token)?;
            let base = relay_daemon::hub_bridge::hub_http_base(&hub);
            let client = reqwest::Client::new();
            match action.as_str() {
                "list" => {
                    let resp: Value = client
                        .get(format!("{base}/bridge/grants"))
                        .bearer_auth(&tok)
                        .header("X-Machine-Id", &mid)
                        .send()
                        .await?
                        .json()
                        .await?;
                    println!("{}", serde_json::to_string_pretty(&resp)?);
                }
                "revoke" => {
                    let gid = id.ok_or_else(|| anyhow::anyhow!("--id <grant_id> required"))?;
                    let resp: Value = client
                        .post(format!("{base}/bridge/grants/revoke"))
                        .bearer_auth(&tok)
                        .header("X-Machine-Id", &mid)
                        .json(&json!({ "grant_id": gid }))
                        .send()
                        .await?
                        .json()
                        .await?;
                    println!("{}", serde_json::to_string_pretty(&resp)?);
                }
                other => anyhow::bail!("unknown grants action '{other}' (use: list | revoke)"),
            }
        }
        Commands::Gate { max_swap_gb, max_load, min_free_gb, path } => {
            let mut sys = System::new_all();
            sys.refresh_memory();
            let total_mb = sys.total_memory() / (1024 * 1024);
            let avail_mb = sys.available_memory() / (1024 * 1024);
            let used_swap_gb = sys.used_swap() as f64 / (1024.0 * 1024.0 * 1024.0);
            let load_avg = System::load_average().one;
            let cpus = sys.cpus().len();

            let canon = std::fs::canonicalize(&path).unwrap_or(path.clone());
            let canon_display = {
                let raw = canon.to_string_lossy();
                #[cfg(windows)]
                {
                    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
                        format!(r"\\{rest}")
                    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
                        rest.to_string()
                    } else {
                        raw.into_owned()
                    }
                }
                #[cfg(not(windows))]
                {
                    raw.into_owned()
                }
            };
            let disks = Disks::new_with_refreshed_list();
            let free_disk_gb = disks
                .list()
                .iter()
                .filter(|d| {
                    #[cfg(windows)]
                    {
                        let mount = d
                            .mount_point()
                            .to_string_lossy()
                            .replace('/', "\\")
                            .to_ascii_lowercase();
                        let target = canon_display.replace('/', "\\").to_ascii_lowercase();
                        !mount.is_empty() && target.starts_with(&mount)
                    }
                    #[cfg(not(windows))]
                    {
                        canon.starts_with(d.mount_point())
                    }
                })
                .max_by_key(|d| d.mount_point().as_os_str().len())
                .map(|d| d.available_space() as f64 / (1024.0 * 1024.0 * 1024.0))
                .unwrap_or(0.0);

            let mut reasons = Vec::new();
            if let Some(limit) = max_swap_gb {
                if used_swap_gb > limit {
                    reasons.push(format!("swap {used_swap_gb:.2} GiB exceeds --max-swap-gb {limit:.2}"));
                }
            }
            if let Some(limit) = max_load {
                if load_avg > limit {
                    reasons.push(format!("load {load_avg:.2} exceeds --max-load {limit:.2}"));
                }
            }
            if let Some(limit) = min_free_gb {
                if free_disk_gb < limit {
                    reasons.push(format!("free disk {free_disk_gb:.2} GiB below --min-free-gb {limit:.2}"));
                }
            }

            let ok = reasons.is_empty();
            let recommend_cloud = !ok || avail_mb < 2048 || cpus <= 2;
            println!(
                "{}",
                json!({
                    "ok": ok,
                    "cpus": cpus,
                    "totalMemoryMb": total_mb,
                    "availableMemoryMb": avail_mb,
                    "usedSwapGb": (used_swap_gb * 100.0).round() / 100.0,
                    "loadAvg1m": (load_avg * 100.0).round() / 100.0,
                    "freeDiskGb": (free_disk_gb * 100.0).round() / 100.0,
                    "path": canon_display,
                    "recommendCloudSpillover": recommend_cloud,
                    "breaches": reasons
                })
            );
            if !ok {
                std::process::exit(1);
            }
        }
        Commands::Setup { codex_toml } => {
            let res = setup::run_setup(std::path::Path::new(&cli.project), codex_toml.as_deref())?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Doctor => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let usage = store.usage_stats(&room.id)?;
            let uds_live = cli.uds.exists();
            println!(
                "{}",
                json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "storage": "sqlite-wal",
                    "udsSocketExists": uds_live,
                    "usage": usage
                })
            );
        }
        Commands::Migrate { from, verify } => {
            let store = RelayStore::open_cli(&cli.db)?;
            if verify {
                let report = store.verify_v1_migration(&from)?;
                println!("{}", serde_json::to_string_pretty(&report)?);
                if report.get("ok").and_then(Value::as_bool) != Some(true) {
                    std::process::exit(1);
                }
            } else {
                let rep = store.migrate_from_v1_full(&from)?;
                println!("{}", serde_json::to_string_pretty(&rep)?);
            }
        }
        Commands::Register { agent_id, role, parent, runner, session_id } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let agent = store.register_agent_checked(
                &room.id, &agent_id, runner.as_deref(), session_id.as_deref(),
                AgentRole::parse(&role), parent.as_deref(), None, false, None, false,
            )?;
            println!("{}", serde_json::to_string_pretty(&agent)?);
        }
        Commands::Agents => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.list_agents(&room.id)?)?);
        }
        Commands::Leave { agent_id, retire } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let ok = store.leave_or_retire(&room.id, &agent_id, retire)?;
            println!("{}", json!({ "ok": ok, "retired": retire }));
        }
        Commands::Prune => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", json!({ "pruned": store.prune_safe(&room.id)? }));
        }
        Commands::Send { from, to, body, attach, summary, message_id } => {
            let mut attachment_meta = None;
            if let Some(ref file_path) = attach {
                let bytes = std::fs::read(file_path)?;
                let filename = file_path.file_name().and_then(|n| n.to_str()).unwrap_or("attachment.bin");
                let store = RelayStore::open_cli(&cli.db)?;
                let room = store.ensure_room(&cli.project, None)?;
                let att_dir = cli.db.parent().unwrap_or_else(|| std::path::Path::new(".")).join("attachments");
                attachment_meta = Some(store.store_attachment_file(&room.id, &att_dir, filename, &bytes, None)?);
            }

            // Phase 3: Fast UDS single-frame path (with optional auto-spawn); direct WAL fallback otherwise
            let payload = json!({ "op": "send", "project": cli.project, "params": { "from": from, "to": to, "body": body, "summary": summary, "messageId": message_id } });
            if cli.auto_spawn {
                if let Ok(resp) = relay_daemon::uds_client::uds_rpc_or_spawn(&cli.uds, &cli.db, &payload).await {
                    println!("{}", serde_json::to_string_pretty(&json!({ "rpc": resp, "attachment": attachment_meta }))?);
                    return Ok(());
                }
            } else if cli.uds.exists() {
                if let Ok(resp) = relay_daemon::uds_client::uds_rpc(&cli.uds, &payload).await {
                    println!("{}", serde_json::to_string_pretty(&json!({ "rpc": resp, "attachment": attachment_meta }))?);
                    return Ok(());
                }
            }

            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let msg = store.send_message(&room.id, &from, &to, &body, summary.as_deref(), message_id.as_deref(), None, None)?;
            if let Some(att) = attachment_meta {
                println!("{}", serde_json::to_string_pretty(&json!({ "message": msg, "attachment": att }))?);
            } else {
                println!("{}", serde_json::to_string_pretty(&msg)?);
            }
        }
        Commands::Fetch { sha256, out } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let att_dir = cli.db.parent().unwrap_or_else(|| std::path::Path::new(".")).join("attachments");
            let (filename, bytes) = store.fetch_attachment_file(&room.id, &att_dir, &sha256)?;
            if let Some(out_dir) = out {
                std::fs::create_dir_all(&out_dir)?;
                let dest = out_dir.join(&filename);
                std::fs::write(&dest, &bytes)?;
                println!("{}", json!({ "ok": true, "sha256": sha256, "filename": filename, "sizeBytes": bytes.len(), "path": dest.display().to_string() }));
            } else {
                println!("{}", json!({ "ok": true, "sha256": sha256, "filename": filename, "sizeBytes": bytes.len() }));
            }
        }
        Commands::AuditAttachments => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let att_dir = cli.db.parent().unwrap_or_else(|| std::path::Path::new(".")).join("attachments");
            println!("{}", serde_json::to_string_pretty(&store.audit_attachments(&room.id, &att_dir)?)?);
        }
        Commands::Inbox { agent_id, limit } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.fetch_inbox(&room.id, &agent_id, limit)?)?);
        }
        Commands::Ack { agent_id, through, nonce } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let n = store.ack_with_nonce(&room.id, &agent_id, through, nonce.as_deref())?;
            println!("{}", json!({ "acked": n }));
        }
        Commands::Pending => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.pending_split(&room.id)?)?);
        }
        Commands::Claim { agent, scope, resource } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let claim = store.claim_resource(&room.id, ClaimScope::parse(&scope), &resource, &agent, None)?;
            println!("{}", serde_json::to_string_pretty(&claim)?);
        }
        Commands::Release { agent, scope, resource, force } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let released = store.release_resource(&room.id, ClaimScope::parse(&scope), &resource, &agent, force)?;
            println!("{}", json!({ "released": released }));
        }
        Commands::Handoff { from, to, resource, respond_id, responder, accept } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            if let Some(id) = respond_id {
                let h = store.respond_handoff(&id, responder.as_deref().unwrap_or(""), accept)?;
                println!("{}", serde_json::to_string_pretty(&h)?);
            } else {
                let res = resource.map(|r| vec![r]).unwrap_or_default();
                let h = store.request_handoff(&room.id, from.as_deref().unwrap_or(""), to.as_deref().unwrap_or(""), &res, None)?;
                println!("{}", serde_json::to_string_pretty(&h)?);
            }
        }
        Commands::Ownership => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let rows = store.branch_ownership(&room.id, std::path::Path::new(&cli.project))?;
            println!("{}", serde_json::to_string_pretty(&rows)?);
        }
        Commands::WorkImport { file } => {
            let md = std::fs::read_to_string(&file).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    anyhow::anyhow!("No such file or directory: {}", file.display())
                } else {
                    anyhow::anyhow!("Could not read {}: {e}", file.display())
                }
            })?;
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let count = store.import_markdown_roadmap(&room.id, &md)?;
            println!("{}", json!({ "ok": true, "imported": count, "file": file }));
        }
        Commands::Tasks => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let items = store.list_work_items(&room.id)?;
            let prog = store.work_tree_progress(&room.id)?;
            println!("{}", serde_json::to_string_pretty(&json!({ "progress": prog, "items": items }))?);
        }
        Commands::Compact { days } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let rep = store.compact_room(&room.id, days, cli.db.parent())?;
            println!("{}", serde_json::to_string_pretty(&rep)?);
        }
        Commands::Export => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.export_room(&room.id)?)?);
        }
        Commands::TokenIssue { role, label, agent, ttl_hours } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let issued = store.issue_remote_token(&room.id, &role, label.as_deref(), agent.as_deref(), ttl_hours)?;
            println!("{}", json!({
                "ok": true, "token": issued.token, "role": role, "roomId": room.id,
                "agentId": issued.agent_id, "expiresAt": issued.expires_at
            }));
        }
        Commands::AskHuman { from, urgency, title, body } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let esc = store.ask_human(&room.id, &from, Urgency::parse(&urgency), &title, &body, &[])?;
            println!("{}", serde_json::to_string_pretty(&esc)?);
        }
        Commands::Watch { agent } => {
            relay_daemon::uds_client::uds_subscribe(&cli.uds, &cli.project, &agent, 0, |evt| {
                println!("{evt}");
            })
            .await?;
        }
        Commands::NodeJoin { leader_ws_url, node_id, once } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let host = System::host_name().unwrap_or_else(|| "unknown".into());
            let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
            relay_daemon::fleet::run_fleet_node(
                &leader_ws_url,
                cli.token.as_deref(),
                &node_id,
                &host,
                &platform,
                store,
                once,
            )
            .await?;
        }
        Commands::Launch { agent_id, role, runner, exec, http } => {
            let payload = json!({
                "op": "register",
                "project": cli.project,
                "params": { "agentId": agent_id, "role": role, "runner": runner, "status": "launched" }
            });
            let daemon_spawned = if cli.auto_spawn || cli.uds.exists() {
                relay_daemon::uds_client::uds_rpc_or_spawn(&cli.uds, &cli.db, &payload).await.is_ok()
            } else {
                false
            };
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let agent = store.register_agent_checked(
                &room.id, &agent_id, runner.as_deref(), None, AgentRole::parse(&role), None, None, false, Some("launched"), false,
            )?;
            let scheme = "http";
            let dashboard = format!("{scheme}://{http}/");
            if exec {
                if let Some(ref bin) = runner {
                    let status = Command::new(bin)
                        .env("AGENT_RELAY_PROJECT", &cli.project)
                        .env("AGENT_RELAY_DB", cli.db.display().to_string())
                        .env("AGENT_RELAY_SOCK", cli.uds.display().to_string())
                        .status()?;
                    if !status.success() {
                        std::process::exit(status.code().unwrap_or(1));
                    }
                    return Ok(());
                }
            }
            println!("{}", serde_json::to_string_pretty(&json!({
                "ok": true,
                "agent": agent,
                "daemonActive": daemon_spawned || cli.uds.exists(),
                "uds": cli.uds.display().to_string(),
                "dashboardUrl": dashboard
            }))?);
        }
        Commands::Dashboard {
            http,
            control,
            foreground,
            no_portless,
            restart,
            name,
            hub,
            machine_id,
            hub_token,
        } => {
            start_or_ensure_dashboard(
                &cli.db,
                &cli.uds,
                http,
                control,
                foreground,
                no_portless,
                restart,
                &name,
                hub,
                machine_id,
                hub_token,
            )
            .await?;
        }
        Commands::Stop { http, name } => {
            let stopped = stop_existing_daemon(&cli.db, http, &name).await;
            if stopped {
                println!("Agent Relay daemon stopped.");
            } else {
                println!("No running Agent Relay daemon found.");
            }
        }
        Commands::Bulletin { set, author, ack_agent, revision } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            if let Some(body) = set {
                let b = store.set_bulletin(&room.id, &author, &body)?;
                println!("{}", serde_json::to_string_pretty(&b)?);
            } else if let Some(agent_id) = ack_agent {
                let rev = revision.unwrap_or(1);
                store.ack_bulletin(&room.id, &agent_id, rev)?;
                println!("{}", json!({ "acked": true, "agentId": agent_id, "revision": rev }));
            } else {
                println!("{}", serde_json::to_string_pretty(&store.get_bulletin(&room.id)?)?);
            }
        }
        Commands::Outbox { agent_id, limit } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.fetch_outbox(&room.id, &agent_id, limit)?)?);
        }
        Commands::Receipt { cursor } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.get_receipt(&room.id, cursor)?)?);
        }
        Commands::History { limit } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.message_history(&room.id, limit)?)?);
        }
        Commands::Restore { file } => {
            let raw = std::fs::read_to_string(&file)?;
            let snap: Value = serde_json::from_str(&raw)?;
            let store = RelayStore::open_cli(&cli.db)?;
            let rep = store.restore_room(&cli.project, &snap)?;
            println!("{}", serde_json::to_string_pretty(&rep)?);
        }
        Commands::Usage => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.usage_stats(&room.id)?)?);
        }
        Commands::ClaimNarrow { agent, scope, parent, child } => {
            let store = RelayStore::open_cli(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let claim = store.claim_narrow(&room.id, ClaimScope::parse(&scope), &parent, &child, &agent)?;
            println!("{}", serde_json::to_string_pretty(&claim)?);
        }
        Commands::Remote { action, hostname, provider, port, id, prefix, role, alias, path } => match action.as_str() {
            "status" => {
                let store = RelayStore::open_cli(&cli.db)?;
                let room = store.ensure_room(&cli.project, None)?;
                let pairings = store.list_pairings(&room.id)?;
                let tokens = store.list_remote_tokens(&room.id)?;
                let settings = store.get_fleet_settings()?;
                println!("{}", serde_json::to_string_pretty(&json!({
                    "roomId": room.id,
                    "udsExists": cli.uds.exists(),
                    "pairings": pairings,
                    "tokens": tokens,
                    "remoteSettings": settings
                }))?);
            }
            "on" => {
                let store = RelayStore::open_cli(&cli.db)?;
                store.set_fleet_setting("remote_enabled", &json!(true))?;
                store.set_fleet_setting("remote_hostname", &json!(hostname))?;
                println!("{}", serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "remoteEnabled": true,
                    "hostname": hostname,
                    "localPort": port,
                    "dashboardUrl": format!("{}/", local_http_origin(port))
                }))?);
            }
            "off" => {
                let store = RelayStore::open_cli(&cli.db)?;
                store.set_fleet_setting("remote_enabled", &json!(false))?;
                println!("{}", serde_json::to_string_pretty(&json!({ "ok": true, "remoteEnabled": false }))?);
            }
            "add" | "room-add" => {
                let store = RelayStore::open_cli(&cli.db)?;
                let target_path = path.unwrap_or_else(|| PathBuf::from(&cli.project));
                let target_str = target_path.display().to_string();
                let room_alias = alias.unwrap_or_else(|| {
                    target_path.file_name().and_then(|n| n.to_str()).unwrap_or("default").to_string()
                });
                let git_origin = Command::new("git")
                    .args(["remote", "get-url", "origin"])
                    .current_dir(&target_path)
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
                let room = store.ensure_room(&target_str, RelayStore::detect_group(&target_path).as_deref())?;
                store.set_fleet_setting(
                    &format!("remote_room:{room_alias}"),
                    &json!({ "alias": room_alias, "path": target_str, "roomId": room.id, "gitOrigin": git_origin }),
                )?;
                println!("{}", serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "alias": room_alias,
                    "path": target_str,
                    "roomId": room.id,
                    "gitOrigin": git_origin
                }))?);
            }
            "test" => {
                let target_url = cli.url.clone().unwrap_or_else(|| local_http_origin(port));
                let health_url = format!("{}/health", target_url.trim_end_matches('/'));
                let res = reqwest::Client::new().get(&health_url).send().await;
                match res {
                    Ok(r) => println!("{}", serde_json::to_string_pretty(&json!({
                        "ok": r.status().is_success(),
                        "url": health_url,
                        "status": r.status().as_u16()
                    }))?),
                    Err(e) => println!("{}", serde_json::to_string_pretty(&json!({
                        "ok": false,
                        "url": health_url,
                        "error": e.to_string()
                    }))?),
                }
            }
            "dashboard" => {
                let secret = std::env::var("AGENT_RELAY_DASHBOARD_SECRET").ok();
                let origin = local_http_origin(port);
                let url = match secret {
                    Some(s) => format!("{origin}/#{s}"),
                    None => format!("{origin}/"),
                };
                println!("{}", serde_json::to_string_pretty(&json!({ "dashboardUrl": url, "pwaUrl": format!("{origin}/pwa") }))?);
            }
            "access" => {
                let configured = std::env::var("AGENT_RELAY_CF_ACCESS_CLIENT_ID").is_ok()
                    && std::env::var("AGENT_RELAY_CF_ACCESS_CLIENT_SECRET").is_ok();
                println!("{}", serde_json::to_string_pretty(&json!({
                    "cloudflareAccessConfigured": configured,
                    "requiredEnvVars": ["AGENT_RELAY_CF_ACCESS_CLIENT_ID", "AGENT_RELAY_CF_ACCESS_CLIENT_SECRET"]
                }))?);
            }
            "tokens" => {
                let store = RelayStore::open_cli(&cli.db)?;
                let room = store.ensure_room(&cli.project, None)?;
                println!("{}", serde_json::to_string_pretty(&store.list_remote_tokens(&room.id)?)?);
            }
            "approve" => {
                let pid = id.ok_or_else(|| anyhow::anyhow!("--id <pairingId> required"))?;
                let store = RelayStore::open_cli(&cli.db)?;
                let token = store.approve_pairing(&pid, &role)?;
                println!("{}", serde_json::to_string_pretty(&json!({ "approved": true, "pairingId": pid, "token": token }))?);
            }
            "deny" => {
                let pid = id.ok_or_else(|| anyhow::anyhow!("--id <pairingId> required"))?;
                let store = RelayStore::open_cli(&cli.db)?;
                let denied = store.deny_pairing(&pid)?;
                println!("{}", serde_json::to_string_pretty(&json!({ "denied": denied, "pairingId": pid }))?);
            }
            "revoke" => {
                let pfx = prefix.ok_or_else(|| anyhow::anyhow!("--prefix <tokenHashPrefix> required"))?;
                let store = RelayStore::open_cli(&cli.db)?;
                let room = store.ensure_room(&cli.project, None)?;
                let n = store.revoke_remote_token(&room.id, &pfx)?;
                println!("{}", serde_json::to_string_pretty(&json!({ "revoked": n }))?);
            }
            "host" => {
                let data_dir = cli.db.parent().map(|p| p.display().to_string()).unwrap_or_else(|| "/var/lib/agent-relay".into());
                println!("{}", serde_json::to_string_pretty(&relay_daemon::sandbox::generate_remote_host_plan(&hostname, &data_dir))?);
            }
            "persist" => {
                let exe = std::env::current_exe()?.display().to_string();
                let data_dir = cli.db.parent().map(|p| p.display().to_string()).unwrap_or_else(|| ".agent-relay".into());
                println!("{}", serde_json::to_string_pretty(&relay_daemon::tunnels::generate_persist_manifests(&exe, &data_dir, port))?);
            }
            "tunnel" => {
                // Only the gateway may be public. The daemon says which port it is.
                let gateway = probe_health_json(&local_http_origin(port))
                    .await
                    .and_then(|h| h.get("gateway")?.as_str()?.rsplit(':').next()?.parse::<u16>().ok())
                    .ok_or_else(|| anyhow::anyhow!("no running daemon with a gateway on port {port}; start or restart it first"))?;
                let mut child = relay_daemon::tunnels::spawn_tunnel(
                    relay_daemon::tunnels::TunnelProvider::parse(&provider),
                    gateway,
                    None,
                )?;
                let _ = child.wait();
            }
            other => anyhow::bail!("unknown remote action '{other}' (use status|tokens|approve|deny|revoke|host|persist|tunnel|on|off|add|room-add|test|dashboard|access)"),
        },
        Commands::Sandbox { action, target, command } => match action.as_str() {
            "attach" | "exec" => {
                let t = target.ok_or_else(|| anyhow::anyhow!("--target docker:<container>|ssh:<user@host> required"))?;
                let res = relay_daemon::sandbox::exec_in_docker_or_ssh(&t, &command)?;
                println!("{}", serde_json::to_string_pretty(&res)?);
            }
            "list" => {
                let store = RelayStore::open(&cli.db)?;
                let room = store.ensure_room(&cli.project, None)?;
                println!("{}", serde_json::to_string_pretty(&store.list_sandboxes(&room.id)?)?);
            }
            other => anyhow::bail!("unknown sandbox action '{other}' (use attach|exec|list)"),
        },
        Commands::SandboxExec { target, command } => {
            let res = relay_daemon::sandbox::exec_in_docker_or_ssh(&target, &command)?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Status { agent_id, status, role, parent } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let agent = store.register_agent_checked(
                &room.id, &agent_id, None, None, AgentRole::parse(&role), parent.as_deref(), None, false, status.as_deref(), true,
            )?;
            println!("{}", serde_json::to_string_pretty(&agent)?);
        }
        Commands::Retire { agent_id } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let ok = store.leave_or_retire(&room.id, &agent_id, true)?;
            println!("{}", json!({ "ok": ok, "retired": agent_id }));
        }
        Commands::Blocked => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&store.blocked_summary(&room.id)?)?);
        }
        Commands::Branches { claim, agent, note } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            if let Some(branch) = claim {
                let aid = agent.as_deref().unwrap_or("agent");
                let c = store.claim_branch(&room.id, &branch, aid, note.as_deref())?;
                println!("{}", serde_json::to_string_pretty(&c)?);
            } else {
                let rows = store.branch_ownership(&room.id, std::path::Path::new(&cli.project))?;
                println!("{}", serde_json::to_string_pretty(&json!({ "branches": rows }))?);
            }
        }
        Commands::DetectGroup => {
            let gid = RelayStore::detect_group(std::path::Path::new(&cli.project));
            println!("{}", json!({ "git": gid.is_some(), "groupId": gid }));
        }
        Commands::GroupAgents { group_id } => {
            let store = RelayStore::open(&cli.db)?;
            let gid = group_id.or_else(|| RelayStore::detect_group(std::path::Path::new(&cli.project))).unwrap_or_default();
            let agents = store.group_agents(&gid)?;
            println!("{}", serde_json::to_string_pretty(&json!({ "groupId": gid, "agents": agents }))?);
        }
        Commands::Followup { cursor, agent, note } => {
            let store = RelayStore::open(&cli.db)?;
            let id = store.request_followup(cursor, &agent, note.as_deref())?;
            println!("{}", json!({ "ok": true, "followupId": id, "cursor": cursor }));
        }
        Commands::Handoffs => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            println!("{}", serde_json::to_string_pretty(&json!({ "handoffs": store.list_handoffs(&room.id)? }))?);
        }
        Commands::HandoffRequest { from, to, reason, resources } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let h = store.request_handoff(&room.id, &from, &to, &resources, reason.as_deref())?;
            println!("{}", serde_json::to_string_pretty(&h)?);
        }
        Commands::HandoffRespond { id, responder, accept } => {
            let store = RelayStore::open(&cli.db)?;
            let h = store.respond_handoff(&id, &responder, accept)?;
            println!("{}", serde_json::to_string_pretty(&h)?);
        }
        Commands::HandoffCancelOrphan => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let n = store.cancel_orphan_handoffs(&room.id)?;
            println!("{}", json!({ "cancelled": n }));
        }
        Commands::Processes { register, pid, agent, command } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            if register {
                let p = pid.ok_or_else(|| anyhow::anyhow!("--pid required with --register"))?;
                let a = agent.as_deref().unwrap_or("agent");
                store.register_process(&room.id, p, a, command.as_deref())?;
                println!("{}", json!({ "ok": true, "pid": p, "agentId": a }));
            } else {
                println!("{}", serde_json::to_string_pretty(&json!({ "processes": store.list_processes_with_liveness(&room.id)? }))?);
            }
        }
        Commands::TaskUpsert { id, parent_id, kind, title, state, owner, branch } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let wid = store.upsert_work_item(&room.id, id.as_deref(), parent_id.as_deref(), &kind, &title, &state, owner.as_deref(), branch.as_deref())?;
            println!("{}", json!({ "ok": true, "id": wid }));
        }
        Commands::TaskComplete { id } => {
            let store = RelayStore::open(&cli.db)?;
            let room = store.ensure_room(&cli.project, None)?;
            let done = store.complete_work_item(&room.id, &id)?;
            println!("{}", json!({ "ok": true, "completed": done, "id": id }));
        }
        Commands::Reconcile { cursor, agent, adapter } => {
            let store = RelayStore::open(&cli.db)?;
            store.mark_notified(cursor, &agent, &adapter)?;
            println!("{}", json!({ "ok": true, "cursor": cursor, "marker": adapter }));
        }
        Commands::Version { detail } => {
            if detail {
                println!("{}", serde_json::to_string_pretty(&json!({
                    "version": env!("CARGO_PKG_VERSION"),
                    "engine": "agent-relay-v2-rust",
                    "storage": "sqlite-wal",
                    "udsExists": cli.uds.exists()
                }))?);
            } else {
                println!("{}", env!("CARGO_PKG_VERSION"));
            }
        }
        Commands::DiagnoseCodex { socket } => {
            let target = socket.unwrap_or_else(|| cli.uds.clone());
            let exists = {
                #[cfg(windows)]
                {
                    let raw = target.to_string_lossy();
                    if raw.to_ascii_lowercase().starts_with(r"\\.\pipe\") {
                        std::fs::OpenOptions::new()
                            .read(true)
                            .write(true)
                            .open(&target)
                            .is_ok()
                    } else {
                        target.exists()
                    }
                }
                #[cfg(not(windows))]
                {
                    target.exists()
                }
            };
            println!("{}", serde_json::to_string_pretty(&json!({
                "ok": exists,
                "socket": target.display().to_string(),
                "errorCategory": if exists { Value::Null } else { json!("ENOENT") },
                "nextSteps": ["Start Codex App Server or pass ws://127.0.0.1:PORT to relay_attach_codex"]
            }))?);
        }
        Commands::Mcp { channel, agent } => {
            relay_mcp::run_stdio_mcp(cli.db, cli.project, Some(cli.uds), cli.url, cli.token, channel, agent).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;

    #[test]
    fn stop_probes_portless_only_for_the_default_database() {
        let loopback: SocketAddr = "127.0.0.1:43210".parse().unwrap();
        let isolated =
            stop_probe_origins(Path::new("/tmp/relay-isolated/relay.db"), loopback, "relay");
        assert_eq!(isolated, vec!["http://127.0.0.1:43210".to_string()]);

        let default_db = default_db_path();
        let shared = stop_probe_origins(&default_db, loopback, "relay");
        assert_eq!(shared.len(), 3);
        assert!(shared.contains(&"https://relay.localhost".to_string()));
        assert!(shared.contains(&"http://relay.localhost:1355".to_string()));
    }
}
