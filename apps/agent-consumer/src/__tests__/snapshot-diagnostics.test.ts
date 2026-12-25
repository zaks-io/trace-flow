import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureSafeException } from '@trace-flow/utils/sentry-tracing';
import type * as SentryTracing from '@trace-flow/utils/sentry-tracing';
import { beforeSnapshotDeadline, SnapshotDeadlineError } from '../snapshot-runner-support';
import { captureSnapshotException } from '../snapshot-diagnostics';

vi.mock('@trace-flow/utils/sentry-tracing', async (importOriginal) => ({
  ...(await importOriginal<typeof SentryTracing>()),
  captureSafeException: vi.fn(),
}));

describe('snapshot failure diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    vi.clearAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it('distinguishes deadline failures before work from failures during work', async () => {
    const start = vi.fn(async () => undefined);
    await expect(
      beforeSnapshotDeadline(start, Date.now(), 'private operation'),
    ).rejects.toMatchObject({ phase: 'before' });
    expect(start).not.toHaveBeenCalled();
    const pending = beforeSnapshotDeadline(
      () => new Promise(() => {}),
      Date.now() + 10,
      'private operation',
    );
    const rejected = expect(pending).rejects.toMatchObject({ phase: 'during' });
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    captureSnapshotException(new SnapshotDeadlineError('during', 'private operation'), {
      stage: 'read-copy-status',
    });
    const [, details] = vi.mocked(captureSafeException).mock.calls.at(-1)!;
    expect(details).toMatchObject({
      message: 'Snapshot deadline reached during work',
      diagnostics: { type: 'SnapshotDeadlineError' },
    });
    expect(JSON.stringify(details)).not.toContain('private');
  });
});
