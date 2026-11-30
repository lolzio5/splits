// The logic shared by the web API (worker.js) and the MCP endpoint (mcp.js):
// groups, members, expenses and balances, always as a given login (me).

import { owners } from './auth.js';
import { CURRENCIES, rate } from './fx.js';
import { balances, itemized, pairwise, proportional, shares, simplify } from '../public/split.js';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const SPLITS = ['equal', 'exact', 'percent', 'shares', 'items'];
export const REPEATS = ['weekly', 'monthly', 'yearly'];

// The next date after `date` for a repeat (a monthly expense on the 31st
// falls on the last day of shorter months).
export function nextDate(date, repeat) {
  const [y, m, d] = date.split('-').map(Number);
  if (repeat === 'weekly') return new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10);
  const months = repeat === 'yearly' ? 12 : 1;
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const check = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };
export const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const today = () => new Date().toISOString().slice(0, 10);
// An amount for the activity log, e.g. "12.50 GBP".
const amountText = (cents, currency) => `${(cents / 100).toFixed(2)} ${currency}`;

export async function allPeople(db) {
  const { results } = await db.prepare(
    'SELECT p.id, p.name, l.email FROM people p LEFT JOIN logins l ON l.person_id = p.id ORDER BY p.name COLLATE NOCASE',
  ).all();
  return results;
}

export async function loginEmails(db, env) {
  const { results } = await db.prepare('SELECT email FROM logins').all();
  return [...new Set([...owners(env), ...results.map((r) => r.email)])];
}

// A group, if the caller is in it.
export async function groupFor(db, me, id) {
  const g = await db.prepare(
    'SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE g.id = ? AND m.person_id = ?',
  ).bind(id, me.person_id).first();
  check(g, 'no such group', 404);
  return g;
}

export async function members(db, groupId) {
  const { results } = await db.prepare(
    `SELECT p.id, p.name, l.email FROM group_members m JOIN people p ON p.id = m.person_id
     LEFT JOIN logins l ON l.person_id = p.id WHERE m.group_id = ? ORDER BY p.name COLLATE NOCASE`,
  ).bind(groupId).all();
  return results;
}

// A group's live expenses with their payers and shares.
export async function expensesOf(db, groupId, { deleted = false } = {}) {
  const [{ results: ex }, { results: pay }, { results: sh }] = await db.batch([
    db.prepare(`SELECT * FROM expenses WHERE group_id = ? AND deleted_at IS ${deleted ? 'NOT ' : ''}NULL ORDER BY date DESC, id DESC`).bind(groupId),
    db.prepare('SELECT p.* FROM expense_payers p JOIN expenses e ON e.id = p.expense_id WHERE e.group_id = ?').bind(groupId),
    db.prepare('SELECT s.* FROM expense_shares s JOIN expenses e ON e.id = s.expense_id WHERE e.group_id = ?').bind(groupId),
  ]);
  return ex.map((e) => ({
    ...e,
    payers: pay.filter((p) => p.expense_id === e.id).map((p) => [p.person_id, p.amount_cents]),
    shares: sh.filter((s) => s.expense_id === e.id).map((s) => [s.person_id, s.amount_cents]),
    values: Object.fromEntries(sh.filter((s) => s.expense_id === e.id && s.value != null).map((s) => [s.person_id, s.value])),
  }));
}

// Balances and who should pay whom, the simplified way or person to person.
export function settle(group, expenses) {
  const net = balances(expenses);
  return {
    balances: Object.fromEntries(net),
    debts: group.simplify ? simplify(net) : pairwise(expenses),
  };
}

export async function log(db, groupId, expenseId, who, action, summary) {
  await db.prepare('INSERT INTO activity (group_id, expense_id, who, action, summary) VALUES (?, ?, ?, ?, ?)').bind(groupId, expenseId, who, action, summary).run();
}

// Checks an expense and works out its shares, in the group's currency.
// b: { date, description, category, notes, amount_cents, currency, split,
//      payers: [{ id, cents }], shares: [{ id, value }], is_payment }
// Amounts are typed in b.currency; when that isn't the group's, the total is
// converted at the day's rate and payers and exact shares follow in proportion.
export async function prepareExpense(db, g, memberIds, b) {
  check(DATE_RE.test(b.date || ''), 'choose a date');
  const isPayment = !!b.is_payment;
  const description = text(b.description, 200) || (isPayment ? 'Payment' : '');
  check(description, 'describe the expense');
  check(Number.isInteger(b.amount_cents) && b.amount_cents > 0 && b.amount_cents < 1e11, 'enter an amount');
  const currency = b.currency || g.currency;
  check(CURRENCIES.includes(currency), 'unsupported currency');
  const split = isPayment ? 'exact' : b.split;
  check(SPLITS.includes(split), 'choose how to split it');
  const payers = Array.isArray(b.payers) ? b.payers.filter((p) => p && p.cents > 0) : [];
  check(payers.length, 'choose who paid');
  check(payers.every((p) => memberIds.has(p.id) && Number.isInteger(p.cents)), 'everyone who paid must be in the group');
  check(payers.reduce((s, p) => s + p.cents, 0) === b.amount_cents, 'what each person paid must add up to the amount');
  const items = split === 'items' ? (Array.isArray(b.items) ? b.items : []) : null;
  if (items) {
    check(items.length && items.length <= 100, 'add between 1 and 100 items');
    for (const it of items) check(Array.isArray(it.people) && it.people.every((p) => memberIds.has(p)), 'everyone who had an item must be in the group');
  }
  const entries = items ? [] : Array.isArray(b.shares) ? b.shares : [];
  check(entries.every((e) => memberIds.has(e.id)), 'everyone sharing it must be in the group');
  const repeat = isPayment ? null : b.repeat || null;
  check(repeat == null || REPEATS.includes(repeat), 'repeat must be weekly, monthly or yearly');
  if (isPayment) check(entries.length === 1 && payers.length === 1 && entries[0].id !== payers[0].id, 'a payment goes from one person to another');

  let total = b.amount_cents;
  let original = null;
  if (currency !== g.currency) {
    let r;
    try {
      r = await rate(db, currency, g.currency, b.date);
    } catch (err) {
      throw new HttpError(502, `Couldn’t get the ${currency} rate (${err.message}); try again.`);
    }
    original = total;
    total = Math.round(total * r);
    check(total > 0, 'the amount is too small once converted');
  }
  const scale = (list) => (original == null ? new Map(list) : proportional(total, list));
  const paid = scale(payers.map((p) => [p.id, p.cents]));
  let owed;
  try {
    if (items) {
      owed = itemized(b.amount_cents, items); // as typed
      if (original != null) owed = proportional(total, [...owed]);
    } else if (split === 'exact') {
      const exact = entries.map((e) => ({ id: e.id, value: isPayment ? b.amount_cents : e.value }));
      owed = shares(b.amount_cents, 'exact', exact); // checked as typed
      if (original != null) owed = proportional(total, [...owed]);
    } else {
      owed = shares(total, split, entries.map((e) => ({ id: e.id, value: e.value })));
    }
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  return {
    row: {
      date: b.date, description, category: text(b.category, 40) || null, notes: text(b.notes, 1000) || null, amount_cents: total, original_cents: original, currency: original != null ? currency : null, split, is_payment: isPayment ? 1 : 0,
      items: items ? JSON.stringify(items.map((it) => ({ name: text(it.name, 80), cents: it.cents, people: it.people }))) : null,
      repeat, repeat_next: repeat ? nextDate(b.date, repeat) : null,
    },
    paid,
    owed,
    values: new Map(split === 'equal' || items ? [] : entries.map((e) => [e.id, isPayment ? null : e.value])),
  };
}

export function writeParts(db, id, x) {
  return [
    db.prepare('DELETE FROM expense_payers WHERE expense_id = ?').bind(id),
    db.prepare('DELETE FROM expense_shares WHERE expense_id = ?').bind(id),
    ...[...x.paid].map(([pid, c]) => db.prepare('INSERT INTO expense_payers (expense_id, person_id, amount_cents) VALUES (?, ?, ?)').bind(id, pid, c)),
    ...[...x.owed].map(([pid, c]) => db.prepare('INSERT INTO expense_shares (expense_id, person_id, amount_cents, value) VALUES (?, ?, ?, ?)').bind(id, pid, c, x.values.get(pid) ?? null)),
  ];
}

export async function expenseFor(db, me, id) {
  const e = await db.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first();
  check(e, 'no such expense', 404);
  return { e, g: await groupFor(db, me, e.group_id) };
}

// An expense (as expensesOf gives it) back in the form prepareExpense takes,
// with amounts as they were typed in its own currency. Converting back uses
// the same proportional rounding, so payers and exact shares still add up.
export function asTyped(e, g) {
  const total = e.original_cents ?? e.amount_cents;
  const back = (rows) => (e.original_cents == null || !rows.length ? new Map(rows) : proportional(total, rows));
  const paid = back(e.payers);
  const owed = back(e.shares);
  return {
    date: e.date, description: e.description, category: e.category, notes: e.notes, currency: e.currency || g.currency,
    amount_cents: total, split: e.split, is_payment: !!e.is_payment, repeat: e.repeat,
    payers: [...paid].map(([id, cents]) => ({ id, cents })),
    shares: e.shares.map(([id]) => ({ id, value: e.split === 'exact' ? owed.get(id) : e.values[id] })),
    items: e.items ? JSON.parse(e.items) : undefined, // stored as typed
  };
}

// Adds an expense (or payment, b.is_payment) to a group. With b.ref, an
// expense already added with that reference isn't added again: the existing
// one is returned with duplicate: true.
export async function createExpense(db, me, g, b) {
  const ref = text(b.ref, 120) || null;
  if (ref) {
    const dup = await db.prepare('SELECT id FROM expenses WHERE group_id = ? AND external_ref = ?').bind(g.id, ref).first();
    if (dup) return { id: dup.id, duplicate: true };
  }
  const memberIds = new Set((await members(db, g.id)).map((m) => m.id));
  const x = await prepareExpense(db, g, memberIds, b);
  const r = x.row;
  const row = await db.prepare(
    `INSERT INTO expenses (group_id, date, description, category, notes, amount_cents, original_cents, currency, split, is_payment, created_by, external_ref, items, repeat, repeat_next, repeat_of)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(g.id, r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment, me.email, ref, r.items, r.repeat, r.repeat_next, b.repeat_of ?? null).first();
  await db.batch(writeParts(db, row.id, x));
  await log(db, g.id, row.id, me.name, 'added', `${r.is_payment ? 'recorded a payment' : `added “${r.description}”`} (${amountText(r.amount_cents, g.currency)})`);
  return { id: row.id, amount_cents: r.amount_cents };
}

export async function updateExpense(db, me, id, b) {
  const { e, g } = await expenseFor(db, me, id);
  check(!e.deleted_at, 'restore it before editing');
  const memberIds = new Set((await members(db, g.id)).map((m) => m.id));
  const x = await prepareExpense(db, g, memberIds, b);
  const r = x.row;
  // An unchanged repeat keeps its schedule; a new one starts from the date.
  const keepSchedule = r.repeat && e.repeat === r.repeat && e.repeat_next > r.date;
  await db.batch([
    db.prepare(`UPDATE expenses SET date = ?, description = ?, category = ?, notes = ?, amount_cents = ?, original_cents = ?, currency = ?, split = ?, is_payment = ?,
                items = ?, repeat = ?, repeat_next = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment,
        r.items, r.repeat, keepSchedule ? e.repeat_next : r.repeat_next, me.email, e.id),
    ...writeParts(db, e.id, x),
  ]);
  await log(db, g.id, e.id, me.name, 'edited', `edited “${r.description}” (${amountText(r.amount_cents, g.currency)})`);
  return { e, g };
}

export async function deleteExpense(db, me, id) {
  const { e, g } = await expenseFor(db, me, id);
  await db.prepare('UPDATE expenses SET deleted_at = CURRENT_TIMESTAMP, deleted_by = ? WHERE id = ?').bind(me.email, e.id).run();
  await log(db, g.id, e.id, me.name, 'deleted', `deleted “${e.description}” (${amountText(e.amount_cents, g.currency)})`);
  return { e, g };
}

export async function restoreExpense(db, me, id) {
  const { e, g } = await expenseFor(db, me, id);
  await db.prepare('UPDATE expenses SET deleted_at = NULL, deleted_by = NULL WHERE id = ?').bind(e.id).run();
  await log(db, g.id, e.id, me.name, 'restored', `restored “${e.description}”`);
  return { e, g };
}

// The groups a login is in, with their balance in each and the payments
// that concern them.
export async function myGroups(db, me) {
  const { results: groups } = await db.prepare(
    'SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.person_id = ? ORDER BY g.archived, g.created_at DESC',
  ).bind(me.person_id).all();
  const out = [];
  for (const g of groups) {
    const ex = await expensesOf(db, g.id);
    const s = settle(g, ex);
    out.push({
      id: g.id, name: g.name, currency: g.currency, archived: g.archived, simplify: g.simplify, last: ex[0]?.date || null,
      count: ex.filter((e) => !e.is_payment).length,
      mine: s.balances[me.person_id] || 0,
      debts: s.debts.filter((d) => d.from === me.person_id || d.to === me.person_id),
    });
  }
  return out;
}

// Changes a group's currency, converting every expense (including deleted
// ones, so restoring stays right) to it at the rate of its own date. What was
// typed is kept: an expense entered in the new currency goes back to exactly
// that amount; payers and shares follow in proportion.
export async function convertGroup(db, me, g, currency) {
  const { results: ex } = await db.prepare('SELECT id, date, amount_cents, original_cents, currency FROM expenses WHERE group_id = ?').bind(g.id).all();
  const [{ results: pay }, { results: sh }] = await db.batch([
    db.prepare('SELECT p.* FROM expense_payers p JOIN expenses e ON e.id = p.expense_id WHERE e.group_id = ?').bind(g.id),
    db.prepare('SELECT s.* FROM expense_shares s JOIN expenses e ON e.id = s.expense_id WHERE e.group_id = ?').bind(g.id),
  ]);
  const stmts = [];
  for (const e of ex) {
    const typedCur = e.currency || g.currency;
    const typed = e.original_cents ?? e.amount_cents;
    let total = typed;
    if (typedCur !== currency) {
      try {
        total = Math.round(typed * await rate(db, typedCur, currency, e.date));
      } catch (err) {
        throw new HttpError(502, `Couldn’t get the ${typedCur} to ${currency} rate for ${e.date} (${err.message}); nothing was changed.`);
      }
    }
    const scaled = (rows) => (rows.length ? proportional(total, rows.map((r) => [r.person_id, r.amount_cents])) : new Map());
    stmts.push(db.prepare('UPDATE expenses SET amount_cents = ?, original_cents = ?, currency = ? WHERE id = ?')
      .bind(total, typedCur === currency ? null : typed, typedCur === currency ? null : typedCur, e.id));
    for (const [pid, cents] of scaled(pay.filter((p) => p.expense_id === e.id))) stmts.push(db.prepare('UPDATE expense_payers SET amount_cents = ? WHERE expense_id = ? AND person_id = ?').bind(cents, e.id, pid));
    for (const [pid, cents] of scaled(sh.filter((s) => s.expense_id === e.id))) stmts.push(db.prepare('UPDATE expense_shares SET amount_cents = ? WHERE expense_id = ? AND person_id = ?').bind(cents, e.id, pid));
  }
  stmts.push(db.prepare('UPDATE groups SET currency = ? WHERE id = ?').bind(currency, g.id));
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  await log(db, g.id, null, me.name, 'currency', `changed the currency from ${g.currency} to ${currency}, converting ${ex.length} expenses`);
  return ex.length;
}

// Adds the copies of recurring expenses that are due (run daily by the
// scheduled trigger, and catches up if days were missed).
export async function runRecurring(env, now = today()) {
  const db = env.DB;
  const { results: due } = await db.prepare(
    'SELECT DISTINCT group_id FROM expenses WHERE repeat IS NOT NULL AND deleted_at IS NULL AND repeat_next <= ?',
  ).bind(now).all();
  let added = 0;
  for (const { group_id: groupId } of due) {
    const g = await db.prepare('SELECT * FROM groups WHERE id = ? AND archived = 0').bind(groupId).first();
    if (!g) continue;
    for (const e of (await expensesOf(db, g.id)).filter((x) => x.repeat && x.repeat_next <= now)) {
      const by = { email: e.created_by || 'repeat', name: 'Repeat' };
      let next = e.repeat_next;
      while (next <= now) {
        // Each copy is converted again at its own date's rate.
        const copy = { ...asTyped(e, g), date: next, repeat: null, repeat_of: e.id };
        try {
          await createExpense(db, by, g, copy);
          added += 1;
        } catch (err) {
          console.error('repeat failed', e.id, err.message);
          break;
        }
        next = nextDate(next, e.repeat);
      }
      await db.prepare('UPDATE expenses SET repeat_next = ? WHERE id = ?').bind(next, e.id).run();
    }
  }
  return added;
}
