// The arithmetic of splitting, shared by the Worker and the app. Amounts are
// integer cents of the group's currency; people are ids. Pure, for testing.

// Splits `total` in proportion to `weights` ([[id, weight], ...]) so the parts
// add up exactly: everyone gets the rounded-down share, then the cents left
// over go to the largest remainders (ties: in the order given).
export function proportional(total, weights) {
  const sum = weights.reduce((s, [, w]) => s + w, 0);
  if (!(sum > 0)) throw new Error('nothing to split by');
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const parts = weights.map(([id, w], i) => {
    const exact = (abs * w) / sum;
    return { id, i, cents: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = abs - parts.reduce((s, p) => s + p.cents, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest || a.i - b.i)) {
    if (left <= 0) break;
    p.cents += 1;
    left -= 1;
  }
  return new Map(parts.map((p) => [p.id, p.cents * sign]));
}

// Who owes what of an expense. method and entries:
//   equal   [{ id }]               everyone the same
//   exact   [{ id, value: cents }] amounts that must add up to the total
//   percent [{ id, value: pct }]   percentages that must add up to 100
//   shares  [{ id, value: n }]     in proportion to shares (2 = twice as much)
export function shares(total, method, entries) {
  if (!Number.isInteger(total) || total <= 0) throw new Error('the amount must be more than zero');
  if (!entries.length) throw new Error('choose who shares it');
  const ids = entries.map((e) => e.id);
  if (new Set(ids).size !== ids.length) throw new Error('someone is listed twice');
  switch (method) {
    case 'equal':
      return proportional(total, entries.map((e) => [e.id, 1]));
    case 'exact': {
      if (!entries.every((e) => Number.isInteger(e.value) && e.value >= 0)) throw new Error('enter an amount for everyone');
      const sum = entries.reduce((s, e) => s + e.value, 0);
      if (sum !== total) throw new Error(`the amounts add up to ${fmt(sum)}, not ${fmt(total)}`);
      return new Map(entries.filter((e) => e.value > 0).map((e) => [e.id, e.value]));
    }
    case 'percent': {
      if (!entries.every((e) => typeof e.value === 'number' && e.value >= 0)) throw new Error('enter a percentage for everyone');
      const sum = entries.reduce((s, e) => s + e.value, 0);
      if (Math.abs(sum - 100) > 0.001) throw new Error(`the percentages add up to ${+sum.toFixed(3)}%, not 100%`);
      return dropZero(proportional(total, entries.map((e) => [e.id, e.value])));
    }
    case 'shares': {
      if (!entries.every((e) => typeof e.value === 'number' && e.value >= 0)) throw new Error('enter shares for everyone');
      return dropZero(proportional(total, entries.map((e) => [e.id, e.value])));
    }
    default:
      throw new Error('unknown way of splitting');
  }
}

const dropZero = (m) => new Map([...m].filter(([, v]) => v !== 0));
const fmt = (c) => (c / 100).toFixed(2);

// Each person's net position over a list of expenses: what they paid minus
// what their share was. Positive: they are owed; negative: they owe.
// expense: { payers: [[id, cents]], shares: [[id, cents]] }. A payment
// (settling up) is an expense paid by the debtor with the creditor's share.
export function balances(expenses) {
  const net = new Map();
  const add = (id, v) => net.set(id, (net.get(id) || 0) + v);
  for (const e of expenses) {
    for (const [id, c] of e.payers) add(id, c);
    for (const [id, c] of e.shares) add(id, -c);
  }
  return net;
}

// Who owes whom, person to person, without simplifying: each share is owed
// to the payers in proportion to what they paid, and debts between two
// people cancel out. Returns [{ from, to, amount }], largest first.
export function pairwise(expenses) {
  const owe = new Map(); // "from>to" -> cents
  const add = (from, to, c) => {
    if (from === to || !c) return;
    const k = `${from}>${to}`;
    owe.set(k, (owe.get(k) || 0) + c);
  };
  for (const e of expenses) {
    const paid = e.payers.filter(([, c]) => c > 0);
    if (!paid.length) continue;
    for (const [who, share] of e.shares) {
      if (!share) continue;
      for (const [payer, part] of proportional(share, paid)) add(who, payer, part);
    }
  }
  const out = [];
  const done = new Set();
  for (const [k, c] of owe) {
    const [a, b] = k.split('>');
    const key = [a, b].sort().join('|');
    if (done.has(key)) continue;
    done.add(key);
    const back = owe.get(`${b}>${a}`) || 0;
    const d = c - back;
    if (d > 0) out.push({ from: parseId(a), to: parseId(b), amount: d });
    else if (d < 0) out.push({ from: parseId(b), to: parseId(a), amount: -d });
  }
  return out.sort((x, y) => y.amount - x.amount || String(x.from).localeCompare(String(y.from)) || String(x.to).localeCompare(String(y.to)));
}

const parseId = (s) => (/^\d+$/.test(s) ? Number(s) : s);

// The fewest payments that settle everyone up (Splitwise's "simplify debts"):
// the biggest debtor pays the biggest creditor, repeatedly. Never more than
// one payment fewer than the number of people with a balance.
export function simplify(net) {
  const debtors = [];
  const creditors = [];
  for (const [id, c] of net) {
    if (c < 0) debtors.push({ id, c: -c });
    else if (c > 0) creditors.push({ id, c });
  }
  const out = [];
  const byBig = (a, b) => b.c - a.c || String(a.id).localeCompare(String(b.id));
  while (debtors.length && creditors.length) {
    debtors.sort(byBig);
    creditors.sort(byBig);
    const d = debtors[0];
    const k = creditors[0];
    const amount = Math.min(d.c, k.c);
    out.push({ from: d.id, to: k.id, amount });
    d.c -= amount;
    k.c -= amount;
    if (!d.c) debtors.shift();
    if (!k.c) creditors.shift();
  }
  return out;
}

// An itemised bill: each item is shared equally by the people who had it,
// and whatever the total adds on top of the items (tax, tip, service) is
// shared in proportion to what each person had. items: [{ cents, people }].
export function itemized(total, items) {
  if (!Number.isInteger(total) || total <= 0) throw new Error('the amount must be more than zero');
  if (!items.length) throw new Error('add the items');
  const own = new Map();
  for (const [i, it] of items.entries()) {
    if (!Number.isInteger(it.cents) || it.cents <= 0) throw new Error(`item ${i + 1} needs a price`);
    if (!it.people?.length) throw new Error(`choose who had item ${i + 1}`);
    for (const [id, c] of proportional(it.cents, it.people.map((p) => [p, 1]))) own.set(id, (own.get(id) || 0) + c);
  }
  const sum = items.reduce((s, it) => s + it.cents, 0);
  if (sum > total) throw new Error(`the items add up to ${fmt(sum)}, more than the total ${fmt(total)}`);
  const extra = proportional(total - sum, [...own]);
  return new Map([...own].map(([id, c]) => [id, c + (extra.get(id) || 0)]));
}
