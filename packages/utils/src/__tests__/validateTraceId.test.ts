import { describe, it, expect } from 'vitest';
import { validateTraceId, validateSpanId } from '../index';

describe('validateTraceId', () => {
  it.each([
    ['a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'],
    ['A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'],
    ['a1b2c3d4', null],
    ['a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4extra', null],
    ['g1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', null],
    ['a1b2c3d4-5f6a-1b2c-3d4e-5f6a1b2c3d4', null],
    [null, null],
    [undefined, null],
    ['', null],
  ])('validateTraceId(%j) -> %j', (input, expected) => {
    expect(validateTraceId(input)).toBe(expected);
  });
});

describe('validateSpanId', () => {
  it.each([
    ['a1b2c3d4e5f6a1b2', 'a1b2c3d4e5f6a1b2'],
    ['A1B2C3D4E5F6A1B2', 'a1b2c3d4e5f6a1b2'],
    ['a1b2c3d4', null],
    ['a1b2c3d4e5f6a1b2extra', null],
    ['g1b2c3d4e5f6a1b2', null],
    [null, null],
    [undefined, null],
    ['', null],
  ])('validateSpanId(%j) -> %j', (input, expected) => {
    expect(validateSpanId(input)).toBe(expected);
  });
});
