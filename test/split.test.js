import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balances, pairwise, proportional, shares, simplify } from '../public/split.js';

const obj = (m) => Object.fromEntries(m);

test('equal splits add up to the cent, leftovers to the first', () => {
  assert.deepEqual(obj(shares(1000, 'equal', [{ id: 1 }, { id: 2 }, { id: 3 }])), { 1: 334, 2: 333, 3: 333 });
  assert.deepEqual(obj(shares(100, 'equal', [{ id: 1 }, { id: 2 }])), { 1: 50, 2: 50 });
});

test('exact amounts must add up to the total', () => {
  assert.deepEqual(obj(shares(1000, 'exact', [{ id: 1, value: 700 }, { id: 2, value: 300 }])), { 1: 700, 2: 300 });
  assert.throws(() => shares(1000, 'exact', [{ id: 1, value: 700 }, { id: 2, value: 200 }]), /add up to 9\.00, not 10\.00/);
  // someone at zero isn't part of it
  assert.deepEqual(obj(shares(1000, 'exact', [{ id: 1, value: 1000 }, { id: 2, value: 0 }])), { 1: 1000 });
});

test('percentages must make 100, rounded by largest remainder', () => {
  assert.deepEqual(obj(shares(1000, 'percent', [{ id: 1, value: 33.33 }, { id: 2, value: 33.33 }, { id: 3, value: 33.34 }])), { 1: 333, 2: 333, 3: 334 });
  assert.throws(() => shares(1000, 'percent', [{ id: 1, value: 50 }, { id: 2, value: 40 }]), /90%, not 100%/);
});

test('shares split in proportion', () => {
  assert.deepEqual(obj(shares(900, 'shares', [{ id: 1, value: 2 }, { id: 2, value: 1 }])), { 1: 600, 2: 300 });
  assert.deepEqual(obj(shares(1000, 'shares', [{ id: 1, value: 1 }, { id: 2, value: 1 }, { id: 3, value: 1 }])), { 1: 334, 2: 333, 3: 333 });
});

test('bad input is refused', () => {
  assert.throws(() => shares(0, 'equal', [{ id: 1 }]), /more than zero/);
  assert.throws(() => shares(100, 'equal', []), /who shares/);
  assert.throws(() => shares(100, 'equal', [{ id: 1 }, { id: 1 }]), /twice/);
});

test('proportional keeps the sign and the total', () => {
  const m = proportional(-1001, [[1, 1], [2, 1]]);
  assert.equal([...m.values()].reduce((a, b) => a + b, 0), -1001);
});

// Dinner 90 paid by A, shared A B C; taxi 30 paid by B, shared B C.
const trip = [
  { payers: [[1, 9000]], shares: [[1, 3000], [2, 3000], [3, 3000]] },
  { payers: [[2, 3000]], shares: [[2, 1500], [3, 1500]] },
];

test('balances: paid minus share, summing to zero', () => {
  const b = balances(trip);
  assert.deepEqual(obj(b), { 1: 6000, 2: -1500, 3: -4500 });
  assert.equal([...b.values()].reduce((x, y) => x + y, 0), 0);
});

test('pairwise debts cancel between two people', () => {
  assert.deepEqual(pairwise(trip), [
    { from: 2, to: 1, amount: 3000 },
    { from: 3, to: 1, amount: 3000 },
    { from: 3, to: 2, amount: 1500 },
  ]);
  // B pays A back 30: their debt is gone
  assert.deepEqual(pairwise([...trip, { payers: [[2, 3000]], shares: [[1, 3000]] }]), [
    { from: 3, to: 1, amount: 3000 },
    { from: 3, to: 2, amount: 1500 },
  ]);
});

test('several payers: a share is owed to each in proportion', () => {
  const e = [{ payers: [[1, 6000], [2, 3000]], shares: [[1, 3000], [2, 3000], [3, 3000]] }];
  assert.deepEqual(pairwise(e), [{ from: 3, to: 1, amount: 2000 }, { from: 2, to: 1, amount: 1000 }, { from: 3, to: 2, amount: 1000 }].sort((a, b) => b.amount - a.amount));
  assert.deepEqual(obj(balances(e)), { 1: 3000, 2: 0, 3: -3000 });
});

test('simplify settles everyone in at most n-1 payments', () => {
  const pay = simplify(balances(trip));
  assert.deepEqual(pay, [{ from: 3, to: 1, amount: 4500 }, { from: 2, to: 1, amount: 1500 }]);
  // after those payments everyone is square
  const after = balances([...trip, ...pay.map((p) => ({ payers: [[p.from, p.amount]], shares: [[p.to, p.amount]] }))]);
  assert.ok([...after.values()].every((v) => v === 0));
});

test('itemised bills: items shared by who had them, extras in proportion', async () => {
  const { itemized } = await import('../public/split.js');
  // pizza 12 (A, B), salad 8 (C), wine 20 (all), service 4 on top of 40
  const m = itemized(4400, [{ cents: 1200, people: [1, 2] }, { cents: 800, people: [3] }, { cents: 2000, people: [1, 2, 3] }]);
  assert.equal([...m.values()].reduce((a, b) => a + b, 0), 4400);
  // A had 6 + 6.67, B 6 + 6.67, C 8 + 6.66; the 4 service splits 1.27 : 1.27 : 1.46
  assert.deepEqual(Object.fromEntries(m), { 1: 1394, 2: 1394, 3: 1612 });
  assert.throws(() => itemized(1000, [{ cents: 1200, people: [1] }]), /more than the total/);
  assert.throws(() => itemized(1000, [{ cents: 500, people: [] }]), /who had item 1/);
});
