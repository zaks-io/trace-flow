import { describe, it, expect } from 'vitest';
import canary from '../../../../fixtures/redaction-canary.json';
import { MAX_COMMAND_EXCERPT, capExcerpt, redactField } from '../redaction';

interface CanaryCase {
  name: string;
  category: string;
  input: string;
  secret: string;
  expect: 'drop' | 'mask';
}

const corpus = canary as { version: number; cases: CanaryCase[] };

describe('redaction canary corpus', () => {
  it('has the expected shape', () => {
    expect(corpus.version).toBe(1);
    expect(corpus.cases.length).toBeGreaterThanOrEqual(12);
  });

  for (const c of corpus.cases) {
    it(`${c.expect}s the ${c.name} secret and counts it`, () => {
      const { value, dropped } = redactField(c.input);

      // The planted secret must never survive, regardless of drop vs mask.
      expect(value).not.toContain(c.secret);
      // Every case plants exactly one secret, so the field records at least one redaction.
      expect(dropped).toBeGreaterThanOrEqual(1);

      if (c.expect === 'drop') {
        expect(value).toBe('');
      } else {
        // Mask keeps the surrounding structure: the field is not blanked.
        expect(value.length).toBeGreaterThan(0);
      }
    });
  }
});

describe('redactField', () => {
  it('returns clean text untouched with zero drops', () => {
    expect(redactField('git status --short')).toEqual({ value: 'git status --short', dropped: 0 });
  });

  it('passes empty input through', () => {
    expect(redactField('')).toEqual({ value: '', dropped: 0 });
  });

  it('drops quoted credential-bearing shell assignments without affecting benign env vars', () => {
    for (const sensitive of [
      'PGPASSWORD="fixture phrase" psql -c "select 1"',
      "PGPASSWORD='two words' psql",
      'PGPASSWORD=""\'fixture_secret\' psql -c "select 1"',
      'PGPASSWORD=}"fixture phrase" psql',
      "echo 'PGPASSWORD = fixture_phrase' >> .env",
      "echo 'PGPASSWORD= fixture_phrase' >> .env",
      'echo "PGPASSWORD = fixture_phrase" >> .env',
      'echo "PGPASSWORD= fixture_phrase" >> .env',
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
      'export "PGPASSWORD= fixture_phrase"',
      'sh -c \'env "PGPASSWORD= fixture_phrase" psql\'',
      'PGPASSWORD = "fixture phrase"',
      'set PGPASSWORD= fixture_phrase && psql -c "select 1"',
      "set PGPASSWORD= 'fixture_phrase && psql",
      'set "PGPASSWORD= fixture_phrase" && psql',
      'set "PGPASSWORD= \'fixture_phrase" && psql',
      'cmd /c "set PGPASSWORD= fixture_phrase && psql"',
      'cmd /c "set "PGPASSWORD= fixture_phrase" && psql"',
      ': "${PGPASSWORD=fallback_secret}"',
      ': "${PGPASSWORD:=fixture_phrase}"',
      ': "${PGPASSWORD= fixture_phrase}"',
      ': "${PGPASSWORD:= fixture_phrase}"',
      '$env:PGPASSWORD = "fixture phrase"; psql -c "select 1"',
      '&{$env:PGPASSWORD=secret}',
      "${env:API_KEY}='secret value'; curl https://api.example.com",
      'CUSTOM_SECRET=plainval curl https://api.example.com',
      'export API_TOKEN="alpha beta" && curl https://api.example.com',
    ]) {
      const result = redactField(sensitive);
      expect(result.value).toBe('');
      expect(result.dropped).toBeGreaterThanOrEqual(1);
    }

    for (const benign of [
      'NODE_ENV=production npm run build',
      'PWD=/work/repo ls',
      'MAX_TOKENS=4096 bun test',
      'APP_LABEL="two words" psql',
      'PGPASSWORD= psql -c "select 1"',
      "sh -c 'PGPASSWORD= psql'",
      'sh -c "PGPASSWORD= psql"',
      "command sh -c 'PGPASSWORD= psql'",
      "command -p bash -o pipefail -c 'PGPASSWORD= psql'",
      "exec sh -c 'PGPASSWORD= psql'",
      "sudo -u postgres bash -c 'PGPASSWORD= psql'",
      "sudo -upostgres bash -c 'PGPASSWORD= psql'",
      "timeout 30 bash -c 'PGPASSWORD= psql'",
      "timeout -sTERM 30 bash -c 'PGPASSWORD= psql'",
      "timeout -k5s -sTERM 30 bash -c 'PGPASSWORD= psql'",
      'bash -lc \'PGPASSWORD= psql -c "select 1"\'',
      "bash -o pipefail -c 'PGPASSWORD= psql'",
      "bash -co pipefail 'PGPASSWORD= psql'",
      "bash -oc pipefail 'PGPASSWORD= psql'",
      "bash -c -o pipefail 'PGPASSWORD= psql'",
      'bash --rcfile "project settings/bashrc" -c \'PGPASSWORD= psql\'',
      "echo ok && sh -c 'PGPASSWORD= psql'",
      'PGPASSWORD="" psql -c "select 1"',
      'set PGPASSWORD= && psql',
      'set "PGPASSWORD=" && echo "ok"',
      'cmd /c "set PGPASSWORD= && psql"',
      'cmd /c "set "PGPASSWORD=" && psql"',
      "echo 'PGPASSWORD =' >> .env",
      "echo 'PGPASSWORD=' >> .env",
      'echo "PGPASSWORD =" && echo "ok"',
      ': "${PGPASSWORD=}"',
      ': "${PGPASSWORD:=}"',
      ': "${PGPASSWORD=   }"',
      '&{$env:PGPASSWORD=}',
    ]) {
      expect(redactField(benign)).toEqual({ value: benign, dropped: 0 });
    }
  });
});

describe('capExcerpt', () => {
  it('truncates to the cap', () => {
    expect(capExcerpt('a'.repeat(MAX_COMMAND_EXCERPT + 50), MAX_COMMAND_EXCERPT)).toHaveLength(
      MAX_COMMAND_EXCERPT,
    );
  });

  it('leaves shorter text unchanged', () => {
    expect(capExcerpt('short', MAX_COMMAND_EXCERPT)).toBe('short');
  });

  it('caps UTF-8 bytes without splitting a code point', () => {
    const out = capExcerpt('😀'.repeat(10), 9);
    expect(new TextEncoder().encode(out)).toHaveLength(8);
    expect(out).toBe('😀'.repeat(2));
    expect(out).not.toContain('�');
  });
});
