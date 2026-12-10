// SPDX-License-Identifier: Apache-2.0
// Adapted from otto-sync's `files.rs` (the `walk_files` / `mtime_to_ms` / oldest-first sort) and the
// change-detection half of `engine.rs::cursor_indicates_unchanged` + `hash_head_text` / `head_text` /
// `utf8_prefix` (~/src/otto, 2026-05-25). The selection here reads the *local SQLite* `CursorStore`
// instead of otto's server-returned sync-start cursors — Trace Flow keeps cursor state on-disk (ADR
// "Local state"). Trace Flow owns the contract, IDs, pricing, redaction, and storage around this code.

//! Transcript discovery: the **scan + selection** half of the sync pass.
//!
//! [`walk_transcripts`] enumerates and stats the transcript files under a root; [`select_changed`]
//! narrows that list to the files a pass should actually read — those inside the [`ImportWindow`] that
//! are new or changed since their stored [`FileCursor`]. The read + parse + [`SyncUnit`] assembly is
//! the next 3d leaf; this module decides only *which* files, never opening one except to confirm the
//! head hash.
//!
//! **Whole-file read, delta fact send (ADR / otto).** A cursor records the file's size, mtime, and
//! head-hash at the last successful ingest; "unchanged" means all three still match. A changed file is
//! re-read in full so JSONL record boundaries and session-level assembly stay correct, then the sync
//! cycle sends only new or changed fact hashes. `byte_offset` is therefore the file *size* at last
//! ingest, used only for this test.
//!
//! I/O here is synchronous to match the synchronous [`CursorStore`]; the embedder runs a pass off its
//! hot path. The walk is best-effort: an unreadable entry is skipped and counted on
//! [`DiscoveryWalk::skipped_errors`] so the embedder can hold the incremental watermark. Only a
//! [`CursorStore`] failure — a broken local DB — aborts a selection.

use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::time::SystemTime;

use collector_contracts::AgentSource;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use walkdir::WalkDir;

use crate::cursor::{CursorStore, CursorStoreError};
use crate::import::ImportWindow;
use crate::transcript_file::{is_compressed, is_transcript_name, open_text, plain_path};

/// The first 4096 chars are enough to fingerprint an in-place rewrite (a transcript's header changes
/// when the session is replaced); hashing the whole file every scan would be wasteful.
const HEAD_HASH_CHAR_LIMIT: usize = 4096;
/// UTF-8 encodes a `char` in at most four bytes, so this many bytes always covers `HEAD_HASH_CHAR_LIMIT`
/// chars regardless of content.
const MAX_UTF8_BYTES_PER_CHAR: usize = 4;

/// A transcript file the scan found, carrying the stats [`select_changed`] needs.
#[derive(Debug, Clone, PartialEq)]
pub struct DiscoveredFile {
    /// Absolute local path. Local-only — never uploaded.
    pub path: String,
    pub mtime_ms: f64,
    pub size_bytes: u64,
}

/// Stable, path-free class for a walk that skipped WalkDir or metadata errors.
pub const DISCOVERY_INCOMPLETE: &str = "discovery_incomplete";

/// Files found under one root, plus a count of skipped filesystem errors.
///
/// `skipped_errors` is the public incomplete signal. It is a count only — never a path, error
/// message, or transcript byte — so callers can hold the watermark without leaking local FS
/// details. A missing root is complete and empty (the normal first-run state). A root or
/// ancestor that cannot be probed is incomplete, so a permission error cannot look like
/// first-run and advance the watermark.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct DiscoveryWalk {
    pub files: Vec<DiscoveredFile>,
    pub skipped_errors: usize,
}

impl DiscoveryWalk {
    /// True when the walk skipped no WalkDir or metadata errors.
    pub fn is_complete(&self) -> bool {
        self.skipped_errors == 0
    }
}

/// Walk `root` and stat every `.jsonl` transcript file beneath it, sorted oldest-mtime-first (then by
/// path) so a partial pass makes progress on the oldest files first and the order is deterministic.
///
/// A missing root yields an empty complete walk — the normal first-run state before the agent has
/// written any transcript. A root that exists but cannot be probed (permission or metadata error
/// on the root or an ancestor) is incomplete. WalkDir and metadata failures are skipped rather
/// than failing the whole walk; they increment [`DiscoveryWalk::skipped_errors`] so the embedder
/// can keep those files in the next incremental window instead of advancing the watermark.
pub fn walk_transcripts(root: &Path) -> DiscoveryWalk {
    walk_transcripts_filtered(root, None)
}

/// Source-aware transcript walk.
///
/// - **Antigravity**: matches only `transcript.jsonl` and skips `chunks/` (ignoring
///   `transcript_full.jsonl` and chunk sidecars so conversations are never double-counted).
/// - **Muse**: matches only `session.jsonl` and skips `.msp-view*` cache directories.
/// - **Claude / Codex / Cursor**: matches all `.jsonl` (and `.jsonl.zst` when no plain sibling
///   exists), identical to [`walk_transcripts`].
pub fn walk_transcripts_for(root: &Path, source: AgentSource) -> DiscoveryWalk {
    walk_transcripts_filtered(root, Some(source))
}

fn should_descend(entry: &walkdir::DirEntry, source: Option<AgentSource>) -> bool {
    if entry.depth() == 0 || !entry.file_type().is_dir() {
        return true;
    }
    let Some(name) = entry.file_name().to_str() else {
        return true;
    };
    match source {
        Some(AgentSource::Antigravity) => name != "chunks",
        Some(AgentSource::Muse) => !name.starts_with(".msp-view"),
        _ => true,
    }
}

fn matches_source_file(name: &str, source: Option<AgentSource>) -> bool {
    match source {
        Some(AgentSource::Antigravity) => name == "transcript.jsonl",
        Some(AgentSource::Muse) => name == "session.jsonl",
        _ => is_transcript_name(name),
    }
}

fn walk_transcripts_filtered(root: &Path, source: Option<AgentSource>) -> DiscoveryWalk {
    match root.try_exists() {
        Ok(false) => return DiscoveryWalk::default(),
        Ok(true) => {}
        Err(_) => {
            return DiscoveryWalk {
                skipped_errors: 1,
                ..DiscoveryWalk::default()
            };
        }
    }
    let mut files = Vec::new();
    let mut skipped_errors = 0;
    for entry in WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| should_descend(entry, source))
    {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                skipped_errors += 1;
                continue;
            }
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str() else {
            continue;
        };
        if !matches_source_file(name, source) {
            continue;
        }
        let Some(path) = entry.path().to_str() else {
            continue;
        };
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(_) => {
                skipped_errors += 1;
                continue;
            }
        };
        files.push(DiscoveredFile {
            path: path.to_string(),
            mtime_ms: mtime_to_ms(&meta),
            size_bytes: meta.len(),
        });
    }
    drop_compressed_duplicates(&mut files);
    files.sort_by(|a, b| {
        a.mtime_ms
            .total_cmp(&b.mtime_ms)
            .then_with(|| a.path.cmp(&b.path))
    });
    DiscoveryWalk {
        files,
        skipped_errors,
    }
}

/// While Codex is compressing a rollout, `<name>.jsonl` and `<name>.jsonl.zst` both exist. The plain
/// file is complete and the compressed one may still be partial, so the walk keeps only the plain one.
fn drop_compressed_duplicates(files: &mut Vec<DiscoveredFile>) {
    let plain: HashSet<String> = files
        .iter()
        .filter(|file| !is_compressed(&file.path))
        .map(|file| file.path.clone())
        .collect();
    files.retain(|file| plain_path(&file.path).is_none_or(|path| !plain.contains(path)));
}

/// Narrow `files` to those a pass should read: inside `window` and new-or-changed since their cursor.
///
/// A file is skipped only when its cursor matches on size **and** mtime is not newer **and** the head
/// hash still matches — otto's unchanged test — so an in-place rewrite that preserved size and mtime is
/// still caught by the hash. A `CursorStore` read error aborts the selection (the local DB is broken);
/// a head-hash *read* error does not — that file is conservatively treated as changed, and the next
/// leaf's full read surfaces any real I/O error per-file instead of stranding the whole batch.
pub fn select_changed(
    files: Vec<DiscoveredFile>,
    store: &CursorStore,
    source: AgentSource,
    window: ImportWindow,
) -> Result<Vec<DiscoveredFile>, CursorStoreError> {
    let mut selected = Vec::new();
    for file in files {
        if !window.includes(file.mtime_ms) {
            continue;
        }
        if is_changed(&file, store, source)? {
            selected.push(file);
        }
    }
    Ok(selected)
}

fn is_changed(
    file: &DiscoveredFile,
    store: &CursorStore,
    source: AgentSource,
) -> Result<bool, CursorStoreError> {
    let Some(cursor) = store.get(source, &file.path)? else {
        return Ok(true); // never ingested
    };
    // `>` not `>=`: a re-stat at the *same* mtime is not a change, so the head-hash check below is the
    // tie-breaker. Tightening this to `>=` would re-read every unchanged file every pass.
    if file.size_bytes != cursor.byte_offset || file.mtime_ms > cursor.mtime_ms {
        return Ok(true);
    }
    if cursor.content_hash_head.is_empty() {
        return Ok(true);
    }
    // Size and mtime say unchanged; confirm against the head hash to catch an in-place rewrite. If the
    // head can't be read, re-read the file — losing the skip is harmless, a wrong skip would drop data.
    match read_head_hash(&file.path) {
        Ok(head) => Ok(head != cursor.content_hash_head),
        Err(_) => Ok(true),
    }
}

/// `"sha256:"` + lowercase hex of the SHA-256 of `text`'s first [`HEAD_HASH_CHAR_LIMIT`] chars — the
/// stored cursor's `content_hash_head`. Same convention as the parser's content hashes; a stable
/// change-detection fingerprint, not a security boundary. The next leaf calls this on the full text it
/// reads so the cursor it writes matches what [`read_head_hash`] recomputes from disk on the next scan.
pub fn head_hash(text: &str) -> String {
    let head = head_text(text);
    let digest = Sha256::digest(head.as_bytes());
    let mut out = String::with_capacity("sha256:".len() + digest.len() * 2);
    out.push_str("sha256:");
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Read just enough of `path`'s text to hash its head, without loading the whole file. The buffer
/// holds the worst-case byte length of [`HEAD_HASH_CHAR_LIMIT`] chars, so the UTF-8 prefix always
/// contains every char [`head_hash`] needs. A compressed transcript hashes its decompressed head,
/// matching the hash assembly records.
fn read_head_hash(path: &str) -> std::io::Result<String> {
    let limit = (HEAD_HASH_CHAR_LIMIT * MAX_UTF8_BYTES_PER_CHAR) as u64;
    let mut buf = Vec::with_capacity(limit as usize);
    open_text(path)?.take(limit).read_to_end(&mut buf)?;
    Ok(head_hash(utf8_prefix(&buf)))
}

/// The longest valid UTF-8 prefix of `bytes` (a read may cut a multi-byte char; the dropped tail is
/// past `HEAD_HASH_CHAR_LIMIT` anyway, so the hash is unaffected).
fn utf8_prefix(bytes: &[u8]) -> &str {
    match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => std::str::from_utf8(&bytes[..err.valid_up_to()]).unwrap_or(""),
    }
}

fn head_text(text: &str) -> &str {
    match text.char_indices().nth(HEAD_HASH_CHAR_LIMIT) {
        Some((byte_idx, _)) => &text[..byte_idx],
        None => text,
    }
}

fn mtime_to_ms(meta: &std::fs::Metadata) -> f64 {
    let modified = meta
        .modified()
        .or_else(|_| meta.created())
        .unwrap_or_else(|_| SystemTime::now());
    modified
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cursor::FileCursor;
    use std::fs;
    use tempfile::TempDir;

    const MS_PER_DAY: i64 = 24 * 60 * 60 * 1000;

    /// A window that admits everything from the epoch onward, so window filtering is out of the way
    /// for the change-detection tests.
    fn open_window() -> ImportWindow {
        ImportWindow::first_incremental(MS_PER_DAY) // cutoff = 0
    }

    fn write(dir: &TempDir, name: &str, body: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, body).unwrap();
        path.to_str().unwrap().to_string()
    }

    /// Stat a path back into a `DiscoveredFile` the way the walk would, so cursors can be built to
    /// match (or deliberately mismatch) the real on-disk size/mtime.
    fn stat(path: &str) -> DiscoveredFile {
        let meta = fs::metadata(path).unwrap();
        DiscoveredFile {
            path: path.to_string(),
            mtime_ms: mtime_to_ms(&meta),
            size_bytes: meta.len(),
        }
    }

    fn matching_cursor(file: &DiscoveredFile, body: &str) -> FileCursor {
        FileCursor {
            file_path: file.path.clone(),
            mtime_ms: file.mtime_ms,
            byte_offset: file.size_bytes,
            content_hash_head: head_hash(body),
        }
    }

    #[test]
    fn walk_finds_nested_jsonl_and_skips_other_files() {
        let dir = TempDir::new().unwrap();
        write(&dir, "a.jsonl", "{}");
        write(&dir, "notes.txt", "ignore me");
        fs::create_dir(dir.path().join("proj")).unwrap();
        write(&dir, "proj/b.jsonl", "{}");

        let found = walk_transcripts(dir.path());
        assert!(found.is_complete());
        let names: Vec<_> = found
            .files
            .iter()
            .map(|f| {
                Path::new(&f.path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap()
            })
            .collect();
        assert_eq!(found.files.len(), 2);
        assert!(names.contains(&"a.jsonl"));
        assert!(names.contains(&"b.jsonl"));
        assert!(!names.contains(&"notes.txt"));
    }

    fn write_zst(dir: &TempDir, name: &str, body: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, zstd::bulk::compress(body.as_bytes(), 3).unwrap()).unwrap();
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn walk_finds_compressed_rollouts_and_prefers_a_plain_sibling() {
        let dir = TempDir::new().unwrap();
        write_zst(&dir, "idle.jsonl.zst", "{}\n");
        write(&dir, "compressing.jsonl", "{}\n");
        write_zst(&dir, "compressing.jsonl.zst", "{}\n");
        write_zst(&dir, "unrelated.zst", "{}\n");

        let found = walk_transcripts(dir.path());
        assert!(found.is_complete());
        let mut names: Vec<_> = found
            .files
            .iter()
            .map(|f| Path::new(&f.path).file_name().unwrap().to_str().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["compressing.jsonl", "idle.jsonl.zst"]);
    }

    #[test]
    fn a_compressed_file_is_compared_by_its_decompressed_head() {
        let dir = TempDir::new().unwrap();
        let body = "{\"version\":1}\n";
        let path = write_zst(&dir, "s.jsonl.zst", body);
        let file = stat(&path);
        let store = CursorStore::open_in_memory("org").unwrap();
        store
            .advance(AgentSource::Codex, &matching_cursor(&file, body))
            .unwrap();
        let unchanged = select_changed(
            vec![file.clone()],
            &store,
            AgentSource::Codex,
            open_window(),
        )
        .unwrap();
        assert!(unchanged.is_empty());

        let mut rewritten = matching_cursor(&file, body);
        rewritten.content_hash_head = head_hash("{\"version\":0}\n");
        store.advance(AgentSource::Codex, &rewritten).unwrap();
        let changed =
            select_changed(vec![file], &store, AgentSource::Codex, open_window()).unwrap();
        assert_eq!(changed.len(), 1);
    }

    #[test]
    fn walk_of_a_missing_root_is_empty() {
        let walk = walk_transcripts(Path::new("/no/such/dir/here"));
        assert!(walk.is_complete());
        assert!(walk.files.is_empty());
    }

    #[cfg(unix)]
    fn deny_listing(path: &std::path::Path) -> Option<RestorePerms> {
        use std::os::unix::fs::PermissionsExt;
        let restore = RestorePerms(path.to_path_buf());
        fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read_dir(path).is_err() {
            return Some(restore);
        }
        let uid = std::process::Command::new("id")
            .arg("-u")
            .output()
            .ok()
            .and_then(|out| String::from_utf8(out.stdout).ok());
        if uid.as_deref().map(str::trim) == Some("0") {
            return None;
        }
        panic!("chmod 000 did not deny listing on a non-root process");
    }

    #[cfg(unix)]
    struct RestorePerms(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for RestorePerms {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
    }

    #[cfg(unix)]
    #[test]
    fn walk_counts_unreadable_subtree_without_exposing_paths() {
        let dir = TempDir::new().unwrap();
        write(&dir, "visible.jsonl", "{}");
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("hidden.jsonl"), "{}").unwrap();
        let Some(restore) = deny_listing(&locked) else {
            return;
        };

        let walk = walk_transcripts(dir.path());
        drop(restore);

        assert!(!walk.is_complete());
        assert!(walk.skipped_errors >= 1);
        assert_eq!(walk.files.len(), 1);
        assert!(
            Path::new(&walk.files[0].path)
                .file_name()
                .and_then(|name| name.to_str())
                == Some("visible.jsonl")
        );
        // The public incomplete signal is a count and a class, never a path or transcript body.
        assert_eq!(DISCOVERY_INCOMPLETE, "discovery_incomplete");
        assert!(!DISCOVERY_INCOMPLETE.contains('/'));
        assert!(!DISCOVERY_INCOMPLETE.contains("hidden"));
        assert!(!DISCOVERY_INCOMPLETE.contains('{'));
    }

    #[cfg(unix)]
    #[test]
    fn walk_counts_unreadable_ancestor_as_incomplete_without_exposing_paths() {
        let dir = TempDir::new().unwrap();
        let ancestor = dir.path().join("hidden_parent");
        let root = ancestor.join("projects");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("session.jsonl"), "{}\n").unwrap();
        let Some(restore) = deny_listing(&ancestor) else {
            return;
        };

        let walk = walk_transcripts(&root);
        drop(restore);

        assert!(!walk.is_complete());
        assert_eq!(walk.skipped_errors, 1);
        assert!(walk.files.is_empty());
        assert_eq!(DISCOVERY_INCOMPLETE, "discovery_incomplete");
        assert!(!DISCOVERY_INCOMPLETE.contains('/'));
        assert!(!DISCOVERY_INCOMPLETE.contains("hidden_parent"));
        assert!(!DISCOVERY_INCOMPLETE.contains('{'));
    }

    #[test]
    fn a_file_with_no_cursor_is_selected() {
        let dir = TempDir::new().unwrap();
        let path = write(&dir, "s.jsonl", "{}\n");
        let store = CursorStore::open_in_memory("org").unwrap();

        let out = select_changed(
            vec![stat(&path)],
            &store,
            AgentSource::Claude,
            open_window(),
        )
        .unwrap();
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn an_unchanged_file_is_skipped() {
        let dir = TempDir::new().unwrap();
        let body = "{\"a\":1}\n";
        let path = write(&dir, "s.jsonl", body);
        let file = stat(&path);
        let store = CursorStore::open_in_memory("org").unwrap();
        store
            .advance(AgentSource::Claude, &matching_cursor(&file, body))
            .unwrap();

        let out = select_changed(vec![file], &store, AgentSource::Claude, open_window()).unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn a_grown_file_is_selected() {
        let dir = TempDir::new().unwrap();
        let body = "{\"a\":1}\n";
        let path = write(&dir, "s.jsonl", body);
        let file = stat(&path);
        let store = CursorStore::open_in_memory("org").unwrap();
        // Cursor recorded a smaller size than the file now has.
        let mut cursor = matching_cursor(&file, body);
        cursor.byte_offset = file.size_bytes - 1;
        store.advance(AgentSource::Claude, &cursor).unwrap();

        let out = select_changed(vec![file], &store, AgentSource::Claude, open_window()).unwrap();
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn a_file_with_a_newer_mtime_is_selected() {
        let dir = TempDir::new().unwrap();
        let body = "{\"a\":1}\n";
        let path = write(&dir, "s.jsonl", body);
        let file = stat(&path);
        let store = CursorStore::open_in_memory("org").unwrap();
        // Cursor's mtime is older than the file's current mtime.
        let mut cursor = matching_cursor(&file, body);
        cursor.mtime_ms = file.mtime_ms - 1.0;
        store.advance(AgentSource::Claude, &cursor).unwrap();

        let out = select_changed(vec![file], &store, AgentSource::Claude, open_window()).unwrap();
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn an_in_place_rewrite_that_preserved_size_and_mtime_is_caught_by_the_head_hash() {
        let dir = TempDir::new().unwrap();
        let body = "{\"version\":1}\n";
        let path = write(&dir, "s.jsonl", body);
        let file = stat(&path);
        let store = CursorStore::open_in_memory("org").unwrap();
        // Same size and mtime, but the head hash is from the *previous* content.
        let mut cursor = matching_cursor(&file, body);
        cursor.content_hash_head = head_hash("{\"version\":0}\n");
        store.advance(AgentSource::Claude, &cursor).unwrap();

        let out = select_changed(vec![file], &store, AgentSource::Claude, open_window()).unwrap();
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn files_outside_the_import_window_are_dropped_before_any_cursor_check() {
        let dir = TempDir::new().unwrap();
        let path = write(&dir, "s.jsonl", "{}\n");
        let file = stat(&path);
        // Window whose cutoff is after the file's mtime: first_incremental(start) cuts at start - 24h,
        // so a start two days past the file's mtime leaves the cutoff a day after it.
        let start = file.mtime_ms as i64 + 2 * MS_PER_DAY;
        let window = ImportWindow::first_incremental(start);
        let store = CursorStore::open_in_memory("org").unwrap();

        let out = select_changed(vec![file], &store, AgentSource::Claude, window).unwrap();
        assert!(out.is_empty());
    }

    #[test]
    fn head_hash_from_memory_matches_a_disk_read() {
        let dir = TempDir::new().unwrap();
        let body = "line one\nline two\n";
        let path = write(&dir, "s.jsonl", body);
        assert_eq!(read_head_hash(&path).unwrap(), head_hash(body));
        assert!(head_hash(body).starts_with("sha256:"));
    }

    #[test]
    fn antigravity_walk_selects_only_compact_transcript_jsonl() {
        let dir = TempDir::new().unwrap();
        let logs = dir
            .path()
            .join("conv-1")
            .join(".system_generated")
            .join("logs");
        let chunks = logs.join("chunks");
        fs::create_dir_all(&chunks).unwrap();
        fs::write(logs.join("transcript.jsonl"), "{}\n").unwrap();
        fs::write(logs.join("transcript_full.jsonl"), "{}\n").unwrap();
        fs::write(chunks.join("transcript.jsonl"), "{}\n").unwrap();

        let walk = walk_transcripts_for(dir.path(), AgentSource::Antigravity);
        assert!(walk.is_complete());
        assert_eq!(walk.files.len(), 1);
        assert!(
            Path::new(&walk.files[0].path).ends_with(Path::new("logs").join("transcript.jsonl"))
        );
    }

    #[test]
    fn muse_walk_selects_only_session_jsonl_and_skips_msp_views() {
        let dir = TempDir::new().unwrap();
        let day = dir.path().join("2026").join("12").join("10");
        let session = day.join("sess-1");
        let view = day.join(".msp-view-123");
        fs::create_dir_all(&session).unwrap();
        fs::create_dir_all(&view).unwrap();
        fs::write(session.join("session.jsonl"), "{}\n").unwrap();
        fs::write(session.join("other.jsonl"), "{}\n").unwrap();
        fs::write(view.join("session.jsonl"), "{}\n").unwrap();

        let walk = walk_transcripts_for(dir.path(), AgentSource::Muse);
        assert!(walk.is_complete());
        assert_eq!(walk.files.len(), 1);
        assert!(Path::new(&walk.files[0].path).ends_with(Path::new("sess-1").join("session.jsonl")));
    }
}
