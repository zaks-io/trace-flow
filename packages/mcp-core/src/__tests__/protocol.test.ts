import { describe, it, expect } from 'vitest';
import { isInitializeParams } from '../protocol';

describe('isInitializeParams', () => {
  const validParams = {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'client', version: '1.0.0' },
  };

  it('accepts valid initialize params', () => {
    expect(isInitializeParams(validParams)).toBe(true);
  });

  it('rejects array capabilities', () => {
    expect(isInitializeParams({ ...validParams, capabilities: [] })).toBe(false);
  });

  it('rejects array clientInfo', () => {
    expect(isInitializeParams({ ...validParams, clientInfo: [] })).toBe(false);
  });
});
