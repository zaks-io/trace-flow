// SPDX-License-Identifier: Apache-2.0
// Vendored and refactored from otto-parser/src/parser/redaction.rs (~/src/otto, 2026-05-25).
// The drop/mask policy and pattern set are aligned with apps/agent-ingest/src/redaction.ts (task 2b)
// so the Collector (primary redactor) and the ingest Worker (backstop) redact the shared canary
// corpus identically — the two trust-boundary layers must not drift.
// Trace Flow owns the contract, IDs, pricing, redaction, and storage around this code.

//! Field-level secret/PII redaction. `redact_field` is the unit the parser runs over every free-text
//! excerpt before it leaves the machine; its drop-vs-mask decision and counter mirror the TS
//! `redactField` so the same `fixtures/redaction-canary.json` passes on both sides.

use std::sync::LazyLock;

use regex::{Captures, Regex, RegexBuilder};

const REDACTED: &str = "[REDACTED]";
/// Bounds per-regex lazy DFA cache growth so long-lived collector processes stay lightweight.
const REGEX_DFA_SIZE_LIMIT: usize = 64 * 1024;

fn compile_regex(pattern: &str, name: &str) -> Regex {
    RegexBuilder::new(pattern)
        .dfa_size_limit(REGEX_DFA_SIZE_LIMIT)
        .build()
        .expect(name)
}

/// Outcome of redacting one free-text field.
///
/// `value` is the cleaned text, or empty when a high-confidence credential forced a whole-field drop
/// (a secret surviving anywhere makes the field untrustworthy). `dropped` is the number of sensitive
/// hits the caller folds into a fact's `dropped_sensitive` counter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redaction {
    pub value: String,
    pub dropped: u32,
}

// --- Structure-preserving masks (keep the field, neutralize the secret in place) ---

/// `Authorization: Bearer <token>` — masked first so the token can't trip a `sk-` drop matcher and
/// discard a header the canary says to keep. The `regex` crate has no lookahead, but the char class
/// excludes whitespace, so `+` stops at the token boundary on its own.
static BEARER_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| compile_regex(r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*", "bearer pattern"));

/// `/Users/<name>/` or `/home/<name>/` — masks the username, keeps the path shape.
static HOME_PATH_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| compile_regex(r"(/(?:Users|home)/)([^/\s]+)", "home path pattern"));

// --- Drop matchers (a match withholds the whole field; high-confidence, low-false-positive only) ---

const CRED_VAR_PATTERN: &str = r"(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|PGPASS|MYSQL_PWD|SECRET|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY)[A-Z0-9_]*|(?:[A-Z0-9_]*_)?TOKEN(?:_(?:VALUE|KEY|SECRET))?)";

static DROP_MATCHERS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    const VAL_ANY: &str = r#"(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s"';&|]+)"#;
    const VAL_IN_DQUOTE: &str = r#"(?:""|'')*(?:'(?:[^'\\]|\\.)+'|[^\s"';&|]+)"#;
    const VAL_IN_SQUOTE: &str = r#"(?:""|'')*(?:"(?:[^"\\]|\\.)+"|[^\s"';&|]+)"#;

    [
        // AWS access key id (AKIA/ASIA + 16 base32 chars).
        r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b".to_string(),
        // AWS secret access key assignment (40-char base64-ish value).
        r"(?i)aws_secret_access_key\s*[=:]\s*[A-Za-z0-9/+]{40}".to_string(),
        // GitHub fine-grained PAT (distinct prefix, may contain `_`).
        r"\bgithub_pat_[A-Za-z0-9_]{20,}\b".to_string(),
        // GitHub classic PAT / OAuth / refresh / server tokens.
        r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b".to_string(),
        // OpenAI-style API key (`sk-` + >= 20 chars). Bearer masking runs first so headers are kept.
        r"\bsk-[A-Za-z0-9-]{20,}\b".to_string(),
        // Slack tokens (bot/user/app/refresh/legacy).
        r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b".to_string(),
        // Credentials embedded in a URL userinfo (`scheme://user:password@host`).
        r"://[^:/?#@\s]+:[^@/?#\s]+@".to_string(),
        // JWT (three base64url segments).
        r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b".to_string(),
        // PEM private key header (RSA/EC/OPENSSH/PKCS8).
        r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----".to_string(),
        // `$HOME`-rooted path (home dir and the file it points at must not survive).
        r"\$HOME(?:/\S+)?".to_string(),
        // Direct POSIX / cmd.exe / dotenv credential assignments (`VAR=VALUE`, no space around `=`,
        // including multiword quoted values, concatenated quotes like `PGPASSWORD=""'secret'`, and
        // brace-prefixed values like `PGPASSWORD=}"fixture phrase"`). Requires `=` directly adjacent
        // to the value so empty POSIX assignments (`PGPASSWORD= psql`, `sh -c 'PGPASSWORD= psql'`)
        // do not consume the command, and excludes `{` as a leading delimiter so `${PGPASSWORD=}`
        // defaults are handled separately.
        format!(
            r#"(?i)(?:(?:^|[\s;&|(]){CRED_VAR_PATTERN}={VAL_ANY}|"{CRED_VAR_PATTERN}={VAL_IN_DQUOTE}|'{CRED_VAR_PATTERN}={VAL_IN_SQUOTE})"#
        ),
        // Spaced assignments (`VAR = VALUE`, e.g., dotenv / INI / TOML / Python / SQL). Requires
        // horizontal whitespace before `=` so empty POSIX `PGPASSWORD= psql` never matches.
        format!(
            r#"(?i)(?:(?:^|[\s;&|(]){CRED_VAR_PATTERN}[ \t]+=[ \t]*{VAL_ANY}|"{CRED_VAR_PATTERN}[ \t]+=[ \t]*{VAL_IN_DQUOTE}|'{CRED_VAR_PATTERN}[ \t]+=[ \t]*{VAL_IN_SQUOTE})"#
        ),
        // `cmd.exe` `set` assignments with leading whitespace in the value (`set VAR= value`),
        // or quoted `set "VAR=..."` values starting with characters excluded from `VAL_IN_DQUOTE`
        // (`set "VAR='secret"`, `set "VAR=&secret"`). Leading-space quoted `set "VAR= ..."` is
        // handled by `QUOTED_LEADING_SPACE_ASSIGN`. Preserves empty clears (`set VAR= && psql`,
        // `set "VAR=" && echo "ok"`).
        format!(
            r#"(?i)(?:(?:^|[\s;&|(@])set[ \t]+{CRED_VAR_PATTERN}=[ \t]+(?:"")*(?:"(?:[^"\\]|\\.)+"|[^\s";&|]+)|"@?set[ \t]+{CRED_VAR_PATTERN}=[ \t]+[^\s";&|]+|'@?set[ \t]+{CRED_VAR_PATTERN}=[ \t]+[^\s';&|]+|(?:^|[\s;&|('"@])set[ \t]+"{CRED_VAR_PATTERN}=[;'&|])"#
        ),
        // PowerShell `$env:` / `${env:}` credential assignments (permits whitespace around `=`,
        // handles compact script blocks `&{$env:PGPASSWORD="fixture phrase";psql}`, preserves
        // empty `&{$env:PGPASSWORD=}`).
        format!(
            r#"(?i)(?:^|[\s;&|("'{{])(?:\$env:|\$\{{env:){CRED_VAR_PATTERN}\}}?\s*=\s*(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|(?:[^\s"';&|}}]|\}}+[^\s"';&|}}])[^\s"';&|]*)"#
        ),
        // POSIX parameter-expansion default assignments (`${PGPASSWORD=secret}`,
        // `${PGPASSWORD:=secret}`, and leading-space defaults like `${PGPASSWORD= secret}`),
        // preserving empty/whitespace-only defaults (`: "${PGPASSWORD=}"`, `:=`, `=   `).
        format!(
            r#"(?i)\$\{{{CRED_VAR_PATTERN}:?=\s*(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s"'}}]+)"#
        ),
    ]
    .into_iter()
    .map(|src| compile_regex(&src, "drop matcher"))
    .collect()
});

/// Quoted credential assignments whose value starts with horizontal whitespace (`"VAR= val"`,
/// `'VAR= val'`), covering `env 'PGPASSWORD= secret'`, `export "PGPASSWORD= secret"`,
/// `echo 'PGPASSWORD= secret' >> .env`, and `set "PGPASSWORD= secret"`. Checked alongside
/// `is_shell_c_prefix` so POSIX shell `-c` scripts like `sh -c 'PGPASSWORD= psql'` stay preserved.
static QUOTED_LEADING_SPACE_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        &format!(r#"(?i)(?:"{CRED_VAR_PATTERN}=[ \t]+[^"\s]|'{CRED_VAR_PATTERN}=[ \t]+[^'\s])"#),
        "quoted leading-space assignment matcher",
    )
});

fn command_basename(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or(word)
}

fn is_env_assignment_word(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Consumes one GNU/POSIX short-option token (e.g. `-i`, `-u FOO`, `-uFOO`, `-sTERM`, `-vsTERM`,
/// `-nu root`). Boolean letters in `bool_flags` may be combined; a letter in `value_flags` either
/// takes the rest of the same token as its attached value or consumes the following word. Any
/// unrecognized flag returns `None` so non-executing modes (`sudo -l`, `sudo -e`, etc.) fail closed.
fn consume_short_wrapper_flag(
    words: &[String],
    idx: usize,
    bool_flags: &[u8],
    value_flags: &[u8],
) -> Option<usize> {
    let w = words.get(idx)?.as_str();
    if !w.starts_with('-') || w.starts_with("--") || w.len() <= 1 {
        return None;
    }
    let bytes = &w.as_bytes()[1..];
    for (pos, b) in bytes.iter().enumerate() {
        if bool_flags.contains(b) {
            continue;
        }
        if value_flags.contains(b) {
            return if pos + 1 < bytes.len() {
                Some(idx + 1)
            } else if idx + 1 < words.len() {
                Some(idx + 2)
            } else {
                None
            };
        }
        return None;
    }
    Some(idx + 1)
}

fn is_noexec_option_name(opt: &str) -> bool {
    let mut normalized = [0u8; 6];
    let mut len = 0;
    for b in opt.bytes() {
        if b == b'_' {
            continue;
        }
        if len >= normalized.len() {
            return false;
        }
        normalized[len] = b.to_ascii_lowercase();
        len += 1;
    }
    len == 6 && &normalized == b"noexec"
}

fn is_nice_adjustment_flag(word: &str) -> bool {
    let digits = if let Some(rest) = word.strip_prefix("-n") {
        rest.strip_prefix('-').unwrap_or(rest)
    } else if let Some(rest) = word.strip_prefix("--") {
        rest
    } else if let Some(rest) = word.strip_prefix('-') {
        rest
    } else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Unwraps leading env assignments and standard POSIX/Unix command-launching wrappers
/// (`command`, `exec`, `env`, `nohup`, `time`, `nice`, `timeout`, `sudo`, `busybox`) using strict
/// flag allowlists so non-executing modes (`sudo -l`, `sudo --list`, `sudo -e`, `command -v`,
/// `--help`, `--version`) never qualify for the POSIX shell `-c` exemption.
fn unwrap_command_wrappers(words: &[String]) -> Option<usize> {
    let mut idx = 0;
    loop {
        while idx < words.len() && is_env_assignment_word(&words[idx]) {
            idx += 1;
        }
        let cmd = words.get(idx)?;
        match command_basename(cmd) {
            "env" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(w, "--unset" | "--chdir" | "--argv0") {
                        if idx + 1 >= words.len() {
                            return None;
                        }
                        idx += 2;
                    } else if w == "-"
                        || matches!(w, "--ignore-environment" | "--null" | "--debug")
                        || w.starts_with("--unset=")
                        || w.starts_with("--chdir=")
                        || w.starts_with("--argv0=")
                        || is_env_assignment_word(w)
                    {
                        idx += 1;
                    } else if let Some(next) =
                        consume_short_wrapper_flag(words, idx, b"i0v", b"uCa")
                    {
                        idx = next;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            "command" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if w == "-p" {
                        idx += 1;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            "exec" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if let Some(next) = consume_short_wrapper_flag(words, idx, b"cl", b"a") {
                        idx = next;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            "nohup" => {
                idx += 1;
                if words.get(idx).map(String::as_str) == Some("--") {
                    idx += 1;
                }
            }
            "busybox" => {
                idx += 1;
            }
            "time" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if w == "-p" {
                        idx += 1;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            "nice" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(w, "-n" | "--adjustment") {
                        if idx + 1 >= words.len() {
                            return None;
                        }
                        idx += 2;
                    } else if w.starts_with("--adjustment=") || is_nice_adjustment_flag(w) {
                        idx += 1;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            "timeout" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(w, "--kill-after" | "--signal") {
                        if idx + 1 >= words.len() {
                            return None;
                        }
                        idx += 2;
                    } else if matches!(w, "--verbose" | "--preserve-status" | "--foreground")
                        || w.starts_with("--kill-after=")
                        || w.starts_with("--signal=")
                    {
                        idx += 1;
                    } else if let Some(next) = consume_short_wrapper_flag(words, idx, b"v", b"ks") {
                        idx = next;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
                // `timeout` requires one duration operand before the wrapped command.
                if words.get(idx).is_none_or(|w| w.starts_with('-')) {
                    return None;
                }
                idx += 1;
            }
            "sudo" => {
                idx += 1;
                while idx < words.len() {
                    let w = words[idx].as_str();
                    if w == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(
                        w,
                        "--user"
                            | "--group"
                            | "--chdir"
                            | "--host"
                            | "--prompt"
                            | "--role"
                            | "--chroot"
                            | "--type"
                            | "--command-timeout"
                            | "--other-user"
                    ) {
                        if idx + 1 >= words.len() {
                            return None;
                        }
                        idx += 2;
                    } else if matches!(
                        w,
                        "--askpass"
                            | "--background"
                            | "--preserve-env"
                            | "--set-home"
                            | "--reset-timestamp"
                            | "--non-interactive"
                            | "--preserve-groups"
                            | "--stdin"
                    ) || w.starts_with("--user=")
                        || w.starts_with("--group=")
                        || w.starts_with("--chdir=")
                        || w.starts_with("--host=")
                        || w.starts_with("--prompt=")
                        || w.starts_with("--role=")
                        || w.starts_with("--chroot=")
                        || w.starts_with("--type=")
                        || w.starts_with("--command-timeout=")
                        || w.starts_with("--other-user=")
                        || w.starts_with("--preserve-env=")
                        || is_env_assignment_word(w)
                    {
                        idx += 1;
                    } else if let Some(next) =
                        consume_short_wrapper_flag(words, idx, b"AbEHknNPS", b"ugCDprRtTU")
                    {
                        idx = next;
                    } else if w.starts_with('-') {
                        return None;
                    } else {
                        break;
                    }
                }
            }
            _ => return Some(idx),
        }
    }
}

/// Returns true when `prefix` ends with a POSIX shell `-c` invocation whose next argument is the
/// script string (e.g. `sh -c `, `command sh -c `, `bash -o pipefail -c `, `bash -oc pipefail `,
/// `bash --rcfile "project settings/bashrc" -c `).
fn is_shell_c_prefix(prefix: &str) -> bool {
    if !prefix.ends_with([' ', '\t']) {
        return false;
    }

    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let mut escaped = false;

    for ch in prefix.chars() {
        if escaped {
            current.push(ch);
            in_word = true;
            escaped = false;
            continue;
        }
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            Some('"') => {
                if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            _ => match ch {
                '\\' => {
                    escaped = true;
                    in_word = true;
                }
                '\'' | '"' => {
                    quote = Some(ch);
                    in_word = true;
                }
                ';' | '&' | '|' | '(' | '\n' | '\r' => {
                    words.clear();
                    current.clear();
                    in_word = false;
                }
                ' ' | '\t' => {
                    if in_word {
                        words.push(std::mem::take(&mut current));
                        in_word = false;
                    }
                }
                _ => {
                    current.push(ch);
                    in_word = true;
                }
            },
        }
    }

    if quote.is_some() || escaped || in_word {
        return false;
    }

    let Some(idx) = unwrap_command_wrappers(&words) else {
        return false;
    };

    let Some(cmd) = words.get(idx) else {
        return false;
    };
    if !matches!(
        command_basename(cmd),
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "ash" | "mksh"
    ) {
        return false;
    }

    let mut saw_c = false;
    let mut i = idx + 1;
    while i < words.len() {
        let w = words[i].as_str();
        if w == "--" {
            return saw_c && i + 1 == words.len();
        }
        if matches!(w, "--rcfile" | "--init-file") {
            if i + 1 >= words.len() {
                return false;
            }
            i += 2;
        } else if matches!(
            w,
            "--login"
                | "--noprofile"
                | "--norc"
                | "--posix"
                | "--restricted"
                | "--noediting"
                | "--verbose"
                | "--protected"
                | "--debugger"
        ) || w.starts_with("--rcfile=")
            || w.starts_with("--init-file=")
        {
            i += 1;
        } else if (w.starts_with('-') || w.starts_with('+')) && w.len() > 1 && !w.starts_with("--")
        {
            let flags = &w[1..];
            let enabling = w.starts_with('-');
            if !flags
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() && b != b'D' && !(enabling && b == b'n'))
            {
                return false;
            }
            if enabling && flags.contains('c') {
                saw_c = true;
            }
            let mut next_arg = i + 1;
            for b in flags.bytes() {
                if b == b'o' || b == b'O' {
                    let Some(opt) = words.get(next_arg) else {
                        return false;
                    };
                    if enabling && b == b'o' && is_noexec_option_name(opt) {
                        return false;
                    }
                    next_arg += 1;
                }
            }
            i = next_arg;
        } else {
            return false;
        }
    }

    saw_c
}

// --- Residual PII masks (run last, only on a field we are keeping) ---

static CARD_CANDIDATE: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        r"\b(?:\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{0,7}|\d{13,19})\b",
        "card pattern",
    )
});
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
        "email",
    )
});
static SSN: LazyLock<Regex> = LazyLock::new(|| compile_regex(r"\b\d{3}-\d{2}-\d{4}\b", "ssn"));
static IPV4: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b",
        "ipv4",
    )
});
/// US-style phone numbers. The TS pattern uses a `(?<![A-Za-z0-9])` lookbehind the `regex` crate
/// can't express, so capture the leading boundary char and re-emit it around the mask instead.
/// Unprefixed numbers need a separator: bare ten-digit runs are usually timestamps or ids.
/// Keep in sync with PHONE_PATTERN in packages/utils/src/redaction.ts.
static PHONE: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        r"(^|[^A-Za-z0-9])((?:\+1[\s.-]?\d{3}[-.\s]?\d{3}[-.\s]?\d{4}|(?:\(\d{3}\)\s*|\d{3}[-.\s])\d{3}[-.\s]?\d{4}|\d{6}[-.\s]\d{4}))\b",
        "phone",
    )
});
/// JSON-ish quoted value after a sensitive key — masks the value, keeps the key and quotes.
static SENSITIVE_JSON_VALUE: LazyLock<Regex> = LazyLock::new(|| {
    compile_regex(
        r#"(?i)("(?:api_key|apikey|access_token|refresh_token|client_secret|password|secret|token|authorization|auth_token|private_key|x_api_key|x-api-key)"\s*:\s*")((?:[^"\\]|\\.)*)(")"#,
        "sensitive json value",
    )
});

/// Masks or drops sensitive substrings in a single free-text field.
///
/// Pass order is load-bearing: structure-preserving masks first (so a `Bearer sk-...` header is kept,
/// not dropped), then the credential drop pass on the still-raw text (the PII pass would mangle a
/// token's shape so the drop matcher could no longer recognize it), then residual PII on a kept field.
pub fn redact_field(input: &str) -> Redaction {
    if input.is_empty() {
        return Redaction {
            value: String::new(),
            dropped: 0,
        };
    }

    let mut dropped: u32 = 0;

    let step1 = BEARER_PATTERN.replace_all(input, |_: &Captures| {
        dropped += 1;
        format!("Bearer {REDACTED}")
    });
    let step2 = HOME_PATH_PATTERN.replace_all(&step1, |caps: &Captures| {
        dropped += 1;
        format!("{}{REDACTED}", &caps[1])
    });
    let mut value = step2.into_owned();

    let mut should_drop = false;
    for pattern in DROP_MATCHERS.iter() {
        let hits = pattern.find_iter(&value).count();
        if hits > 0 {
            dropped += hits as u32;
            should_drop = true;
        }
    }
    for m in QUOTED_LEADING_SPACE_ASSIGN.find_iter(&value) {
        if !is_shell_c_prefix(&value[..m.start()]) {
            dropped += 1;
            should_drop = true;
        }
    }
    if should_drop {
        return Redaction {
            value: String::new(),
            dropped,
        };
    }

    let before = count_markers(&value);
    let piied = redact_pii(&value);
    if piied != value {
        dropped += count_markers(&piied).saturating_sub(before);
        value = piied;
    }

    Redaction { value, dropped }
}

/// Residual-PII pass mirroring the TS `redactText`: cards (Luhn-gated), email, SSN, IPv4, phone, and
/// sensitive JSON values. Bearer/home are already handled by `redact_field`, so they are not repeated.
fn redact_pii(text: &str) -> String {
    let mut out = redact_credit_cards(text);
    out = EMAIL.replace_all(&out, REDACTED).into_owned();
    out = SSN.replace_all(&out, REDACTED).into_owned();
    out = IPV4.replace_all(&out, REDACTED).into_owned();
    out = PHONE.replace_all(&out, "${1}[REDACTED]").into_owned();
    out = SENSITIVE_JSON_VALUE
        .replace_all(&out, "${1}[REDACTED]${3}")
        .into_owned();
    out
}

/// Masks only digit runs that pass a Luhn check, so long non-card numbers (timestamps, ids) survive.
fn redact_credit_cards(text: &str) -> String {
    CARD_CANDIDATE
        .replace_all(text, |caps: &Captures| {
            let slice = &caps[0];
            let digits: String = slice.chars().filter(char::is_ascii_digit).collect();
            if (13..=19).contains(&digits.len()) && luhn_valid(&digits) {
                REDACTED.to_string()
            } else {
                slice.to_string()
            }
        })
        .into_owned()
}

/// Luhn checksum over a digit-only string.
fn luhn_valid(digits: &str) -> bool {
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    let mut sum = 0u32;
    let mut alt = false;
    for ch in digits.bytes().rev() {
        if !ch.is_ascii_digit() {
            return false;
        }
        let mut n = u32::from(ch - b'0');
        if alt {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
        alt = !alt;
    }
    sum.is_multiple_of(10)
}

/// Counts `[REDACTED]` markers so the PII pass can report how many items it masked.
fn count_markers(text: &str) -> u32 {
    text.matches(REDACTED).count() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_is_untouched_with_zero_drops() {
        assert_eq!(
            redact_field("git status --short"),
            Redaction {
                value: "git status --short".to_string(),
                dropped: 0
            }
        );
    }

    #[test]
    fn empty_input_passes_through() {
        assert_eq!(
            redact_field(""),
            Redaction {
                value: String::new(),
                dropped: 0
            }
        );
    }

    #[test]
    fn drops_the_whole_field_on_a_credential() {
        let r = redact_field("export OPENAI_API_KEY=sk-aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789");
        assert_eq!(r.value, "");
        assert!(r.dropped >= 1);
    }

    #[test]
    fn drops_quoted_credential_bearing_shell_assignments_without_affecting_benign_env_vars() {
        for sensitive in [
            r#"PGPASSWORD="fixture phrase" psql -c "select 1""#,
            "PGPASSWORD='two words' psql",
            r#"PGPASSWORD=""'fixture_secret' psql -c "select 1""#,
            r#"PGPASSWORD=}"fixture phrase" psql"#,
            "echo 'PGPASSWORD = fixture_phrase' >> .env",
            "echo 'PGPASSWORD= fixture_phrase' >> .env",
            r#"echo "PGPASSWORD = fixture_phrase" >> .env"#,
            r#"echo "PGPASSWORD= fixture_phrase" >> .env"#,
            "env 'PGPASSWORD= fixture_phrase' psql -c 'select 1'",
            "env -S echo sh -c 'PGPASSWORD= fixture_phrase'",
            "env -Secho sh -c 'PGPASSWORD= fixture_phrase'",
            "env --split-string=echo sh -c 'PGPASSWORD= fixture_phrase'",
            "echo sh -c 'PGPASSWORD= fixture_phrase' >> .env",
            "command -v sh -c 'PGPASSWORD= fixture_phrase'",
            "sudo -l sh -c 'PGPASSWORD= fixture_phrase'",
            "sudo --list sh -c 'PGPASSWORD= fixture_phrase'",
            "sudo -e sh -c 'PGPASSWORD= fixture_phrase'",
            "bash --version -c 'PGPASSWORD= fixture_phrase'",
            "bash -D -c 'PGPASSWORD= fixture_phrase'",
            "bash -n -c 'PGPASSWORD= fixture_phrase'",
            "bash -o noexec -c 'PGPASSWORD= fixture_phrase'",
            "bash -co noexec 'PGPASSWORD= fixture_phrase'",
            r#"export "PGPASSWORD= fixture_phrase""#,
            r#"sh -c 'env "PGPASSWORD= fixture_phrase" psql'"#,
            r#"PGPASSWORD = "fixture phrase""#,
            r#"set PGPASSWORD= fixture_phrase && psql -c "select 1""#,
            r#"set PGPASSWORD= 'fixture_phrase && psql"#,
            r#"set "PGPASSWORD= fixture_phrase" && psql"#,
            r#"set "PGPASSWORD= 'fixture_phrase" && psql"#,
            r#"cmd /c "set PGPASSWORD= fixture_phrase && psql""#,
            r#"cmd /c "set "PGPASSWORD= fixture_phrase" && psql""#,
            r#": "${PGPASSWORD=fallback_secret}""#,
            r#": "${PGPASSWORD:=fixture_phrase}""#,
            r#": "${PGPASSWORD= fixture_phrase}""#,
            r#": "${PGPASSWORD:= fixture_phrase}""#,
            r#"$env:PGPASSWORD = "fixture phrase"; psql -c "select 1""#,
            r#"&{$env:PGPASSWORD=secret}"#,
            r#"${env:API_KEY}='secret value'; curl https://api.example.com"#,
            "CUSTOM_SECRET=plainval curl https://api.example.com",
            r#"export API_TOKEN="alpha beta" && curl https://api.example.com"#,
        ] {
            let r = redact_field(sensitive);
            assert_eq!(r.value, "", "expected drop for `{sensitive}`");
            assert!(r.dropped >= 1, "expected drop count for `{sensitive}`");
        }

        for benign in [
            "NODE_ENV=production npm run build",
            "PWD=/work/repo ls",
            "MAX_TOKENS=4096 bun test",
            r#"APP_LABEL="two words" psql"#,
            r#"PGPASSWORD= psql -c "select 1""#,
            "sh -c 'PGPASSWORD= psql'",
            r#"sh -c "PGPASSWORD= psql""#,
            "command sh -c 'PGPASSWORD= psql'",
            "command -p bash -o pipefail -c 'PGPASSWORD= psql'",
            "exec sh -c 'PGPASSWORD= psql'",
            "sudo -u postgres bash -c 'PGPASSWORD= psql'",
            "sudo -upostgres bash -c 'PGPASSWORD= psql'",
            "timeout 30 bash -c 'PGPASSWORD= psql'",
            "timeout -sTERM 30 bash -c 'PGPASSWORD= psql'",
            "timeout -k5s -sTERM 30 bash -c 'PGPASSWORD= psql'",
            "bash -lc 'PGPASSWORD= psql -c \"select 1\"'",
            "bash -o pipefail -c 'PGPASSWORD= psql'",
            "bash -co pipefail 'PGPASSWORD= psql'",
            "bash -oc pipefail 'PGPASSWORD= psql'",
            "bash -c -o pipefail 'PGPASSWORD= psql'",
            r#"bash --rcfile "project settings/bashrc" -c 'PGPASSWORD= psql'"#,
            "echo ok && sh -c 'PGPASSWORD= psql'",
            r#"PGPASSWORD="" psql -c "select 1""#,
            "set PGPASSWORD= && psql",
            r#"set "PGPASSWORD=" && echo "ok""#,
            r#"cmd /c "set PGPASSWORD= && psql""#,
            r#"cmd /c "set "PGPASSWORD=" && psql""#,
            "echo 'PGPASSWORD =' >> .env",
            "echo 'PGPASSWORD=' >> .env",
            r#"echo "PGPASSWORD =" && echo "ok""#,
            r#": "${PGPASSWORD=}""#,
            r#": "${PGPASSWORD:=}""#,
            r#": "${PGPASSWORD=   }""#,
            "&{$env:PGPASSWORD=}",
        ] {
            let r = redact_field(benign);
            assert_eq!(r.value, benign, "unexpected redaction for `{benign}`");
            assert_eq!(r.dropped, 0);
        }
    }

    #[test]
    fn masks_a_bearer_header_without_dropping_it() {
        let r = redact_field("Authorization: Bearer sk-proj-aBcD1234EfGh5678IjKl9012MnOp");
        assert!(!r.value.is_empty());
        assert!(!r.value.contains("sk-proj"));
        assert_eq!(r.value, "Authorization: Bearer [REDACTED]");
        assert_eq!(r.dropped, 1);
    }

    #[test]
    fn masks_a_home_path_username_keeping_the_shape() {
        let r = redact_field("/Users/janedoe/.aws/credentials");
        assert_eq!(r.value, "/Users/[REDACTED]/.aws/credentials");
        assert_eq!(r.dropped, 1);
    }

    #[test]
    fn masks_email_but_keeps_the_surrounding_text() {
        let r = redact_field("contact jane.doe@example.com for access");
        assert_eq!(r.value, "contact [REDACTED] for access");
        assert_eq!(r.dropped, 1);
    }

    #[test]
    fn masks_a_luhn_valid_card_but_keeps_an_invalid_run() {
        // 4111111111111111 is the canonical Luhn-valid Visa test number. The shared card pattern can
        // absorb a trailing separator, so assert the number is gone rather than exact whitespace.
        let masked = redact_field("pay 4111111111111111 now");
        assert!(!masked.value.contains("4111111111111111"));
        assert!(masked.value.contains(REDACTED));
        assert_eq!(masked.dropped, 1);
        // Flipping the last check digit breaks Luhn, so the run is left intact.
        let kept = redact_field("ref 4111111111111112 ok");
        assert_eq!(kept.value, "ref 4111111111111112 ok");
        assert_eq!(kept.dropped, 0);
    }

    #[test]
    fn masks_separated_phone_numbers_but_keeps_bare_ten_digit_runs() {
        assert_eq!(redact_field("call 415-555-0100").value, "call [REDACTED]");
        assert_eq!(redact_field("call (415) 5550100").value, "call [REDACTED]");
        assert_eq!(redact_field("call +14155550100").value, "call [REDACTED]");
        let kept = redact_field("gen-1727100000-AbCd at 1727100000");
        assert_eq!(kept.value, "gen-1727100000-AbCd at 1727100000");
        assert_eq!(kept.dropped, 0);
    }
}
