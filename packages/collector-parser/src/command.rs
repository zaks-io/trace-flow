// SPDX-License-Identifier: Apache-2.0
// Adapted from otto-parser/src/parser/derive_facts.rs `command_family` (~/src/otto, 2026-05-25).
// Diverged deliberately: otto emits a *two-part* family ("git push", "npm install") from a hardcoded
// allowlist of programs — an invented taxonomy the Trace Flow ADR never defines and explicitly avoids.
// Trace Flow splits a command into program + subcommand and sets `command_family = command_program`
// (the documented program-as-family resolution), so the failure leaderboard groups by program with no
// curated family list to drift. The contract sample (`collector-contracts/src/sample.rs`) pins the
// shape: `git push origin HEAD` => program `git`, subcommand `push`, family `git`.
// Trace Flow owns the contract, IDs, pricing, redaction, and storage around this code.

//! Command classification for Tool Event facts. `classify_command` turns a raw shell command into the
//! `command_program` / `command_subcommand` / `command_family` triple on `AgentToolEventFact`. It is
//! mechanical argv parsing, not a curated taxonomy: `family == program`.

/// The program/subcommand/family split for one shell command. All three are `String` (never
/// `Option`) to match the `AgentToolEventFact` columns; an empty command yields three empty strings.
/// `family` is always equal to `program` — the program-as-family resolution — so the leaderboard
/// groups by program without an invented family list.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CommandClassification {
    pub program: String,
    pub subcommand: String,
    pub family: String,
}

/// Returns the trailing path component of a token, so `/usr/bin/git` and `git` both classify as
/// `git`. A token with no separator is returned unchanged.
fn program_name(token: &str) -> &str {
    token.rsplit(['/', '\\']).next().unwrap_or(token)
}

/// Classifies a raw shell command into program / subcommand / family.
///
/// `program` is the basename of the first whitespace-delimited token; `family` equals it. `subcommand`
/// is the second token only when it reads as a verb rather than a flag or a path (it does not start
/// with `-` and contains no path separator), so `git push` yields `push` while `ls -la` and
/// `cat ./x` yield no subcommand. Shell wrappers and leading `KEY=value` env assignments are **not**
/// unwrapped here — that is a deliberate scope boundary (a future enrichment), kept out so this stays
/// mechanical parsing rather than command-shape heuristics.
pub fn classify_command(command: &str) -> CommandClassification {
    let mut tokens = command.split_whitespace();
    let Some(first) = tokens.next() else {
        return CommandClassification::default();
    };
    let program = program_name(first).to_string();
    let subcommand = match tokens.next() {
        Some(second) if !second.starts_with('-') && !second.contains(['/', '\\']) => {
            second.to_string()
        }
        _ => String::new(),
    };
    CommandClassification {
        family: program.clone(),
        program,
        subcommand,
    }
}

/// Structural column bounds — strictly below `AGENT_INGEST_LIMITS.maxFactStringBytes` (2048 B)
/// so a long quoted shell argument can never cause ingest to reject an otherwise valid session.
const MAX_COMMAND_PROGRAM_BYTES: usize = 256;
const MAX_COMMAND_SUBCOMMAND_BYTES: usize = 128;

/// True when a shell token is a leading `NAME=value` environment assignment (POSIX identifier or
/// PowerShell `$env:NAME` followed by `=`). Values can hold inline credentials (`API_KEY=sk-...`),
/// so secret-safe classification skips these before reading the executable name.
fn is_env_assignment(token: &str) -> bool {
    let Some((raw_name, _)) = token.split_once('=') else {
        return false;
    };
    // Use boundary-checked `.get(..)` so non-ASCII variable names can never panic on slicing.
    let name = if raw_name
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("$env:"))
    {
        &raw_name[5..]
    } else if raw_name
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("${env:"))
        && raw_name.ends_with('}')
    {
        &raw_name[6..raw_name.len() - 1]
    } else {
        raw_name
    };
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Splits a shell command into quote-aware tokens so a quoted assignment such as
/// `APP_LABEL="two words" psql` remains a single `KEY=value` token rather than spilling the second
/// quoted word into `command_program`. Preserves literal backslashes before ordinary characters so
/// Windows executable paths (`"C:\Program Files\Git\bin\git.exe"`) retain their path separators.
fn split_shell_tokens(command: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = command.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        if in_double {
            match ch {
                '\\' if chars.peek() == Some(&'"') => {
                    chars.next();
                    current.push('"');
                }
                '"' => in_double = false,
                _ => current.push(ch),
            }
            continue;
        }
        match ch {
            '\\' if chars
                .peek()
                .is_some_and(|next| next.is_whitespace() || matches!(*next, '"' | '\'')) =>
            {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            '\'' => in_single = true,
            '"' => in_double = true,
            c if c.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Classifies an already-redacted shell command while ensuring inline env assignments, masked
/// tokens, or oversized quoted arguments never leak into or blow `command_program`,
/// `command_family`, or `command_subcommand`.
///
/// Callers must pass the output of [`crate::redaction::redact_field`] so any command containing a
/// high-confidence credential was already dropped to `""`. Leading `KEY=value` assignments (even
/// multiword quoted ones) are skipped before classifying the executable; any multiword,
/// assignment-shaped, masked, or oversized argument leaves `subcommand` empty.
pub fn classify_redacted_command(redacted_command: &str) -> CommandClassification {
    let owned_tokens = split_shell_tokens(redacted_command);
    let mut tokens = owned_tokens
        .iter()
        .map(String::as_str)
        .skip_while(|token| is_env_assignment(token));
    let Some(first) = tokens.next() else {
        return CommandClassification::default();
    };
    if first.contains('=') || first.contains("[REDACTED]") {
        return CommandClassification::default();
    }
    let program = program_name(first);
    if program.is_empty()
        || program.len() > MAX_COMMAND_PROGRAM_BYTES
        || program.chars().any(char::is_whitespace)
    {
        return CommandClassification::default();
    }
    let subcommand = match tokens.next() {
        Some(second)
            if !second.starts_with('-')
                && !second.contains(['/', '\\', '='])
                && !second.contains("[REDACTED]")
                && !second.chars().any(char::is_whitespace)
                && second.len() <= MAX_COMMAND_SUBCOMMAND_BYTES =>
        {
            second.to_string()
        }
        _ => String::new(),
    };
    let program = program.to_string();
    CommandClassification {
        family: program.clone(),
        program,
        subcommand,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_contract_sample() {
        // `collector-contracts/src/sample.rs`: git push origin HEAD => git / push / git.
        let c = classify_command("git push origin HEAD");
        assert_eq!(c.program, "git");
        assert_eq!(c.subcommand, "push");
        assert_eq!(c.family, "git");
    }

    #[test]
    fn family_always_equals_program() {
        for cmd in [
            "npm install",
            "cargo test --workspace",
            "ls",
            "rm -rf build",
        ] {
            let c = classify_command(cmd);
            assert_eq!(
                c.family, c.program,
                "family must mirror program for `{cmd}`"
            );
        }
    }

    #[test]
    fn strips_a_leading_path_to_the_basename() {
        let c = classify_command("/usr/local/bin/node script.js");
        assert_eq!(c.program, "node");
        assert_eq!(c.family, "node");
        // Known limitation of mechanical parsing: `script.js` is semantically an argument, but it has
        // no separator and no leading `-`, so the heuristic classifies it as the subcommand.
        assert_eq!(c.subcommand, "script.js");
    }

    #[test]
    fn a_flag_second_token_is_not_a_subcommand() {
        let c = classify_command("ls -la");
        assert_eq!(c.program, "ls");
        assert_eq!(c.subcommand, "");
    }

    #[test]
    fn a_path_second_token_is_not_a_subcommand() {
        let c = classify_command("cat ./src/main.rs");
        assert_eq!(c.program, "cat");
        assert_eq!(c.subcommand, "");
    }

    #[test]
    fn single_token_command_has_no_subcommand() {
        let c = classify_command("pwd");
        assert_eq!(c.program, "pwd");
        assert_eq!(c.subcommand, "");
        assert_eq!(c.family, "pwd");
    }

    #[test]
    fn empty_command_yields_all_empty() {
        assert_eq!(classify_command(""), CommandClassification::default());
        assert_eq!(classify_command("   "), CommandClassification::default());
    }

    #[test]
    fn collapses_extra_whitespace() {
        let c = classify_command("  git   status  ");
        assert_eq!(c.program, "git");
        assert_eq!(c.subcommand, "status");
    }

    #[test]
    fn env_prefix_is_not_unwrapped_by_design() {
        // Documented scope boundary: a leading KEY=value is treated as the program, not stripped. The
        // future enrichment that unwraps wrappers/env will change this; the test pins today's behavior.
        let c = classify_command("NODE_ENV=production npm run build");
        assert_eq!(c.program, "NODE_ENV=production");
        assert_eq!(c.subcommand, "npm");
    }

    #[test]
    fn redacted_classifier_skips_env_assignments_and_rejects_assignment_subcommands() {
        let c =
            classify_redacted_command(r#"APP_LABEL="two words" NODE_ENV=test curl -s https://x"#);
        assert_eq!(c.program, "curl");
        assert_eq!(c.family, "curl");
        assert_eq!(c.subcommand, "");

        let c = classify_redacted_command("env VAR='multi word' curl https://x");
        assert_eq!(c.program, "env");
        assert_eq!(c.family, "env");
        assert_eq!(c.subcommand, "");

        let c = classify_redacted_command(r#"FOO="unclosed multi word"#);
        assert_eq!(c, CommandClassification::default());

        let c = classify_redacted_command("echo [REDACTED]");
        assert_eq!(c.program, "echo");
        assert_eq!(c.subcommand, "");

        assert_eq!(
            classify_redacted_command(""),
            CommandClassification::default()
        );
    }

    #[test]
    fn redacted_classifier_preserves_quoted_windows_paths_and_drops_oversized_or_multiword_args() {
        let win = classify_redacted_command(r#""C:\Program Files\Git\bin\git.exe" status"#);
        assert_eq!(win.program, "git.exe");
        assert_eq!(win.family, "git.exe");
        assert_eq!(win.subcommand, "status");

        let unquoted_win = classify_redacted_command(r"C:\Tools\git.exe diff");
        assert_eq!(unquoted_win.program, "git.exe");
        assert_eq!(unquoted_win.subcommand, "diff");

        let multiword = classify_redacted_command(r#"echo "hello world from shell""#);
        assert_eq!(multiword.program, "echo");
        assert_eq!(multiword.subcommand, "");

        let long_arg = format!(r#"echo "{}""#, "a".repeat(3000));
        let oversized = classify_redacted_command(&long_arg);
        assert_eq!(oversized.program, "echo");
        assert_eq!(oversized.subcommand, "");

        // Non-ASCII assignment names must never panic during prefix inspection.
        let unicode_var = classify_redacted_command("設計値=hello git status");
        assert_eq!(unicode_var, CommandClassification::default());
        let unicode_ps = classify_redacted_command("$env:設計=1 psql");
        assert_eq!(unicode_ps, CommandClassification::default());
    }
}
