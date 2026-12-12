import { describe, it, expect } from 'vitest';
import { respond } from '../../pipeline/respond';
import type { AttachedCapture } from '../../pipeline/attachCapture';
import type { TracingDecision } from '../../context';

function respondTo(
  decision: TracingDecision,
  upstream: { status: number; statusText: string; headers: Record<string, string> } = {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
  },
): Response {
  const upstreamResponse = new Response('{}', {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
  const readable = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('hi'));
      controller.close();
    },
  });
  const attached = {
    forwarded: { response: upstreamResponse },
    readable,
  } as unknown as AttachedCapture;
  return respond(attached, decision);
}

describe('respond', () => {
  it('sets X-Trace-Flow-Recording=true when decision.record is true', () => {
    const res = respondTo({ record: true, reason: 'ok' });
    expect(res.headers.get('X-Trace-Flow-Recording')).toBe('true');
    expect(res.headers.get('X-Trace-Flow-Recording-Reason')).toBeNull();
  });

  it('sets recording=false and reason when not recording', () => {
    const res = respondTo({ record: false, reason: 'canceled' });
    expect(res.headers.get('X-Trace-Flow-Recording')).toBe('false');
    expect(res.headers.get('X-Trace-Flow-Recording-Reason')).toBe('canceled');
  });

  it('adds X-Trace-Flow-Period-Reset on exceeded with periodEnd', () => {
    const periodEnd = Date.UTC(2026, 0, 1);
    const res = respondTo({ record: false, reason: 'exceeded', periodEnd });
    expect(res.headers.get('X-Trace-Flow-Period-Reset')).toBe(new Date(periodEnd).toISOString());
  });

  it('omits Period-Reset when reason is not exceeded', () => {
    const periodEnd = Date.UTC(2026, 0, 1);
    const res = respondTo({ record: false, reason: 'suspended', periodEnd });
    expect(res.headers.get('X-Trace-Flow-Period-Reset')).toBeNull();
  });

  it('preserves upstream status and statusText', () => {
    const res = respondTo(
      { record: true, reason: 'ok' },
      { status: 503, statusText: 'Bad', headers: {} },
    );
    expect(res.status).toBe(503);
    expect(res.statusText).toBe('Bad');
  });

  it('drops provider cookies from the client response', () => {
    const res = respondTo(
      { record: true, reason: 'ok' },
      {
        status: 200,
        statusText: 'OK',
        headers: { 'set-cookie': '__cf_bm=abc; Domain=api.openai.com', 'x-request-id': 'r1' },
      },
    );
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('x-request-id')).toBe('r1');
  });

  it('applies security headers and overwrites weaker upstream frame policies', () => {
    const res = respondTo(
      { record: true, reason: 'ok' },
      { status: 200, statusText: 'OK', headers: { 'x-frame-options': 'SAMEORIGIN' } },
    );
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Strict-Transport-Security')).toBe(
      'max-age=63072000; includeSubDomains; preload',
    );
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('removes Content-Length while a recorded response is durability-gated', () => {
    const res = respondTo(
      { record: true, reason: 'ok' },
      { status: 200, statusText: 'OK', headers: { 'content-length': '2' } },
    );
    expect(res.headers.get('Content-Length')).toBeNull();
  });
});
