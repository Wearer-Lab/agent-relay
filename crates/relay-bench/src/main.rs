use std::time::Instant;

use clap::Parser;
use relay_core::{AgentRole, ClaimScope};
use relay_store::RelayStore;
use serde_json::json;

#[derive(Parser)]
struct Args {
    #[arg(long, default_value_t = 1400)]
    agents: usize,
    #[arg(long, default_value_t = 9000)]
    seed_messages: usize,
    #[arg(long, default_value_t = 2000)]
    ops: usize,
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    (sorted[idx.min(sorted.len() - 1)] * 1000.0).round() / 1000.0
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    let db_path = std::env::temp_dir().join(format!("relay-bench-{}.db", uuid::Uuid::new_v4()));
    let store = RelayStore::open(&db_path)?;
    let room = store.ensure_room("/bench/agent-relay", None)?;

    let seed_start = Instant::now();
    for i in 0..args.agents {
        let role = if i == 0 {
            AgentRole::Captain
        } else {
            AgentRole::Worker
        };
        store.register_agent(
            &room.id,
            &format!("agent-{i}"),
            Some("codex"),
            None,
            role,
            None,
            None,
            false,
            Some("ready"),
        )?;
    }

    for i in 0..args.seed_messages {
        let from = format!("agent-{}", i % 25);
        let to = format!("agent-{}", (i + 1) % 25);
        store.send_message(
            &room.id,
            &from,
            &to,
            "benchmark payload simulating a realistic multi-agent coordination frame",
            Some("bench"),
            None,
            None,
            None,
        )?;
    }
    let seed_ms = seed_start.elapsed().as_secs_f64() * 1000.0;

    let mut send_ms = Vec::with_capacity(args.ops);
    let mut ack_ms = Vec::with_capacity(args.ops);
    let mut inbox_ms = Vec::with_capacity(args.ops);
    let mut claim_ms = Vec::with_capacity(args.ops);
    let mut pending_ms = Vec::with_capacity(args.ops);

    let load_start = Instant::now();
    for i in 0..args.ops {
        let from = format!("agent-{}", i % 25);
        let to = format!("agent-{}", (i + 1) % 25);

        let t0 = Instant::now();
        let msg = store.send_message(
            &room.id,
            &from,
            &to,
            "live workload message",
            None,
            None,
            None,
            None,
        )?;
        send_ms.push(t0.elapsed().as_secs_f64() * 1000.0);

        let t1 = Instant::now();
        let _ = store.fetch_inbox(&room.id, &to, 20)?;
        inbox_ms.push(t1.elapsed().as_secs_f64() * 1000.0);

        let t2 = Instant::now();
        let _ = store.ack_through(&room.id, &to, msg.cursor)?;
        ack_ms.push(t2.elapsed().as_secs_f64() * 1000.0);

        if i % 5 == 0 {
            let res = format!("src/mod_{}.rs", i % 50);
            let t3 = Instant::now();
            let _ = store.claim_resource(&room.id, ClaimScope::Project, &res, &from, None);
            let _ = store.release_resource(&room.id, ClaimScope::Project, &res, &from, true);
            claim_ms.push(t3.elapsed().as_secs_f64() * 1000.0);

            let t4 = Instant::now();
            let _ = store.pending_by_recipient(&room.id)?;
            pending_ms.push(t4.elapsed().as_secs_f64() * 1000.0);
        }
    }
    let total_secs = load_start.elapsed().as_secs_f64();
    let total_ops =
        send_ms.len() + inbox_ms.len() + ack_ms.len() + claim_ms.len() + pending_ms.len();

    for v in [
        &mut send_ms,
        &mut inbox_ms,
        &mut ack_ms,
        &mut claim_ms,
        &mut pending_ms,
    ] {
        v.sort_by(|a, b| a.total_cmp(b));
    }

    // Phase 1 Exit Gate: concurrent GroupCommitWriter burst (2,000 concurrent sends coalesced into WAL transactions)
    let gc_writer = relay_store::group_commit::GroupCommitWriter::spawn(store.clone(), 256);
    let gc_count = 2000usize;
    let gc_start = Instant::now();
    let mut gc_tasks = Vec::with_capacity(gc_count);
    for i in 0..gc_count {
        let w = gc_writer.clone();
        let rid = room.id.clone();
        let from = format!("agent-{}", i % 25);
        let to = format!("agent-{}", (i + 1) % 25);
        gc_tasks.push(tokio::spawn(async move {
            let t = Instant::now();
            let _ = w
                .send(rid, from, to, "group-commit workload frame".into())
                .await;
            t.elapsed().as_secs_f64() * 1000.0
        }));
    }
    let mut gc_lat = Vec::with_capacity(gc_count);
    for t in gc_tasks {
        gc_lat.push(t.await?);
    }
    let gc_secs = gc_start.elapsed().as_secs_f64();
    let gc_ops_per_sec = ((gc_count as f64 / gc_secs) * 10.0).round() / 10.0;
    gc_lat.sort_by(|a, b| a.total_cmp(b));

    let db_bytes = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(db_path.with_extension("db-wal"));
    let _ = std::fs::remove_file(db_path.with_extension("db-shm"));

    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "engine": "rust-sqlite-wal",
            "agents": args.agents,
            "seedMessages": args.seed_messages,
            "seedMs": (seed_ms * 10.0).round() / 10.0,
            "dbBytes": db_bytes,
            "totalOps": total_ops,
            "throughputOpsPerSec": ((total_ops as f64 / total_secs) * 10.0).round() / 10.0,
            "groupCommit": {
                "count": gc_count,
                "throughputOpsPerSec": gc_ops_per_sec,
                "p50Ms": percentile(&gc_lat, 0.50),
                "p99Ms": percentile(&gc_lat, 0.99)
            },
            "ops": {
                "send": { "count": send_ms.len(), "p50Ms": percentile(&send_ms, 0.50), "p99Ms": percentile(&send_ms, 0.99) },
                "inbox": { "count": inbox_ms.len(), "p50Ms": percentile(&inbox_ms, 0.50), "p99Ms": percentile(&inbox_ms, 0.99) },
                "ack": { "count": ack_ms.len(), "p50Ms": percentile(&ack_ms, 0.50), "p99Ms": percentile(&ack_ms, 0.99) },
                "claim": { "count": claim_ms.len(), "p50Ms": percentile(&claim_ms, 0.50), "p99Ms": percentile(&claim_ms, 0.99) },
                "pending": { "count": pending_ms.len(), "p50Ms": percentile(&pending_ms, 0.50), "p99Ms": percentile(&pending_ms, 0.99) }
            }
        }))?
    );
    Ok(())
}
