import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftFrom } from '../src/scan.js';

test('a receipt read by the model becomes a draft expense', () => {
  const d = draftFrom({
    merchant: 'TRATTORIA DA MARIO', date: '21/11/2026', currency: 'eur', total: '58,50',
    items: [{ name: 'Pizza', amount: 12 }, { name: 'Coperto (servizio)', amount: 6 }, { name: '', amount: 3 }, { name: 'Vino', amount: '18.00' }],
  });
  assert.deepEqual(d, { description: 'TRATTORIA DA MARIO', date: '2026-11-21', currency: 'EUR', total: 58.5, items: [{ name: 'Pizza', amount: 12 }, { name: 'Vino', amount: 18 }] });
});

test('unreadable parts are left empty', () => {
  assert.deepEqual(draftFrom({ merchant: '', date: 'yesterday', currency: 'XYZ', total: 0, items: 'none' }), { description: null, date: null, currency: null, total: null, items: [] });
  assert.equal(draftFrom({ date: '2026-02-30' }).date, null);
  assert.equal(draftFrom({ date: '2026-13-01' }).date, null);
  assert.equal(draftFrom({ date: '5.3.26' }).date, '2026-03-05');
});
