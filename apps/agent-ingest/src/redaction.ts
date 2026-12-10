import { AGENT_INGEST_LIMITS } from '@trace-flow/types';
import { redactText, truncateUtf8Bytes } from '@trace-flow/utils';

/**
 * Server-side re-redaction backstop. The Rust Collector parser (3a) is the primary redactor; this
 * is defense in depth at the trust boundary — the Worker never trusts that the client redacted, so
 * it re-runs the shared canary corpus (`fixtures/redaction-canary.json`) over every free-text field.
 *
 * Two outcomes, matching the canary's `expect`:
 *  - **mask**: the secret is replaced in place, surrounding structure kept (Bearer header, home dir).
 *  - **drop**: a high-confidence credential pattern matched, so the WHOLE field is withheld (`''`).
 *
 * Pass order is load-bearing:
 *  1. Structure-preserving masks (Bearer header, home dir) run first. An `Authorization: Bearer
 *     sk-...` token would otherwise trip the `sk-` drop matcher and discard a field the canary says
 *     to keep; masking the Bearer value first neutralizes the token so the drop pass sees nothing.
 *  2. Drop matchers run next, on the still-raw credential text. The general PII pass (step 3) would
 *     mangle a slack token's digit groups or a dotenv URL's `user@host` into `[REDACTED]`, breaking
 *     the high-confidence credential shape so the drop matcher could no longer recognize it.
 *  3. Residual PII (cards, email, SSN, IP, phone) is masked last, only on a field we are keeping.
 */

const REDACTED = '[REDACTED]';

export const MAX_COMMAND_EXCERPT = AGENT_INGEST_LIMITS.maxCommandExcerptBytes;
export const MAX_ERROR_EXCERPT = AGENT_INGEST_LIMITS.maxErrorExcerptBytes;
export const MAX_NAVIGATION_HINT_EXCERPT = AGENT_INGEST_LIMITS.maxStoredNavigationHintBytes;
export const MAX_TOOL_EXCERPT_TOTAL = AGENT_INGEST_LIMITS.maxToolExcerptBytes;

/** Mask matchers keep the field; each replaces its capture and counts one toward `dropped`. */
const HOME_PATH_PATTERN = /(\/(?:Users|home)\/)([^/\s]+)/g;

// `Authorization: Bearer <token>` — masked in place so the token can't trip a drop matcher.
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*(?=\s|$|[^A-Za-z0-9\-._~+/=])/gi;

const CRED_VAR = String.raw`(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|PGPASS|MYSQL_PWD|SECRET|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY|SIGNING_?KEY|MASTER_?KEY|ENCRYPTION_?KEY)[A-Z0-9_]*|(?:[A-Z0-9_]*_)?TOKEN(?:_(?:VALUE|KEY|SECRET))?)`;
const VAL_ANY = String.raw`(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s"';&|]+)`;
const VAL_IN_DQUOTE = String.raw`(?:""|'')*(?:'(?:[^'\\]|\\.)+'|[^\s"';&|]+)`;
const VAL_IN_SQUOTE = String.raw`(?:""|'')*(?:"(?:[^"\\]|\\.)+"|[^\s"';&|]+)`;

/**
 * Drop matchers withhold the entire field on any match (a credential surviving anywhere in the
 * string means the field is untrustworthy). High-confidence, low-false-positive patterns only.
 */
const DROP_MATCHERS: RegExp[] = [
  // AWS access key id (AKIA/ASIA + 16 base32 chars).
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // AWS secret access key assignment (40-char base64-ish value).
  /aws_secret_access_key\s*[=:]\s*[A-Za-z0-9/+]{40}/gi,
  // GitHub fine-grained PAT (before the classic matcher; distinct prefix, may contain `_`).
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // GitHub classic PAT / OAuth / refresh / server tokens.
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
  // OpenAI-style API key (`sk-` + ≥ 20 chars). Bearer masking runs first so headers are kept.
  /\bsk-[A-Za-z0-9-]{20,}\b/g,
  // Slack tokens (bot/user/app/refresh/legacy).
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // Credentials embedded in a URL userinfo (`scheme://user:password@host`).
  /:\/\/[^:/?#@\s]+:[^@/?#\s]+@/g,
  // JWT (three base64url segments).
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  // PEM private key header (RSA/EC/OPENSSH/PKCS8).
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g,
  // `$HOME`-rooted path (home dir + the file it points at must not survive).
  /\$HOME(?:\/\S+)?/g,
  // Direct POSIX / cmd.exe / dotenv credential assignments (`VAR=VALUE`, no space around `=`,
  // including multiword quoted values, concatenated quotes like `PGPASSWORD=""'secret'`, and
  // brace-prefixed values like `PGPASSWORD=}"fixture phrase"`). Requires `=` directly adjacent to
  // the value so empty POSIX assignments (`PGPASSWORD= psql`, `sh -c 'PGPASSWORD= psql'`) do not
  // consume the command, and excludes `{` as a leading delimiter so `${PGPASSWORD=}` defaults are
  // handled separately.
  new RegExp(
    String.raw`(?:(?:^|[\s;&|(])${CRED_VAR}=${VAL_ANY}|"${CRED_VAR}=${VAL_IN_DQUOTE}|'${CRED_VAR}=${VAL_IN_SQUOTE})`,
    'gi',
  ),
  // Spaced assignments (`VAR = VALUE`, e.g., dotenv / INI / TOML / Python / SQL). Requires
  // horizontal whitespace before `=` so empty POSIX `PGPASSWORD= psql` never matches.
  new RegExp(
    String.raw`(?:(?:^|[\s;&|(])${CRED_VAR}[ \t]+=[ \t]*${VAL_ANY}|"${CRED_VAR}[ \t]+=[ \t]*${VAL_IN_DQUOTE}|'${CRED_VAR}[ \t]+=[ \t]*${VAL_IN_SQUOTE})`,
    'gi',
  ),
  // `cmd.exe` `set` assignments with leading whitespace in the value (`set VAR= value`), or
  // quoted `set "VAR=..."` values starting with characters excluded from `VAL_IN_DQUOTE`
  // (`set "VAR='secret"`, `set "VAR=&secret"`). Leading-space quoted `set "VAR= ..."` is handled
  // by `QUOTED_LEADING_SPACE_ASSIGN`. Preserves empty clears (`set VAR= && psql`,
  // `set "VAR=" && echo "ok"`).
  new RegExp(
    String.raw`(?:(?:^|[\s;&|(@])set[ \t]+${CRED_VAR}=[ \t]+(?:"")*(?:"(?:[^"\\]|\\.)+"|[^\s";&|]+)|"@?set[ \t]+${CRED_VAR}=[ \t]+[^\s";&|]+|'@?set[ \t]+${CRED_VAR}=[ \t]+[^\s';&|]+|(?:^|[\s;&|('"@])set[ \t]+"${CRED_VAR}=[;'&|])`,
    'gi',
  ),
  // PowerShell `$env:` / `${env:}` credential assignments (permits whitespace around `=`,
  // handles compact script blocks `&{$env:PGPASSWORD="fixture phrase";psql}`, preserves
  // empty `&{$env:PGPASSWORD=}`).
  new RegExp(
    String.raw`(?:^|[\s;&|("'{])(?:\$env:|\$\{env:)${CRED_VAR}\}?\s*=\s*(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|(?:[^\s"';&|}]|\}+[^\s"';&|}])[^\s"';&|]*)`,
    'gi',
  ),
  // POSIX parameter-expansion default assignments (`${PGPASSWORD=secret}`,
  // `${PGPASSWORD:=secret}`, and leading-space defaults like `${PGPASSWORD= secret}`),
  // preserving empty/whitespace-only defaults (`: "${PGPASSWORD=}"`, `:=`, `=   `).
  new RegExp(
    String.raw`\$\{${CRED_VAR}:?=\s*(?:""|'')*(?:"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s"'}]+)`,
    'gi',
  ),
];

// Quoted credential assignments whose value starts with horizontal whitespace (`"VAR= val"`,
// `'VAR= val'`), covering `env 'PGPASSWORD= secret'`, `export "PGPASSWORD= secret"`,
// `echo 'PGPASSWORD= secret' >> .env`, and `set "PGPASSWORD= secret"`. Checked alongside
// `isShellCPrefix` so POSIX shell `-c` scripts like `sh -c 'PGPASSWORD= psql'` stay preserved.
const QUOTED_LEADING_SPACE_ASSIGN = new RegExp(
  String.raw`(?:"${CRED_VAR}=[ \t]+[^"\s]|'${CRED_VAR}=[ \t]+[^'\s])`,
  'gi',
);

const POSIX_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh']);
const ENV_LONG_VALUE_FLAGS = new Set(['--unset', '--chdir', '--split-string', '--argv0']);
const ENV_BOOL_FLAGS = new Set(['-', '--ignore-environment', '--null', '--debug']);
const ENV_PREFIX_FLAGS = ['--unset=', '--chdir=', '--split-string=', '--argv0='];
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment']);
const TIMEOUT_LONG_VALUE_FLAGS = new Set(['--kill-after', '--signal']);
const TIMEOUT_BOOL_FLAGS = new Set(['--verbose', '--preserve-status', '--foreground']);
const SUDO_LONG_VALUE_FLAGS = new Set([
  '--user',
  '--group',
  '--chdir',
  '--host',
  '--prompt',
  '--role',
  '--chroot',
  '--type',
  '--command-timeout',
  '--other-user',
]);
const SUDO_BOOL_FLAGS = new Set([
  '--askpass',
  '--background',
  '--preserve-env',
  '--set-home',
  '--reset-timestamp',
  '--non-interactive',
  '--preserve-groups',
  '--stdin',
]);
const SUDO_PREFIX_FLAGS = [
  '--user=',
  '--group=',
  '--chdir=',
  '--host=',
  '--prompt=',
  '--role=',
  '--chroot=',
  '--type=',
  '--command-timeout=',
  '--other-user=',
  '--preserve-env=',
];
const SHELL_LONG_BOOL_FLAGS = new Set([
  '--login',
  '--noprofile',
  '--norc',
  '--posix',
  '--restricted',
  '--noediting',
  '--verbose',
  '--protected',
  '--debugger',
]);
const ENV_ASSIGNMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHORT_SHELL_FLAGS = /^[A-CE-Za-z0-9]+$/;
const NICE_ADJUSTMENT_FLAG = /^(?:-n-?\d+|--?\d+)$/;

function commandBasename(word: string): string {
  const slash = word.lastIndexOf('/');
  return slash === -1 ? word : word.slice(slash + 1);
}

function isEnvAssignmentWord(word: string): boolean {
  const eq = word.indexOf('=');
  return eq > 0 && ENV_ASSIGNMENT_NAME.test(word.slice(0, eq));
}

// Consumes one GNU/POSIX short-option token (e.g. `-i`, `-u FOO`, `-uFOO`, `-sTERM`, `-vsTERM`,
// `-nu root`). Boolean letters in `boolFlags` may be combined; a letter in `valueFlags` either
// takes the rest of the same token as its attached value or consumes the following word. Any
// unrecognized flag returns `null` so non-executing modes (`sudo -l`, `sudo -e`, etc.) fail closed.
function consumeShortWrapperFlag(
  words: readonly string[],
  idx: number,
  boolFlags: string,
  valueFlags: string,
): number | null {
  const w = words[idx];
  if (!w || !w.startsWith('-') || w.startsWith('--') || w.length <= 1) return null;
  const flags = w.slice(1);
  for (let pos = 0; pos < flags.length; pos += 1) {
    const ch = flags[pos]!;
    if (boolFlags.includes(ch)) continue;
    if (valueFlags.includes(ch)) {
      if (pos + 1 < flags.length) return idx + 1;
      return idx + 1 < words.length ? idx + 2 : null;
    }
    return null;
  }
  return idx + 1;
}

function isNoexecOptionName(opt: string): boolean {
  return opt.replace(/_/g, '').toLowerCase() === 'noexec';
}

// Unwraps leading env assignments and standard POSIX/Unix command-launching wrappers (`command`,
// `exec`, `env`, `nohup`, `time`, `nice`, `timeout`, `sudo`, `busybox`) using strict flag
// allowlists so non-executing modes (`sudo -l`, `sudo --list`, `sudo -e`, `command -v`, `--help`,
// `--version`) never qualify for the POSIX shell `-c` exemption.
function unwrapCommandWrappers(words: readonly string[]): number | null {
  let idx = 0;
  for (;;) {
    while (idx < words.length && isEnvAssignmentWord(words[idx]!)) idx += 1;
    const cmd = words[idx];
    if (!cmd) return null;

    switch (commandBasename(cmd)) {
      case 'env': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (ENV_LONG_VALUE_FLAGS.has(w)) {
            if (idx + 1 >= words.length) return null;
            idx += 2;
          } else if (
            ENV_BOOL_FLAGS.has(w) ||
            ENV_PREFIX_FLAGS.some((p) => w.startsWith(p)) ||
            isEnvAssignmentWord(w)
          ) {
            idx += 1;
          } else {
            const next = consumeShortWrapperFlag(words, idx, 'i0v', 'uCSa');
            if (next !== null) {
              idx = next;
            } else if (w.startsWith('-')) {
              return null;
            } else {
              break;
            }
          }
        }
        break;
      }
      case 'command': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (w === '-p') {
            idx += 1;
          } else if (w.startsWith('-')) {
            return null;
          } else {
            break;
          }
        }
        break;
      }
      case 'exec': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          const next = consumeShortWrapperFlag(words, idx, 'cl', 'a');
          if (next !== null) {
            idx = next;
          } else if (w.startsWith('-')) {
            return null;
          } else {
            break;
          }
        }
        break;
      }
      case 'nohup': {
        idx += 1;
        if (words[idx] === '--') idx += 1;
        break;
      }
      case 'busybox': {
        idx += 1;
        break;
      }
      case 'time': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (w === '-p') {
            idx += 1;
          } else if (w.startsWith('-')) {
            return null;
          } else {
            break;
          }
        }
        break;
      }
      case 'nice': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (NICE_VALUE_FLAGS.has(w)) {
            if (idx + 1 >= words.length) return null;
            idx += 2;
          } else if (w.startsWith('--adjustment=') || NICE_ADJUSTMENT_FLAG.test(w)) {
            idx += 1;
          } else if (w.startsWith('-')) {
            return null;
          } else {
            break;
          }
        }
        break;
      }
      case 'timeout': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (TIMEOUT_LONG_VALUE_FLAGS.has(w)) {
            if (idx + 1 >= words.length) return null;
            idx += 2;
          } else if (
            TIMEOUT_BOOL_FLAGS.has(w) ||
            w.startsWith('--kill-after=') ||
            w.startsWith('--signal=')
          ) {
            idx += 1;
          } else {
            const next = consumeShortWrapperFlag(words, idx, 'v', 'ks');
            if (next !== null) {
              idx = next;
            } else if (w.startsWith('-')) {
              return null;
            } else {
              break;
            }
          }
        }
        // `timeout` requires one duration operand before the wrapped command.
        const duration = words[idx];
        if (!duration || duration.startsWith('-')) return null;
        idx += 1;
        break;
      }
      case 'sudo': {
        idx += 1;
        while (idx < words.length) {
          const w = words[idx]!;
          if (w === '--') {
            idx += 1;
            break;
          }
          if (SUDO_LONG_VALUE_FLAGS.has(w)) {
            if (idx + 1 >= words.length) return null;
            idx += 2;
          } else if (
            SUDO_BOOL_FLAGS.has(w) ||
            SUDO_PREFIX_FLAGS.some((p) => w.startsWith(p)) ||
            isEnvAssignmentWord(w)
          ) {
            idx += 1;
          } else {
            const next = consumeShortWrapperFlag(words, idx, 'AbEHknNPS', 'ugCDprRtTU');
            if (next !== null) {
              idx = next;
            } else if (w.startsWith('-')) {
              return null;
            } else {
              break;
            }
          }
        }
        break;
      }
      default:
        return idx;
    }
  }
}

// Returns true when `prefix` ends with a POSIX shell `-c` invocation whose next argument is the
// script string (e.g. `sh -c `, `command sh -c `, `bash -o pipefail -c `, `bash -oc pipefail `,
// `bash --rcfile "project settings/bashrc" -c `).
function isShellCPrefix(prefix: string): boolean {
  if (!prefix.endsWith(' ') && !prefix.endsWith('\t')) return false;

  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (const ch of prefix) {
    if (escaped) {
      current += ch;
      inWord = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      else current += ch;
    } else if (ch === '\\') {
      escaped = true;
      inWord = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === '\n' || ch === '\r') {
      words.length = 0;
      current = '';
      inWord = false;
    } else if (ch === ' ' || ch === '\t') {
      if (inWord) {
        words.push(current);
        current = '';
        inWord = false;
      }
    } else {
      current += ch;
      inWord = true;
    }
  }

  if (quote !== null || escaped || inWord) return false;

  const idx = unwrapCommandWrappers(words);
  if (idx === null) return false;

  const cmd = words[idx];
  if (!cmd || !POSIX_SHELL_NAMES.has(commandBasename(cmd))) return false;

  let sawC = false;
  let i = idx + 1;
  while (i < words.length) {
    const w = words[i]!;
    if (w === '--') return sawC && i + 1 === words.length;
    if (w === '--rcfile' || w === '--init-file') {
      if (i + 1 >= words.length) return false;
      i += 2;
    } else if (
      SHELL_LONG_BOOL_FLAGS.has(w) ||
      w.startsWith('--rcfile=') ||
      w.startsWith('--init-file=')
    ) {
      i += 1;
    } else if ((w.startsWith('-') || w.startsWith('+')) && w.length > 1 && !w.startsWith('--')) {
      const flags = w.slice(1);
      const enabling = w.startsWith('-');
      if (!SHORT_SHELL_FLAGS.test(flags) || (enabling && flags.includes('n'))) return false;
      if (enabling && flags.includes('c')) sawC = true;
      let nextArg = i + 1;
      for (const ch of flags) {
        if (ch === 'o' || ch === 'O') {
          const opt = words[nextArg];
          if (!opt) return false;
          if (enabling && ch === 'o' && isNoexecOptionName(opt)) return false;
          nextArg += 1;
        }
      }
      i = nextArg;
    } else {
      return false;
    }
  }

  return sawC;
}

interface RedactionResult {
  value: string;
  /** How many sensitive matches were dropped or masked; feeds the fact's `dropped_sensitive`. */
  dropped: number;
}

/**
 * Masks or drops sensitive substrings in a single free-text field. Returns the cleaned value (`''`
 * if any drop matcher fired) and a count of sensitive hits to fold into `dropped_sensitive`.
 */
export function redactField(input: string): RedactionResult {
  if (!input) return { value: input, dropped: 0 };

  let value = input;
  let dropped = 0;

  // 1. Structure-preserving masks — Bearer header value, then home directory (keep the path shape).
  value = value.replace(BEARER_PATTERN, () => {
    dropped += 1;
    return `Bearer ${REDACTED}`;
  });
  value = value.replace(HOME_PATH_PATTERN, (_m, prefix: string) => {
    dropped += 1;
    return `${prefix}${REDACTED}`;
  });

  // 2. Drop pass — any credential match withholds the whole field (runs before the PII mask so the
  //    credential shape is still intact).
  let shouldDrop = false;
  for (const pattern of DROP_MATCHERS) {
    const matches = value.match(pattern);
    if (matches) {
      dropped += matches.length;
      shouldDrop = true;
    }
  }
  for (const match of value.matchAll(QUOTED_LEADING_SPACE_ASSIGN)) {
    if (!isShellCPrefix(value.slice(0, match.index))) {
      dropped += 1;
      shouldDrop = true;
    }
  }
  if (shouldDrop) return { value: '', dropped };

  // 3. Residual PII mask (cards, email, SSN, IP, phone) on the kept field. Each redactText hit adds
  //    one `[REDACTED]` marker, so the count of newly-introduced markers is the number of PII items.
  const piiRedacted = redactText(value);
  if (piiRedacted !== value) {
    dropped += countMarkers(piiRedacted) - countMarkers(value);
    value = piiRedacted;
  }
  return { value, dropped };
}

/** Counts `[REDACTED]` markers so a PII pass can report how many items it masked. */
function countMarkers(text: string): number {
  return text.split(REDACTED).length - 1;
}

/** Truncates an already-redacted excerpt to its UTF-8 byte cap. */
export function capExcerpt(text: string, maxBytes: number): string {
  return truncateUtf8Bytes(text, maxBytes);
}
