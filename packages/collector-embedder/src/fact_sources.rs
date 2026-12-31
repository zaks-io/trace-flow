use std::collections::VecDeque;
use std::path::PathBuf;

use collector_contracts::AgentSource;
use collector_sync::{
    assemble_snapshot, read_transcript_file, resident_bytes, select_changed, uncompressed_path,
    walk_transcripts_for, CodexLineage, CursorStore, CursorStoreError, DiscoveredFile, FileCursor,
    GitRemoteCache, ImportWindow, SyncUnit, UnitCursor, DISCOVERY_INCOMPLETE,
};

use crate::sync::SourceReport;

const ASSEMBLY_BATCH_BYTES: u64 = 16 * 1024 * 1024;
const ASSEMBLY_BATCH_FILES: usize = 16;

pub(crate) struct FactSources {
    source: AgentSource,
    files: VecDeque<DiscoveredFile>,
    /// All Codex files discovered this pass, retained only while selected Codex files remain so
    /// [`CodexLineage`] can be built lazily if a legacy child session omits explicit depth.
    codex_files: Vec<DiscoveredFile>,
    lineage: Option<CodexLineage>,
}

impl FactSources {
    pub(crate) fn discover(
        roots: &[PathBuf],
        source: AgentSource,
        store: &CursorStore,
        window: ImportWindow,
        replay: bool,
        reparse_known: bool,
        report: &mut SourceReport,
    ) -> Result<Self, CursorStoreError> {
        let mut skipped_errors = 0usize;
        let mut files = Vec::new();
        for root in roots {
            let walk = walk_transcripts_for(root, source);
            skipped_errors += walk.skipped_errors;
            files.extend(walk.files);
        }
        files.sort_by(|a, b| {
            a.mtime_ms
                .total_cmp(&b.mtime_ms)
                .then_with(|| a.path.cmp(&b.path))
        });
        report.source_files_scanned = files.len();
        if skipped_errors > 0 {
            report.discovery_errors += skipped_errors as u32;
            report
                .first_error
                .get_or_insert_with(|| DISCOVERY_INCOMPLETE.to_string());
        }
        let all_codex = if source == AgentSource::Codex {
            files.clone()
        } else {
            Vec::new()
        };
        let files = if replay || reparse_known {
            let mut selected = Vec::new();
            for file in files {
                let needs_upgrade = reparse_known && needs_upgrade(store, source, &file)?;
                if (replay && window.includes(file.mtime_ms)) || needs_upgrade {
                    selected.push(file);
                } else {
                    selected.extend(select_changed(vec![file], store, source, window)?);
                }
            }
            selected
        } else {
            select_changed(files, store, source, window)?
        };
        report.selected = files.len();
        let codex_files = if files.is_empty() {
            Vec::new()
        } else {
            all_codex
        };
        Ok(Self {
            source,
            files: files.into(),
            codex_files,
            lineage: None,
        })
    }

    pub(crate) async fn next_batch(
        &mut self,
        cache: &GitRemoteCache,
        store: &CursorStore,
        report: &mut SourceReport,
        files_read: &mut usize,
    ) -> Option<Vec<SyncUnit>> {
        let files = self.take_batch();
        if files.is_empty() {
            self.codex_files.clear();
            self.codex_files.shrink_to_fit();
            self.lineage = None;
            return None;
        }
        let mut units = Vec::with_capacity(files.len());
        for (file, counted_bytes) in files {
            // Skip already-quarantined files before opening/parsing them. Quarantine keys only on
            // `(path, mtime_ms, byte_offset)`, so `content_hash_head` is unused here.
            let probe_cursor = UnitCursor::File(FileCursor {
                file_path: file.path.clone(),
                mtime_ms: file.mtime_ms,
                byte_offset: file.size_bytes,
                content_hash_head: String::new(),
            });
            if store
                .is_quarantined(self.source, &probe_cursor)
                .unwrap_or(false)
            {
                report.skipped_quarantined += 1;
                continue;
            }
            let assembled = match read_transcript_file(&file, self.source, counted_bytes) {
                // Counted before assembly so a file that then fails still reports its skipped lines.
                Ok(snapshot) => {
                    report.skipped_lines = report
                        .skipped_lines
                        .saturating_add(snapshot.skipped_lines());
                    if self.source == AgentSource::Codex && snapshot.is_collapsed_codex_archive() {
                        // No cursor: nothing was sent. Old mtimes keep it out of routine passes.
                        report.skipped_collapsed_archives += 1;
                        continue;
                    }
                    if self.source == AgentSource::Codex
                        && snapshot.needs_codex_lineage()
                        && self.lineage.is_none()
                    {
                        self.lineage = Some(CodexLineage::index(&self.codex_files));
                        self.codex_files.clear();
                        self.codex_files.shrink_to_fit();
                    }
                    assemble_snapshot(
                        &file,
                        self.source,
                        cache,
                        store,
                        snapshot,
                        self.lineage.as_ref(),
                    )
                    .await
                }
                Err(error) => Err(error),
            };
            match assembled {
                Ok(unit) => {
                    *files_read += 1;
                    units.push(unit);
                }
                Err(error) => {
                    report.failed += 1;
                    report
                        .first_error
                        .get_or_insert_with(|| format!("transcript assembly failed: {error}"));
                }
            }
        }
        Some(units)
    }

    /// Bound one batch by file count and by bytes resident once read, so a compressed transcript
    /// counts at its decompressed size. Each file comes with the bytes it was counted at, which its
    /// read may not exceed.
    fn take_batch(&mut self) -> Vec<(DiscoveredFile, u64)> {
        let mut files = Vec::new();
        let mut bytes = 0u64;
        while let Some(next) = self.files.front() {
            let next_bytes = resident_bytes(next);
            if !files.is_empty()
                && (files.len() >= ASSEMBLY_BATCH_FILES
                    || bytes.saturating_add(next_bytes) > ASSEMBLY_BATCH_BYTES)
            {
                break;
            }
            // A large transcript must make progress alone; never truncate it to fit a batch.
            files.push((self.files.pop_front().expect("front exists"), next_bytes));
            bytes = bytes.saturating_add(next_bytes);
        }
        files
    }
}

/// Whether a parser upgrade must re-read `file`. A compressed transcript with no cursor of its own
/// answers from the plain file it was compressed from, whose cursor records the parser that read it
/// and whose quarantine a parser change may clear.
fn needs_upgrade(
    store: &CursorStore,
    source: AgentSource,
    file: &DiscoveredFile,
) -> Result<bool, CursorStoreError> {
    let read_as = if store.get(source, &file.path)?.is_some() {
        Some(file.path.as_str())
    } else {
        let plain = uncompressed_path(&file.path);
        (plain != file.path && store.get(source, plain)?.is_some()).then_some(plain)
    };
    let stale_parser = match read_as {
        Some(path) => !store.is_file_parser_current(source, path)?,
        None => false,
    };
    let plain = uncompressed_path(&file.path);
    let stale_quarantine = store.has_stale_file_quarantine(source, &file.path)?
        || (plain != file.path && store.has_stale_file_quarantine(source, plain)?);
    Ok(stale_parser || stale_quarantine)
}

#[cfg(test)]
mod tests {
    use super::*;
    use collector_sync::{head_hash, walk_transcripts, FileCursor};
    use serde_json::json;

    #[test]
    fn failed_migration_does_not_reparse_already_completed_files() {
        let home = tempfile::TempDir::new().unwrap();
        let first = write_jsonl(home.path(), "first.jsonl", json!({"a":1}));
        let second = write_jsonl(home.path(), "second.jsonl", json!({"b":2}));
        let mut store = CursorStore::open_in_memory("org").unwrap();
        store.set_active_parser_version("0.1.0");
        for file in walk_transcripts(home.path()).files {
            let content_hash_head = head_hash(&std::fs::read_to_string(&file.path).unwrap());
            store
                .advance(
                    AgentSource::Claude,
                    &FileCursor {
                        file_path: file.path,
                        mtime_ms: file.mtime_ms,
                        byte_offset: file.size_bytes,
                        content_hash_head,
                    },
                )
                .unwrap();
        }
        store.set_active_parser_version("0.2.0");
        let completed = store
            .get(AgentSource::Claude, first.to_str().unwrap())
            .unwrap()
            .unwrap();
        store.advance(AgentSource::Claude, &completed).unwrap();
        let mut report = SourceReport::default();
        let mut files = FactSources::discover(
            &[home.path().to_path_buf()],
            AgentSource::Claude,
            &store,
            ImportWindow::first_incremental(9_000_000_000_000),
            false,
            true,
            &mut report,
        )
        .unwrap();
        assert_eq!(report.selected, 1);
        assert_eq!(files.take_batch()[0].0.path, second.to_str().unwrap());
        assert_eq!(
            store
                .get(AgentSource::Claude, first.to_str().unwrap())
                .unwrap()
                .unwrap(),
            completed
        );
    }

    #[test]
    fn a_parser_upgrade_rereads_a_transcript_compressed_after_its_last_read() {
        let home = tempfile::TempDir::new().unwrap();
        let plain = write_jsonl(home.path(), "rollout.jsonl", json!({"a":1}));
        let file = walk_transcripts(home.path()).files.remove(0);
        let mut store = CursorStore::open_in_memory("org").unwrap();
        store.set_active_parser_version("0.1.0");
        let text = std::fs::read_to_string(&plain).unwrap();
        store
            .advance(
                AgentSource::Codex,
                &FileCursor {
                    file_path: file.path,
                    mtime_ms: file.mtime_ms,
                    byte_offset: file.size_bytes,
                    content_hash_head: head_hash(&text),
                },
            )
            .unwrap();
        let compressed = home.path().join("rollout.jsonl.zst");
        std::fs::write(
            &compressed,
            zstd::bulk::compress(text.as_bytes(), 3).unwrap(),
        )
        .unwrap();
        std::fs::remove_file(&plain).unwrap();
        store.set_active_parser_version("0.2.0");

        let mut report = SourceReport::default();
        let mut files = FactSources::discover(
            &[home.path().to_path_buf()],
            AgentSource::Codex,
            &store,
            ImportWindow::first_incremental(9_000_000_000_000),
            false,
            true,
            &mut report,
        )
        .unwrap();
        assert_eq!(report.selected, 1);
        assert_eq!(files.take_batch()[0].0.path, compressed.to_str().unwrap());
    }

    #[test]
    fn a_parser_upgrade_retries_a_quarantined_file_outside_the_window() {
        let home = tempfile::TempDir::new().unwrap();
        write_jsonl(home.path(), "poison.jsonl", json!({"a":1}));
        let file = walk_transcripts(home.path()).files.remove(0);
        let mut store = CursorStore::open_in_memory("org").unwrap();
        store.set_active_parser_version("0.1.0");
        let quarantined = collector_sync::UnitCursor::File(FileCursor {
            file_path: file.path.clone(),
            mtime_ms: file.mtime_ms,
            byte_offset: file.size_bytes,
            content_hash_head: String::new(),
        });
        store
            .quarantine_unit(AgentSource::Claude, &quarantined)
            .unwrap();
        let selected = |store: &CursorStore| {
            let mut report = SourceReport::default();
            FactSources::discover(
                &[home.path().to_path_buf()],
                AgentSource::Claude,
                store,
                ImportWindow::first_incremental(9_000_000_000_000),
                false,
                true,
                &mut report,
            )
            .unwrap();
            report.selected
        };

        assert_eq!(selected(&store), 0, "same parser: stays quarantined");
        store.set_active_parser_version("0.2.0");
        assert_eq!(selected(&store), 1, "new parser: retried");

        // Once Codex compresses it, the quarantine recorded under the plain path still counts.
        let text = std::fs::read(&file.path).unwrap();
        let compressed = format!("{}.zst", file.path);
        std::fs::write(&compressed, zstd::bulk::compress(&text, 3).unwrap()).unwrap();
        std::fs::remove_file(&file.path).unwrap();
        store.set_active_parser_version("0.1.0");
        assert_eq!(
            selected(&store),
            0,
            "same parser: compressed stays quarantined"
        );
        store.set_active_parser_version("0.2.0");
        assert_eq!(selected(&store), 1, "new parser: compressed retried");
    }

    fn write_jsonl(dir: &std::path::Path, name: &str, value: serde_json::Value) -> PathBuf {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, format!("{value}\n")).unwrap();
        path
    }

    fn source(sizes: &[u64]) -> FactSources {
        FactSources {
            source: AgentSource::Codex,
            files: sizes
                .iter()
                .enumerate()
                .map(|(index, size)| DiscoveredFile {
                    path: format!("session-{index}.jsonl"),
                    mtime_ms: 1.0,
                    size_bytes: *size,
                })
                .collect(),
            codex_files: Vec::new(),
            lineage: None,
        }
    }

    #[test]
    fn large_transcripts_are_isolated_without_starving_following_files() {
        let mut source = source(&[1, ASSEMBLY_BATCH_BYTES + 1, 2, 3]);
        assert_eq!(source.take_batch().len(), 1);
        let large = source.take_batch();
        assert_eq!(large.len(), 1);
        assert_eq!(large[0].0.size_bytes, ASSEMBLY_BATCH_BYTES + 1);
        assert_eq!(source.take_batch().len(), 2);
        assert!(source.take_batch().is_empty());
    }

    #[test]
    fn byte_and_file_bounds_both_limit_resident_assembly() {
        let mut exact = source(&[ASSEMBLY_BATCH_BYTES / 2, ASSEMBLY_BATCH_BYTES / 2, 1]);
        assert_eq!(exact.take_batch().len(), 2);
        assert_eq!(exact.take_batch().len(), 1);
        let mut tiny = source(&[1; ASSEMBLY_BATCH_FILES + 1]);
        assert_eq!(tiny.take_batch().len(), ASSEMBLY_BATCH_FILES);
        assert_eq!(tiny.take_batch().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_subtree_marks_discovery_incomplete_without_paths() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::TempDir::new().unwrap();
        write_jsonl(home.path(), "visible.jsonl", json!({"a":1}));
        let locked = home.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        write_jsonl(&locked, "hidden.jsonl", json!({"b":2}));
        struct RestorePerms(std::path::PathBuf);
        impl Drop for RestorePerms {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
            }
        }
        let restore = RestorePerms(locked.clone());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&locked).is_ok() {
            let uid = std::process::Command::new("id")
                .arg("-u")
                .output()
                .ok()
                .and_then(|out| String::from_utf8(out.stdout).ok());
            if uid.as_deref().map(str::trim) == Some("0") {
                return;
            }
            panic!("chmod 000 did not deny listing on a non-root process");
        }

        let store = CursorStore::open_in_memory("org").unwrap();
        let mut report = SourceReport::default();
        let sources = FactSources::discover(
            &[home.path().to_path_buf()],
            AgentSource::Claude,
            &store,
            ImportWindow::first_incremental(24 * 60 * 60 * 1000),
            false,
            false,
            &mut report,
        )
        .unwrap();
        let _ = std::fs::set_permissions(&restore.0, std::fs::Permissions::from_mode(0o755));
        drop(restore);

        assert!(report.discovery_errors >= 1);
        assert!(!report.is_complete());
        assert_eq!(report.first_error.as_deref(), Some(DISCOVERY_INCOMPLETE));
        assert!(!report.first_error.as_deref().unwrap_or("").contains('/'));
        assert_eq!(report.source_files_scanned, 1);
        assert_eq!(report.selected, 1);
        assert_eq!(sources.files.len(), 1);
        assert!(sources.files[0].path.ends_with("visible.jsonl"));
    }

    #[test]
    fn parser_migration_selects_known_old_files_without_importing_unknown_old_files() {
        let home = tempfile::TempDir::new().unwrap();
        let known = write_jsonl(
            home.path(),
            "known.jsonl",
            json!({ "type": "user", "sessionId": "known" }),
        );
        let _unknown = write_jsonl(
            home.path(),
            "unknown.jsonl",
            json!({ "type": "user", "sessionId": "unknown" }),
        );
        let store = CursorStore::open_in_memory("org").unwrap();
        let known_body = std::fs::read_to_string(&known).unwrap();
        store
            .advance(
                AgentSource::Claude,
                &FileCursor {
                    file_path: known.to_str().unwrap().to_string(),
                    mtime_ms: 0.0,
                    byte_offset: known_body.len() as u64,
                    content_hash_head: head_hash(&known_body),
                },
            )
            .unwrap();
        let mut report = SourceReport::default();
        let sources = FactSources::discover(
            &[home.path().to_path_buf()],
            AgentSource::Claude,
            &store,
            ImportWindow::first_incremental(9_000_000_000_000),
            false,
            true,
            &mut report,
        )
        .unwrap();

        assert_eq!(report.source_files_scanned, 2);
        assert_eq!(report.selected, 1);
        assert_eq!(sources.files[0].path, known.to_str().unwrap());
    }

    #[tokio::test]
    async fn archived_codex_root_is_assembled() {
        let home = tempfile::TempDir::new().unwrap();
        let archived = home.path().join("archived_sessions");
        write_jsonl(
            &archived,
            "archived.jsonl",
            json!({ "type": "session_meta", "payload": { "id": "archived" } }),
        );
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut report = SourceReport::default();
        let mut sources = FactSources::discover(
            &[home.path().join("sessions"), archived],
            AgentSource::Codex,
            &store,
            ImportWindow::first_incremental(24 * 60 * 60 * 1000),
            false,
            false,
            &mut report,
        )
        .unwrap();
        let mut files_read = 0;

        let units = sources
            .next_batch(&GitRemoteCache::new(), &store, &mut report, &mut files_read)
            .await
            .unwrap();
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].ctx.vendor_session_id, "archived");
        assert_eq!(files_read, 1);
    }

    #[tokio::test]
    async fn compressed_archived_codex_rollout_is_assembled() {
        let home = tempfile::TempDir::new().unwrap();
        let archived = home.path().join("archived_sessions");
        std::fs::create_dir_all(&archived).unwrap();
        let text = format!(
            "{}\n",
            json!({ "type": "session_meta", "payload": { "id": "compressed" } })
        );
        std::fs::write(
            archived.join("compressed.jsonl.zst"),
            zstd::bulk::compress(text.as_bytes(), 3).unwrap(),
        )
        .unwrap();
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut report = SourceReport::default();
        let mut sources = FactSources::discover(
            &[home.path().join("sessions"), archived],
            AgentSource::Codex,
            &store,
            ImportWindow::first_incremental(24 * 60 * 60 * 1000),
            false,
            false,
            &mut report,
        )
        .unwrap();
        let mut files_read = 0;

        let units = sources
            .next_batch(&GitRemoteCache::new(), &store, &mut report, &mut files_read)
            .await
            .unwrap();
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].ctx.vendor_session_id, "compressed");
        assert_eq!(report.failed, 0);
    }

    #[tokio::test]
    async fn a_rollout_collapsed_on_archive_is_skipped_without_a_cursor() {
        let home = tempfile::TempDir::new().unwrap();
        let archived = home.path().join("archived_sessions");
        std::fs::create_dir_all(&archived).unwrap();
        let at = "2026-08-24T00:28:57.681Z";
        let write_zst = |name: &str, records: &[serde_json::Value]| {
            let text: String = records.iter().map(|r| format!("{r}\n")).collect();
            let path = archived.join(name);
            std::fs::write(&path, zstd::bulk::compress(text.as_bytes(), 3).unwrap()).unwrap();
            path
        };
        let collapsed = write_zst(
            "collapsed.jsonl.zst",
            &[
                json!({ "type": "session_meta", "timestamp": at, "payload": {
                    "id": "collapsed", "subagent_history_start_ordinal": 2,
                    "source": { "subagent": { "thread_spawn": { "depth": 1 } } }
                } }),
                json!({ "type": "event_msg", "timestamp": at, "payload": { "type": "token_count" } }),
            ],
        );
        write_zst(
            "live.jsonl.zst",
            &[json!({ "type": "session_meta", "timestamp": at, "payload": { "id": "live" } })],
        );
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut report = SourceReport::default();
        let mut sources = FactSources::discover(
            &[archived],
            AgentSource::Codex,
            &store,
            ImportWindow::first_incremental(24 * 60 * 60 * 1000),
            false,
            false,
            &mut report,
        )
        .unwrap();
        let mut files_read = 0;

        let units = sources
            .next_batch(&GitRemoteCache::new(), &store, &mut report, &mut files_read)
            .await
            .unwrap();
        let ids: Vec<_> = units
            .iter()
            .map(|u| u.ctx.vendor_session_id.as_str())
            .collect();
        assert_eq!(ids, ["live"]);
        assert_eq!(report.skipped_collapsed_archives, 1);
        assert_eq!(report.failed, 0);
        assert!(store
            .get(AgentSource::Codex, collapsed.to_str().unwrap())
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_compressed_transcript_is_batched_at_its_decompressed_size() {
        let dir = tempfile::TempDir::new().unwrap();
        let big = dir.path().join("big.jsonl.zst");
        let text = vec![b'\n'; ASSEMBLY_BATCH_BYTES as usize + 1];
        std::fs::write(&big, zstd::bulk::compress(&text, 3).unwrap()).unwrap();
        let big = DiscoveredFile {
            path: big.to_str().unwrap().to_string(),
            mtime_ms: 1.0,
            size_bytes: std::fs::metadata(&big).unwrap().len(),
        };
        assert!(big.size_bytes < 1024 * 1024);
        let mut sources = source(&[1024, 1024]);
        sources.files.insert(1, big.clone());

        assert_eq!(sources.take_batch().len(), 1);
        let counted = text.len() as u64;
        assert_eq!(sources.take_batch(), vec![(big, counted)]);
        assert_eq!(sources.take_batch().len(), 1);
    }

    #[tokio::test]
    async fn unresolved_codex_parent_fails_assembly_without_advancing_a_cursor() {
        let home = tempfile::TempDir::new().unwrap();
        let sessions = home.path().join("sessions");
        let child = write_jsonl(
            &sessions,
            "child.jsonl",
            json!({
                "type": "session_meta",
                "payload": { "id": "child", "parent_thread_id": "missing" }
            }),
        );
        let mut body = std::fs::read_to_string(&child).unwrap();
        body.push_str("not json\n{\"cut\":\n");
        std::fs::write(&child, body).unwrap();
        let store = CursorStore::open_in_memory("org").unwrap();
        let mut report = SourceReport::default();
        let mut sources = FactSources::discover(
            &[sessions],
            AgentSource::Codex,
            &store,
            ImportWindow::first_incremental(24 * 60 * 60 * 1000),
            false,
            false,
            &mut report,
        )
        .unwrap();
        let mut files_read = 0;

        let units = sources
            .next_batch(&GitRemoteCache::new(), &store, &mut report, &mut files_read)
            .await
            .unwrap();
        assert!(units.is_empty());
        assert_eq!(report.failed, 1);
        assert_eq!(
            report.skipped_lines, 2,
            "a failed assembly still reports its skipped lines"
        );
        assert!(report
            .first_error
            .as_deref()
            .is_some_and(|error| error.contains("unavailable")));
        assert_eq!(files_read, 0);
        assert!(store
            .get(AgentSource::Codex, child.to_str().unwrap())
            .unwrap()
            .is_none());
    }
}
