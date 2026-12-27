import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentDeliveryRetentionRules, bodyRetentionRules } from './body-retention.mjs';

test('bounds both encrypted agent copies without changing unrelated multipart rules', () => {
  const multipart = {
    id: 'multipart',
    enabled: true,
    conditions: { prefix: '' },
    abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 86_400 } },
  };
  const result = agentDeliveryRetentionRules([multipart]);
  assert.equal(result.length, 3);
  assert.deepEqual(result[0], multipart);
  for (const rule of result.slice(1)) {
    assert.equal(rule.deleteObjectsTransition.condition.maxAge, 345_600);
  }
  assert.deepEqual(agentDeliveryRetentionRules(result), result);
  assert.throws(
    () =>
      agentDeliveryRetentionRules([
        {
          id: 'early',
          enabled: true,
          conditions: { prefix: '' },
          deleteObjectsTransition: { condition: { type: 'Age', maxAge: 1 } },
        },
      ]),
    /Unexpected deletion policy/,
  );
});

test('narrows the managed expiration without removing unrelated rules', () => {
  const rules = [
    {
      id: 'auto-expire-30d',
      enabled: true,
      conditions: { prefix: '' },
      deleteObjectsTransition: { condition: { type: 'Age', maxAge: 2592000 } },
    },
    {
      id: 'multipart',
      enabled: true,
      conditions: { prefix: '' },
      abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } },
    },
  ];
  const result = bodyRetentionRules(rules);
  assert.equal(result[0].conditions.prefix, 'bodies-30d/');
  assert.deepEqual(result[1], rules[1]);
  assert.equal(rules[0].conditions.prefix, '');
  assert.deepEqual(bodyRetentionRules(result), result);
});

test('moves the managed expiration off permanent bodies', () => {
  const managed = {
    id: 'auto-expire-30d',
    enabled: true,
    conditions: { prefix: 'bodies/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 2592000 } },
  };
  assert.deepEqual(bodyRetentionRules([managed]), [
    { ...managed, conditions: { prefix: 'bodies-30d/' } },
  ]);
  assert.throws(
    () => bodyRetentionRules([{ ...managed, id: 'custom' }]),
    /would delete permanent bodies/,
  );
});

test('refuses unrelated expiration rules that overlap pending deliveries', () => {
  for (const prefix of ['', 'trace-', 'trace-deliveries/', 'trace-deliveries/one']) {
    assert.throws(
      () =>
        bodyRetentionRules([
          {
            id: 'custom',
            enabled: true,
            conditions: { prefix },
            deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } },
          },
        ]),
      /would delete (pending|permanent)/,
    );
  }
});

test('does not introduce expiration where none existed and rejects missing policy data', () => {
  assert.deepEqual(bodyRetentionRules([]), []);
  assert.throws(() => bodyRetentionRules(undefined), /missing rules/);
});

test('an empty Preview bucket gets a verified 30-day rule exclusively for bodies', () => {
  const options = { ensureBodyExpiration: true };
  const expected = [
    {
      id: 'auto-expire-30d',
      enabled: true,
      conditions: { prefix: 'bodies-30d/' },
      deleteObjectsTransition: { condition: { type: 'Age', maxAge: 2592000 } },
    },
  ];
  assert.deepEqual(bodyRetentionRules([], options), expected);
  assert.deepEqual(bodyRetentionRules([{ ...expected[0], enabled: false }], options), expected);
  assert.deepEqual(bodyRetentionRules(expected, options), expected);
});
