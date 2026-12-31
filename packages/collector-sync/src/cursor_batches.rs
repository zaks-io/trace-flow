// SPDX-License-Identifier: Apache-2.0
use super::{
    build_cursor_context, composer_header, composer_ids, headerless, in_window, is_changed,
    read_bubbles_bounded, watermark_projected, CursorReadError, CursorSnapshot,
};
use crate::{CursorStore, ImportWindow, SyncUnit, UnitCursor};
use collector_contracts::AgentSource;
use rusqlite::Connection;
use std::collections::BTreeSet;
use std::path::Path;

const BATCH_COMPOSERS: usize = 16;
const BATCH_BYTES: usize = 16 * 1024 * 1024;

/// One discovery pass. Only the id index and an idle read-only connection survive between batches.
/// SQLite's data_version is comparable only on the same connection.
pub struct CursorBatches {
    conn: Connection,
    version: i64,
    remaining: BTreeSet<String>,
    window: ImportWindow,
    replay: bool,
}

fn data_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA data_version", [], |row| row.get(0))
}

impl CursorBatches {
    pub fn open(db: &Path, window: ImportWindow, replay: bool) -> Result<Self, CursorReadError> {
        let CursorSnapshot { conn } = CursorSnapshot::open(db)?;
        let version = data_version(&conn)?;
        let remaining = composer_ids(&conn)?;
        conn.execute_batch("COMMIT")?;
        Ok(Self {
            conn,
            version,
            remaining,
            window,
            replay,
        })
    }

    /// A concurrent commit may have inserted an id or edited a composer we already visited.
    /// Keep acknowledged progress but do not advance the discovery cutoff in that case.
    pub fn is_complete(&self) -> Result<bool, CursorReadError> {
        Ok(self.remaining.is_empty() && data_version(&self.conn)? == self.version)
    }

    /// Read each header and its ordered bubbles together. Release the read lock before returning,
    /// even on error. An oversized composer gets a batch of its own and always makes progress.
    pub fn next_batch(
        &mut self,
        store: &CursorStore,
    ) -> Result<Option<Vec<SyncUnit>>, CursorReadError> {
        if self.remaining.is_empty() {
            return Ok(None);
        }
        let tx = self.conn.transaction()?;
        let mut units = Vec::new();
        let mut bytes = 0usize;
        for _ in 0..BATCH_COMPOSERS {
            let Some(id) = self.remaining.first() else {
                break;
            };
            let header = composer_header(&tx, id)?;
            let has_header = header.is_some();
            let composer = header.unwrap_or_else(|| headerless(id.clone()));
            let budget = if units.is_empty() {
                usize::MAX
            } else {
                BATCH_BYTES - bytes
            };
            let Some((projected, size)) = read_bubbles_bounded(&tx, &composer, budget)? else {
                break;
            };
            self.remaining.pop_first();
            // A composer removed after discovery must not advance an empty replacement cursor.
            if !has_header && projected.is_empty() {
                continue;
            }
            let id = &composer.composer_id;
            let (next, max_bubble) = watermark_projected(
                &composer,
                &projected,
                store.active_parser_version.as_deref(),
            );
            let recent = in_window(self.window, composer.created_at_ms, max_bubble);
            let stored = store.get_composer(AgentSource::Cursor, id)?;
            if stored.is_none() && !recent && !store.has_stale_composer_quarantine(id)? {
                continue;
            }
            if !is_changed(stored.as_ref(), &next) && !(self.replay && recent) {
                continue;
            }
            let records: Vec<serde_json::Value> = projected.into_iter().map(|b| b.record).collect();
            let ctx = build_cursor_context(&records);
            units.push(SyncUnit::from_records(
                AgentSource::Cursor,
                &records,
                ctx,
                UnitCursor::Composer(next),
            ));
            // Drop projected bubble JSON immediately so only compact typed facts survive across the batch.
            drop(records);
            bytes = bytes.saturating_add(size);
            if bytes >= BATCH_BYTES {
                break;
            }
        }
        tx.commit()?;
        Ok(Some(units))
    }
}
