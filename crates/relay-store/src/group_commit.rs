use std::sync::Arc;

use chrono::Utc;
use relay_core::{Message, MessageKind, RelayError, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::RelayStore;

struct CoalescedSend {
    room_id: String,
    from: String,
    to: String,
    body: String,
    summary: Option<String>,
    message_id: Option<String>,
    reply_to: Option<String>,
    cloud_json: Option<String>,
    reply: oneshot::Sender<Result<Message>>,
}

struct CoalescedAck {
    room_id: String,
    agent_id: String,
    through_cursor: i64,
    session_nonce: Option<String>,
    reply: oneshot::Sender<Result<usize>>,
}

struct CoalescedMarkDelivered {
    room_id: String,
    agent_id: String,
    through_cursor: i64,
}

struct CoalescedFlush {
    reply: oneshot::Sender<()>,
}

enum WriteOp {
    Send(CoalescedSend),
    Ack(CoalescedAck),
    MarkDelivered(CoalescedMarkDelivered),
    Flush(CoalescedFlush),
}

enum OpOutcome {
    Send(Result<Message>),
    Ack(Result<usize>),
    MarkDelivered,
    Flush,
}

/// High-throughput `mpsc` group-commit writer running on a dedicated OS thread.
/// Coalesces concurrent `send`, `ack`, and `mark_delivered` writes arriving while a
/// WAL commit is in flight into a single ACID SQLite transaction without ever blocking
/// Tokio async worker threads.
#[derive(Clone)]
pub struct GroupCommitWriter {
    tx: mpsc::Sender<WriteOp>,
}

impl GroupCommitWriter {
    pub fn spawn(store: RelayStore, max_batch: usize) -> Self {
        let (tx, mut rx) = mpsc::channel::<WriteOp>(16384);
        let store = Arc::new(store);
        let batch_cap = max_batch.max(1);

        std::thread::Builder::new()
            .name("relay-sqlite-writer".into())
            .spawn(move || {
                let mut batch = Vec::with_capacity(batch_cap);
                while let Some(first) = rx.blocking_recv() {
                    batch.clear();
                    batch.push(first);
                    while batch.len() < batch_cap {
                        match rx.try_recv() {
                            Ok(item) => batch.push(item),
                            Err(_) => break,
                        }
                    }
                    let results = store.execute_coalesced_ops(&batch);
                    for (op, res) in batch.drain(..).zip(results) {
                        match (op, res) {
                            (WriteOp::Send(s), OpOutcome::Send(r)) => {
                                let _ = s.reply.send(r);
                            }
                            (WriteOp::Ack(a), OpOutcome::Ack(r)) => {
                                let _ = a.reply.send(r);
                            }
                            (WriteOp::MarkDelivered(_), OpOutcome::MarkDelivered) => {}
                            (WriteOp::Flush(f), OpOutcome::Flush) => {
                                let _ = f.reply.send(());
                            }
                            _ => {}
                        }
                    }
                }
            })
            .expect("failed to spawn relay-sqlite-writer thread");

        Self { tx }
    }

    pub async fn send(
        &self,
        room_id: String,
        from: String,
        to: String,
        body: String,
    ) -> Result<Message> {
        self.send_full(room_id, from, to, body, None, None, None, None)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn send_full(
        &self,
        room_id: String,
        from: String,
        to: String,
        body: String,
        summary: Option<String>,
        message_id: Option<String>,
        reply_to: Option<String>,
        cloud_json: Option<Value>,
    ) -> Result<Message> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(WriteOp::Send(CoalescedSend {
                room_id,
                from,
                to,
                body,
                summary,
                message_id,
                reply_to,
                cloud_json: cloud_json.map(|v| v.to_string()),
                reply: reply_tx,
            }))
            .await
            .map_err(|_| RelayError::Storage("group-commit writer closed".into()))?;
        reply_rx
            .await
            .map_err(|_| RelayError::Storage("group-commit reply dropped".into()))?
    }

    pub async fn ack(
        &self,
        room_id: String,
        agent_id: String,
        through_cursor: i64,
        session_nonce: Option<String>,
    ) -> Result<usize> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(WriteOp::Ack(CoalescedAck {
                room_id,
                agent_id,
                through_cursor,
                session_nonce,
                reply: reply_tx,
            }))
            .await
            .map_err(|_| RelayError::Storage("group-commit writer closed".into()))?;
        reply_rx
            .await
            .map_err(|_| RelayError::Storage("group-commit reply dropped".into()))?
    }

    /// Fire-and-forget delivery timestamp stamp (coalesced into the next WAL commit).
    pub fn mark_delivered_async(&self, room_id: String, agent_id: String, through_cursor: i64) {
        let _ = self
            .tx
            .try_send(WriteOp::MarkDelivered(CoalescedMarkDelivered {
                room_id,
                agent_id,
                through_cursor,
            }));
    }

    /// Wait until every previously queued write (including async delivery stamps)
    /// has committed, so subsequent read-pool queries observe them.
    pub async fn flush(&self) -> Result<()> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(WriteOp::Flush(CoalescedFlush { reply }))
            .await
            .map_err(|_| RelayError::Storage("group-commit writer closed".into()))?;
        reply_rx
            .await
            .map_err(|_| RelayError::Storage("group-commit reply dropped".into()))
    }
}

impl RelayStore {
    fn execute_coalesced_ops(&self, batch: &[WriteOp]) -> Vec<OpOutcome> {
        let mut conn = self.writer.lock();
        let tx = match conn.transaction() {
            Ok(t) => t,
            Err(e) => {
                let msg = e.to_string();
                return batch
                    .iter()
                    .map(|op| match op {
                        WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                        WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                        WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                        WriteOp::Flush(_) => OpOutcome::Flush,
                    })
                    .collect();
            }
        };

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let mut out = Vec::with_capacity(batch.len());

        {
            let mut lookup_dup = match tx.prepare_cached(
                "SELECT cursor, body, summary, reply_to, cloud_json, room_id, from_agent, to_target, kind, created_at FROM messages WHERE message_id = ?1",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut insert_msg = match tx.prepare_cached(
                "INSERT INTO messages (room_id, message_id, from_agent, to_target, kind, summary, body, reply_to, cloud_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'direct', ?5, ?6, ?7, ?8, ?9)",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut insert_deliv = match tx.prepare_cached(
                "INSERT OR IGNORE INTO deliveries (cursor, room_id, agent_id, cloud_json) VALUES (?1, ?2, ?3, ?4)",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut ack_deliv = match tx.prepare_cached(
                "UPDATE deliveries
                 SET acked_at = ?1, delivered_at = COALESCE(delivered_at, ?1)
                 WHERE room_id = ?2 AND agent_id = ?3 AND cursor <= ?4 AND acked_at IS NULL",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => {
                                OpOutcome::Send(Err(RelayError::Storage(msg.clone())))
                            }
                            WriteOp::Ack(_) => {
                                OpOutcome::Ack(Err(RelayError::Storage(msg.clone())))
                            }
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut ack_deliv_nonce = match tx.prepare_cached(
                "UPDATE deliveries
                 SET acked_at = ?1, delivered_at = COALESCE(delivered_at, ?1), session_nonce = ?5, bound = 1
                 WHERE room_id = ?2 AND agent_id = ?3 AND cursor <= ?4 AND acked_at IS NULL",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut ack_agent = match tx.prepare_cached(
                "UPDATE agents
                 SET read_through_cursor = MAX(read_through_cursor, ?1), read_through_at = ?2, updated_at = ?2
                 WHERE room_id = ?3 AND agent_id = ?4",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };
            let mut mark_deliv = match tx.prepare_cached(
                "UPDATE deliveries
                 SET delivered_at = ?1
                 WHERE room_id = ?2 AND agent_id = ?3 AND cursor <= ?4 AND acked_at IS NULL AND delivered_at IS NULL",
            ) {
                Ok(s) => s,
                Err(e) => {
                    let msg = e.to_string();
                    return batch
                        .iter()
                        .map(|op| match op {
                            WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                            WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                            WriteOp::Flush(_) => OpOutcome::Flush,
                        })
                        .collect();
                }
            };

            for op in batch {
                match op {
                    WriteOp::Send(req) => {
                        let mid = req
                            .message_id
                            .clone()
                            .unwrap_or_else(|| Uuid::new_v4().to_string());

                        if req.message_id.is_some() {
                            if let Ok(Some((
                                (cursor, body, summary, reply_to, cloud_str),
                                (room, from, to_target, kind, created_at),
                            ))) = lookup_dup
                                .query_row(params![mid], |r| {
                                    Ok((
                                        (
                                            r.get::<_, i64>(0)?,
                                            r.get::<_, String>(1)?,
                                            r.get::<_, Option<String>>(2)?,
                                            r.get::<_, Option<String>>(3)?,
                                            r.get::<_, Option<String>>(4)?,
                                        ),
                                        (
                                            r.get::<_, String>(5)?,
                                            r.get::<_, String>(6)?,
                                            r.get::<_, String>(7)?,
                                            r.get::<_, String>(8)?,
                                            r.get::<_, String>(9)?,
                                        ),
                                    ))
                                })
                                .optional()
                            {
                                // The same sender sending again gets its message back. Anyone else learns nothing about it.
                                if room != req.room_id || from != req.from {
                                    out.push(OpOutcome::Send(Err(RelayError::InvalidInput(
                                        "this message id is already used".into(),
                                    ))));
                                    continue;
                                }
                                out.push(OpOutcome::Send(Ok(Message {
                                    cursor,
                                    room_id: room,
                                    message_id: mid,
                                    from_agent: from,
                                    to_target,
                                    kind: if kind == "broadcast" {
                                        MessageKind::Broadcast
                                    } else {
                                        MessageKind::Direct
                                    },
                                    summary,
                                    body,
                                    reply_to,
                                    cloud_json: cloud_str
                                        .and_then(|s| serde_json::from_str(&s).ok()),
                                    created_at: crate::parse_dt(&created_at),
                                })));
                                continue;
                            }
                        }

                        match insert_msg.execute(params![
                            req.room_id,
                            mid,
                            req.from,
                            req.to,
                            req.summary,
                            req.body,
                            req.reply_to,
                            req.cloud_json,
                            now_str
                        ]) {
                            Ok(_) => {
                                let cursor = tx.last_insert_rowid();
                                let _ = insert_deliv.execute(params![
                                    cursor,
                                    req.room_id,
                                    req.to,
                                    req.cloud_json
                                ]);
                                out.push(OpOutcome::Send(Ok(Message {
                                    cursor,
                                    room_id: req.room_id.clone(),
                                    message_id: mid,
                                    from_agent: req.from.clone(),
                                    to_target: req.to.clone(),
                                    kind: MessageKind::Direct,
                                    summary: req.summary.clone(),
                                    body: req.body.clone(),
                                    reply_to: req.reply_to.clone(),
                                    cloud_json: req
                                        .cloud_json
                                        .as_deref()
                                        .and_then(|s| serde_json::from_str(s).ok()),
                                    created_at: now,
                                })));
                            }
                            Err(e) => {
                                out.push(OpOutcome::Send(Err(RelayError::Storage(e.to_string()))))
                            }
                        }
                    }
                    WriteOp::Ack(req) => {
                        let res = if let Some(ref nonce) = req.session_nonce {
                            ack_deliv_nonce.execute(params![
                                now_str,
                                req.room_id,
                                req.agent_id,
                                req.through_cursor,
                                nonce
                            ])
                        } else {
                            ack_deliv.execute(params![
                                now_str,
                                req.room_id,
                                req.agent_id,
                                req.through_cursor
                            ])
                        };
                        match res {
                            Ok(changed) => {
                                let _ = ack_agent.execute(params![
                                    req.through_cursor,
                                    now_str,
                                    req.room_id,
                                    req.agent_id
                                ]);
                                out.push(OpOutcome::Ack(Ok(changed)));
                            }
                            Err(e) => {
                                out.push(OpOutcome::Ack(Err(RelayError::Storage(e.to_string()))))
                            }
                        }
                    }
                    WriteOp::MarkDelivered(req) => {
                        let _ = mark_deliv.execute(params![
                            now_str,
                            req.room_id,
                            req.agent_id,
                            req.through_cursor
                        ]);
                        out.push(OpOutcome::MarkDelivered);
                    }
                    WriteOp::Flush(_) => {
                        out.push(OpOutcome::Flush);
                    }
                }
            }
        }

        if let Err(e) = tx.commit() {
            let msg = e.to_string();
            return batch
                .iter()
                .map(|op| match op {
                    WriteOp::Send(_) => OpOutcome::Send(Err(RelayError::Storage(msg.clone()))),
                    WriteOp::Ack(_) => OpOutcome::Ack(Err(RelayError::Storage(msg.clone()))),
                    WriteOp::MarkDelivered(_) => OpOutcome::MarkDelivered,
                    WriteOp::Flush(_) => OpOutcome::Flush,
                })
                .collect();
        }
        out
    }
}
