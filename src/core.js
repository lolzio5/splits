// The logic shared by the web API (worker.js) and the MCP endpoint (mcp.js):
// groups, members, expenses and balances, always as a given login (me).

import { owners } from './auth.js';
import { CURRENCIES, rate } from './fx.js';
import { balances, pairwise, proportional, shares, simplify } from '../public/split.js';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const SPLITS = ['equal', 'exact', 'percent', 'shares'];

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const check = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };

export const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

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
  const entries = Array.isArray(b.shares) ? b.shares : [];
  check(entries.every((e) => memberIds.has(e.id)), 'everyone sharing it must be in the group');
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
  const scale = (list) => (original == null ? new Map(list.map(([id, c]) => [id, c])) : proportional(total, list));
  const paid = scale(payers.map((p) => [p.id, p.cents]));
  let owed;
  try {
    if (split === 'exact') {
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
    row: { date: b.date, description, category: text(b.category, 40) || null, notes: text(b.notes, 1000) || null, amount_cents: total, original_cents: original, currency: original != null ? currency : null, split, is_payment: isPayment ? 1 : 0 },
    paid,
    owed,
    values: new Map(split === 'equal' ? [] : entries.map((e) => [e.id, isPayment ? null : e.value])),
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

export const money = (c, cur) => `${(c / 100).toFixed(2)} ${cur}`;

export async function expenseFor(db, me, id) {
  const e = await db.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first();
  check(e, 'no such expense', 404);
  return { e, g: await groupFor(db, me, e.group_id) };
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
    `INSERT INTO expenses (group_id, date, description, category, notes, amount_cents, original_cents, currency, split, is_payment, created_by, external_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(g.id, r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment, me.email, ref).first();
  await db.batch(writeParts(db, row.id, x));
  await log(db, g.id, row.id, me.name, 'added', `${r.is_payment ? 'recorded a payment' : `added “${r.description}”`} (${money(r.amount_cents, g.currency)})`);
  return { id: row.id, amount_cents: r.amount_cents };
}

export async function updateExpense(db, me, id, b) {
  const { e, g } = await expenseFor(db, me, id);
  check(!e.deleted_at, 'restore it before editing');
  const memberIds = new Set((await members(db, g.id)).map((m) => m.id));
  const x = await prepareExpense(db, g, memberIds, b);
  const r = x.row;
  await db.batch([
    db.prepare(`UPDATE expenses SET date = ?, description = ?, category = ?, notes = ?, amount_cents = ?, original_cents = ?, currency = ?, split = ?, is_payment = ?,
                updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment, me.email, e.id),
    ...writeParts(db, e.id, x),
  ]);
  await log(db, g.id, e.id, me.name, 'edited', `edited “${r.description}” (${money(r.amount_cents, g.currency)})`);
  return { e, g };
}

export async function deleteExpense(db, me, id) {
  const { e, g } = await expenseFor(db, me, id);
  await db.prepare('UPDATE expenses SET deleted_at = CURRENT_TIMESTAMP, deleted_by = ? WHERE id = ?').bind(me.email, e.id).run();
  await log(db, g.id, e.id, me.name, 'deleted', `deleted “${e.description}” (${money(e.amount_cents, g.currency)})`);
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
