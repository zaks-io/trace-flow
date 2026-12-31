// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Shared bounded-memory helpers for streaming JSONL session parsers.

//! Shared excerpt redaction, command/error classification, and PR-link accumulation for streaming
//! session parsers. Reuses the exact redaction, classification, and PR-link matchers from the
//! slice-based emitters so streaming and slice paths produce bit-for-bit identical facts.

use std::collections::HashSet;
use std::fmt;

use collector_contracts::enums::{
    AgentEventStatus, AgentNavigationHintCoverage, AgentNavigationKind, AgentToolErrorCategory,
    AgentToolErrorCoverage, PullRequestLinkConfidence, PullRequestLinkEvidence,
};
use collector_contracts::facts::AgentPullRequestLinkFact;
use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};

use crate::command::{classify_redacted_command, CommandClassification};
use crate::emit_pr_links::{parse_pr_links, PrLink};
use crate::redaction::redact_field;
use crate::session_context::SessionContext;
use crate::tool_signals::{
    classify_navigation, classify_tool_error, merge_error_categories, ToolErrorClassification,
};

pub(crate) const COMMAND_EXCERPT_CAP_BYTES: usize = 1024;
pub(crate) const ERROR_EXCERPT_CAP_BYTES: usize = 4096;
pub(crate) const NAVIGATION_HINT_CAP_BYTES: usize = 256;
pub(crate) const TOOL_EXCERPT_TOTAL_CAP_BYTES: usize = 5 * 1024;
/// Threshold above which error/tool-output text is pre-classified and redacted inline during
/// deserialization instead of cloning a multi-megabyte `String` alongside `serde_json`'s scratch
/// buffer.
pub(crate) const INLINE_ERROR_TEXT_CAP: usize = 64 * 1024;

/// Truncates `text` to at most `max_bytes` bytes on a UTF-8 char boundary.
pub(crate) fn cap_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

/// Pre-redacted and pre-classified shell command fields. Computed on the single line where the
/// command appears so raw multi-KB command strings are dropped immediately.
#[derive(Debug)]
pub(crate) struct PreparedCommand {
    pub(crate) classification: CommandClassification,
    pub(crate) command_excerpt: String,
    pub(crate) command_dropped: i64,
    pub(crate) is_navigation: bool,
    pub(crate) navigation_kind: AgentNavigationKind,
    pub(crate) navigation_hint_coverage: AgentNavigationHintCoverage,
    /// Already redacted and capped at `NAVIGATION_HINT_CAP_BYTES`. Further capped to the remaining
    /// `TOOL_EXCERPT_TOTAL_CAP_BYTES` budget once the tool result's `error_excerpt.len()` is known.
    pub(crate) navigation_path_hint: String,
    pub(crate) navigation_path_dropped: i64,
    pub(crate) navigation_pattern_hint: String,
    pub(crate) navigation_pattern_dropped: i64,
}

impl Default for PreparedCommand {
    fn default() -> Self {
        Self {
            classification: CommandClassification::default(),
            command_excerpt: String::new(),
            command_dropped: 0,
            is_navigation: false,
            navigation_kind: AgentNavigationKind::None,
            navigation_hint_coverage: AgentNavigationHintCoverage::Unknown,
            navigation_path_hint: String::new(),
            navigation_path_dropped: 0,
            navigation_pattern_hint: String::new(),
            navigation_pattern_dropped: 0,
        }
    }
}

impl PreparedCommand {
    /// Prepare a shell command (redacted before classification and navigation extraction).
    pub(crate) fn from_shell(command: Option<&str>) -> Self {
        let (redacted_command, command_excerpt, command_dropped) = match command {
            Some(raw) => {
                let redacted = redact_field(raw);
                let excerpt = cap_bytes(&redacted.value, COMMAND_EXCERPT_CAP_BYTES);
                (Some(redacted.value), excerpt, i64::from(redacted.dropped))
            }
            None => (None, String::new(), 0),
        };
        let redacted_ref = redacted_command
            .as_deref()
            .filter(|value| !value.is_empty());
        let classification = redacted_ref
            .map(classify_redacted_command)
            .unwrap_or_default();
        let navigation = classify_navigation(redacted_ref);
        let (navigation_path_hint, navigation_path_dropped) = redact_and_cap_opt(
            (!navigation.path_hint.is_empty()).then_some(navigation.path_hint.as_str()),
            NAVIGATION_HINT_CAP_BYTES,
        );
        let (navigation_pattern_hint, navigation_pattern_dropped) = redact_and_cap_opt(
            (!navigation.pattern_hint.is_empty()).then_some(navigation.pattern_hint.as_str()),
            NAVIGATION_HINT_CAP_BYTES,
        );
        Self {
            classification,
            command_excerpt,
            command_dropped,
            is_navigation: navigation.is_navigation,
            navigation_kind: navigation.kind,
            navigation_hint_coverage: navigation.hint_coverage,
            navigation_path_hint,
            navigation_path_dropped,
            navigation_pattern_hint,
            navigation_pattern_dropped,
        }
    }

    /// Prepare a non-shell command excerpt (e.g., Codex custom `exec` JS input): redacts and caps
    /// the command excerpt without shell command or navigation classification.
    pub(crate) fn from_non_shell_input(raw: &str) -> Self {
        let redacted = redact_field(raw);
        let command_excerpt = cap_bytes(&redacted.value, COMMAND_EXCERPT_CAP_BYTES);
        let nav = classify_navigation(None);
        Self {
            classification: CommandClassification::default(),
            command_excerpt,
            command_dropped: i64::from(redacted.dropped),
            is_navigation: nav.is_navigation,
            navigation_kind: nav.kind,
            navigation_hint_coverage: nav.hint_coverage,
            navigation_path_hint: String::new(),
            navigation_path_dropped: 0,
            navigation_pattern_hint: String::new(),
            navigation_pattern_dropped: 0,
        }
    }

    /// Apply the shared 5 KB total excerpt budget after `error_excerpt_len` is known.
    pub(crate) fn finish_hints(self, error_excerpt_len: usize) -> (String, String, i64) {
        let mut remaining = TOOL_EXCERPT_TOTAL_CAP_BYTES
            .saturating_sub(self.command_excerpt.len() + error_excerpt_len);
        let path_hint = cap_bytes(
            &self.navigation_path_hint,
            remaining.min(NAVIGATION_HINT_CAP_BYTES),
        );
        remaining = remaining.saturating_sub(path_hint.len());
        let pattern_hint = cap_bytes(
            &self.navigation_pattern_hint,
            remaining.min(NAVIGATION_HINT_CAP_BYTES),
        );
        let dropped =
            self.command_dropped + self.navigation_path_dropped + self.navigation_pattern_dropped;
        (path_hint, pattern_hint, dropped)
    }
}

/// Pre-classified and pre-redacted tool error fields, bounded to `ERROR_EXCERPT_CAP_BYTES`.
#[derive(Debug, Clone)]
pub(crate) struct PreparedError {
    pub(crate) category: AgentToolErrorCategory,
    pub(crate) coverage: AgentToolErrorCoverage,
    pub(crate) excerpt: String,
    pub(crate) dropped: i64,
}

impl PreparedError {
    pub(crate) fn from_failure(error_source: Option<&str>) -> Self {
        let ToolErrorClassification { category, coverage } =
            classify_tool_error(AgentEventStatus::Failure, error_source);
        let (excerpt, dropped) = redact_and_cap_opt(error_source, ERROR_EXCERPT_CAP_BYTES);
        Self {
            category,
            coverage,
            excerpt,
            dropped,
        }
    }

    pub(crate) fn non_failure() -> Self {
        Self {
            category: AgentToolErrorCategory::Unknown,
            coverage: AgentToolErrorCoverage::NotApplicable,
            excerpt: String::new(),
            dropped: 0,
        }
    }

    /// Combines two sequentially joined (`\n`-separated) failure parts while preserving leading
    /// excerpt bytes (up to `ERROR_EXCERPT_CAP_BYTES`), total `dropped` redactions, and
    /// highest-precedence error category.
    pub(crate) fn join_failure(self, next: Self) -> Self {
        let excerpt = if self.excerpt.is_empty() {
            next.excerpt
        } else if next.excerpt.is_empty() || self.excerpt.len() >= ERROR_EXCERPT_CAP_BYTES {
            self.excerpt
        } else {
            let mut combined = String::with_capacity(
                (self.excerpt.len() + 1 + next.excerpt.len()).min(ERROR_EXCERPT_CAP_BYTES + 4),
            );
            combined.push_str(&self.excerpt);
            combined.push('\n');
            combined.push_str(&next.excerpt);
            cap_bytes(&combined, ERROR_EXCERPT_CAP_BYTES)
        };
        let category = merge_error_categories(self.category, next.category);
        let coverage = if self.coverage == AgentToolErrorCoverage::Classified
            || next.coverage == AgentToolErrorCoverage::Classified
        {
            AgentToolErrorCoverage::Classified
        } else {
            self.coverage
        };
        Self {
            category,
            coverage,
            excerpt,
            dropped: self.dropped + next.dropped,
        }
    }
}

/// Holds a short trimmed error string (`<= INLINE_ERROR_TEXT_CAP`) lazily or a precomputed
/// [`PreparedError`] for oversized strings, avoiding cloning multi-megabyte error/output bodies.
#[derive(Debug, Default)]
pub(crate) enum ErrorTextOrPrepared {
    #[default]
    None,
    Raw(String),
    Prepared(PreparedError),
}

impl ErrorTextOrPrepared {
    pub(crate) fn from_trimmed_str(v: &str) -> Self {
        let trimmed = v.trim();
        if trimmed.is_empty() {
            Self::None
        } else if trimmed.len() <= INLINE_ERROR_TEXT_CAP {
            Self::Raw(trimmed.to_string())
        } else {
            Self::Prepared(PreparedError::from_failure(Some(trimmed)))
        }
    }

    pub(crate) fn is_some(&self) -> bool {
        !matches!(self, Self::None)
    }

    pub(crate) fn into_prepared_failure(self) -> Option<PreparedError> {
        match self {
            Self::None => None,
            Self::Raw(s) => Some(PreparedError::from_failure(Some(&s))),
            Self::Prepared(p) => Some(p),
        }
    }
}

impl<'de> Deserialize<'de> for ErrorTextOrPrepared {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ErrorTextOrPrepared;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::from_trimmed_str(v))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(ErrorTextOrPrepared::None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(ErrorTextOrPrepared::None)
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Zero-clone string visitor that extracts only canonical PR links directly inside `visit_str`.
#[derive(Default)]
pub(crate) struct PrLinksOnly(pub(crate) Option<Vec<PrLink>>);

impl<'de> Deserialize<'de> for PrLinksOnly {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = PrLinksOnly;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(Some(parse_pr_links(v))))
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(None))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(PrLinksOnly(None))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(PrLinksOnly(None))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(PrLinksOnly(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Zero-clone string visitor that extracts canonical PR links and emptiness flags directly inside
/// `visit_str`.
#[derive(Default)]
pub(crate) struct PrLinksAndNonEmpty {
    pub(crate) present: bool,
    pub(crate) nonempty_len: bool,
    pub(crate) nonempty_trimmed: bool,
    pub(crate) links: Vec<PrLink>,
}

impl<'de> Deserialize<'de> for PrLinksAndNonEmpty {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = PrLinksAndNonEmpty;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("any json value")
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty {
                    present: true,
                    nonempty_len: !v.is_empty(),
                    nonempty_trimmed: !v.trim().is_empty(),
                    links: parse_pr_links(v),
                })
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(PrLinksAndNonEmpty::default())
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(PrLinksAndNonEmpty::default())
            }
        }
        deserializer.deserialize_any(V)
    }
}

fn redact_and_cap_opt(raw: Option<&str>, cap: usize) -> (String, i64) {
    match raw {
        Some(text) => {
            let redacted = redact_field(text);
            (cap_bytes(&redacted.value, cap), i64::from(redacted.dropped))
        }
        None => (String::new(), 0),
    }
}

/// Compact pending PR link observation collected while streaming, before `SessionContext` is known.
#[derive(Debug)]
pub(crate) struct PendingPrLink {
    pub(crate) source_event_id: Option<String>,
    pub(crate) event_at: Option<i64>,
    pub(crate) host: String,
    pub(crate) owner: String,
    pub(crate) repo: String,
    pub(crate) number: i64,
    pub(crate) url: String,
    pub(crate) evidence: PullRequestLinkEvidence,
}

/// Streaming PR-link deduplicator (keyed on `(source_event_id, url)` in document order).
#[derive(Debug, Default)]
pub(crate) struct StreamingPrLinks {
    links: Vec<PendingPrLink>,
    seen: HashSet<(Option<String>, String)>,
}

impl StreamingPrLinks {
    pub(crate) fn push_links(
        &mut self,
        links: Vec<PrLink>,
        source_event_id: Option<&str>,
        event_at: Option<i64>,
        evidence: PullRequestLinkEvidence,
    ) {
        for link in links {
            let key = (source_event_id.map(str::to_string), link.url.clone());
            if !self.seen.insert(key) {
                continue;
            }
            self.links.push(PendingPrLink {
                source_event_id: source_event_id.map(str::to_string),
                event_at,
                host: link.host,
                owner: link.owner,
                repo: link.repo,
                number: link.number,
                url: link.url,
                evidence,
            });
        }
    }

    pub(crate) fn finish(
        self,
        ctx: &SessionContext,
        override_event_id: Option<&str>,
    ) -> Vec<AgentPullRequestLinkFact> {
        self.links
            .into_iter()
            .enumerate()
            .map(|(ordinal, link)| AgentPullRequestLinkFact {
                vendor_session_id: ctx.vendor_session_id.clone(),
                source_event_id: override_event_id
                    .map(str::to_string)
                    .or(link.source_event_id),
                stable_turn_index: ordinal as i64,
                event_at: link.event_at.or(ctx.vendor_started_at).unwrap_or(0),
                host: link.host,
                owner: link.owner,
                repo: link.repo,
                number: link.number,
                url: link.url,
                confidence: PullRequestLinkConfidence::High,
                evidence: link.evidence,
                dropped_sensitive: 0,
            })
            .collect()
    }
}
