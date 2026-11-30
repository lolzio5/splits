import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextDate } from '../src/core.js';

test('repeats: weekly, monthly (end of month kept in range), yearly', () => {
  assert.equal(nextDate('2026-11-30', 'weekly'), '2026-12-07');
  assert.equal(nextDate('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(nextDate('2026-12-15', 'monthly'), '2027-01-15');
  assert.equal(nextDate('2028-02-29', 'yearly'), '2029-02-28');
});
