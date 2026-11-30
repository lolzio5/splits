// API for splits: groups, expenses, balances and who can log in. Static files
// in dist/ are served by the assets binding; this Worker answers /api/*.

import { identify, owners } from './auth.js';
import { accessConfigured, syncAccess } from './access.js';
import { CURRENCIES, rate } from './fx.js';
import { balances, pairwise, proportional, shares, simplify } from '../public/split.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SPLITS = ['equal', 'exact', 'percent', 'shares'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const check = (cond, message, status = 400) => { if (!cond) throw new HttpError(status, message); };
const text = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
async function body(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`), handler });

// ---------- people and logins ----------

async function allPeople(db) {
  const { results } = await db.prepare(
    'SELECT p.id, p.name, l.email FROM people p LEFT JOIN logins l ON l.person_id = p.id ORDER BY p.name COLLATE NOCASE',
  ).all();
  return results;
}

async function loginEmails(db, env) {
  const { results } = await db.prepare('SELECT email FROM logins').all();
  return [...new Set([...owners(env), ...results.map((r) => r.email)])];
}

route('GET', '/api/init', async ({ db, env, me }) => json({
  me,
  people: await allPeople(db),
  currencies: CURRENCIES,
  access: accessConfigured(env),
}));

route('PUT', '/api/people/:id', async ({ db, request, params }) => {
  const b = await body(request);
  const name = text(b.name, 60);
  check(name, 'enter a name');
  const r = await db.prepare('UPDATE people SET name = ? WHERE id = ?').bind(name, params[0]).run();
  check(r.meta.changes, 'unknown person', 404);
  return json({ ok: true });
});

// Only owners see and change who can log in.
const ownerOnly = (me) => check(me.owner, 'only the owner can change who can log in', 403);

route('GET', '/api/logins', async ({ db, env, me }) => {
  ownerOnly(me);
  const { results } = await db.prepare(
    'SELECT l.email, l.added_by, l.created_at, p.id AS person_id, p.name FROM logins l LEFT JOIN people p ON p.id = l.person_id ORDER BY l.email',
  ).all();
  return json({ logins: results.map((l) => ({ ...l, owner: owners(env).includes(l.email) })), owners: owners(env), access: accessConfigured(env) });
});

// Adds an email that can log in. It can be linked to someone already in
// groups by name (person_id), so their expenses carry over; else a person
// is made with the name given.
route('POST', '/api/logins', async ({ db, env, request, me }) => {
  ownerOnly(me);
  const b = await body(request);
  const email = text(b.email, 200).toLowerCase();
  check(EMAIL_RE.test(email), 'enter a valid email');
  check(!(await db.prepare('SELECT 1 FROM logins WHERE email = ?').bind(email).first()), 'that email can already log in');
  let personId = b.person_id ?? null;
  if (personId != null) {
    check(await db.prepare('SELECT 1 FROM people WHERE id = ?').bind(personId).first(), 'unknown person');
    check(!(await db.prepare('SELECT 1 FROM logins WHERE person_id = ?').bind(personId).first()), 'that person already has a login');
  } else {
    const name = text(b.name, 60) || email.split('@')[0];
    personId = (await db.prepare('INSERT INTO people (name) VALUES (?) RETURNING id').bind(name).first()).id;
  }
  await db.prepare('INSERT INTO logins (email, person_id, added_by) VALUES (?, ?, ?)').bind(email, personId, me.email).run();
  return json({ ok: true, access: await syncAccess(env, await loginEmails(db, env)) }, 201);
});

route('DELETE', '/api/logins/:email', async ({ db, env, me, params }) => {
  ownerOnly(me);
  const email = decodeURIComponent(params[0]).toLowerCase();
  check(!owners(env).includes(email), 'owners are set in the OWNERS setting and can’t be removed here');
  // Their person stays (with their expenses), now just a name.
  await db.prepare('DELETE FROM logins WHERE email = ?').bind(email).run();
  return json({ ok: true, access: await syncAccess(env, await loginEmails(db, env)) });
});

route('POST', '/api/logins/sync', async ({ db, env, me }) => {
  ownerOnly(me);
  return json(await syncAccess(env, await loginEmails(db, env)));
});

// ---------- groups ----------

// A group, if the caller is in it.
async function groupFor(db, me, id) {
  const g = await db.prepare(
    'SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE g.id = ? AND m.person_id = ?',
  ).bind(id, me.person_id).first();
  check(g, 'no such group', 404);
  return g;
}

async function members(db, groupId) {
  const { results } = await db.prepare(
    `SELECT p.id, p.name, l.email FROM group_members m JOIN people p ON p.id = m.person_id
     LEFT JOIN logins l ON l.person_id = p.id WHERE m.group_id = ? ORDER BY p.name COLLATE NOCASE`,
  ).bind(groupId).all();
  return results;
}

// A group's live expenses with their payers and shares.
async function expensesOf(db, groupId, { deleted = false } = {}) {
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
function settle(group, expenses) {
  const net = balances(expenses);
  return {
    balances: Object.fromEntries(net),
    debts: group.simplify ? simplify(net) : pairwise(expenses),
  };
}

async function log(db, groupId, expenseId, who, action, summary) {
  await db.prepare('INSERT INTO activity (group_id, expense_id, who, action, summary) VALUES (?, ?, ?, ?, ?)').bind(groupId, expenseId, who, action, summary).run();
}

// Everything on the home page: each of my groups with my balance in it,
// and what I owe or am owed person by person.
route('GET', '/api/home', async ({ db, me }) => {
  const { results: groups } = await db.prepare(
    'SELECT g.* FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.person_id = ? ORDER BY g.archived, g.created_at DESC',
  ).bind(me.person_id).all();
  const out = [];
  for (const g of groups) {
    const ex = await expensesOf(db, g.id);
    const s = settle(g, ex);
    const last = ex[0]?.date || null;
    out.push({
      id: g.id, name: g.name, currency: g.currency, archived: g.archived, simplify: g.simplify, last,
      count: ex.filter((e) => !e.is_payment).length,
      mine: s.balances[me.person_id] || 0,
      debts: s.debts.filter((d) => d.from === me.person_id || d.to === me.person_id),
    });
  }
  return json({ groups: out });
});

route('POST', '/api/groups', async ({ db, request, me }) => {
  const b = await body(request);
  const name = text(b.name, 80);
  check(name, 'name the group');
  const currency = b.currency || 'GBP';
  check(CURRENCIES.includes(currency), 'unsupported currency');
  const g = await db.prepare('INSERT INTO groups (name, currency, created_by) VALUES (?, ?, ?) RETURNING id').bind(name, currency, me.email).first();
  const ids = new Set([me.person_id, ...(Array.isArray(b.members) ? b.members.filter(Number.isInteger) : [])]);
  for (const n of Array.isArray(b.newNames) ? b.newNames : []) {
    const nm = text(n, 60);
    if (nm) ids.add((await db.prepare('INSERT INTO people (name) VALUES (?) RETURNING id').bind(nm).first()).id);
  }
  await db.batch([...ids].map((id) => db.prepare('INSERT OR IGNORE INTO group_members (group_id, person_id) SELECT ?, id FROM people WHERE id = ?').bind(g.id, id)));
  await log(db, g.id, null, me.name, 'created', `created the group “${name}”`);
  return json({ id: g.id }, 201);
});

route('GET', '/api/groups/:id', async ({ db, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const [mem, ex, deleted, { results: act }] = await Promise.all([
    members(db, g.id),
    expensesOf(db, g.id),
    expensesOf(db, g.id, { deleted: true }),
    db.prepare('SELECT who, action, summary, at, expense_id FROM activity WHERE group_id = ? ORDER BY id DESC LIMIT 60').bind(g.id).all(),
  ]);
  const s = settle(g, ex);
  // Totals: what the group spent (not counting payments) and each person's share of it.
  const spent = ex.filter((e) => !e.is_payment);
  const shareOf = {};
  for (const e of spent) for (const [id, c] of e.shares) shareOf[id] = (shareOf[id] || 0) + c;
  return json({
    group: g,
    members: mem,
    expenses: ex,
    deleted: deleted.slice(0, 30),
    activity: act,
    ...s,
    totals: { spent: spent.reduce((t, e) => t + e.amount_cents, 0), shares: shareOf },
  });
});

route('PUT', '/api/groups/:id', async ({ db, request, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const b = await body(request);
  const name = text(b.name ?? g.name, 80);
  check(name, 'name the group');
  const currency = b.currency ?? g.currency;
  check(CURRENCIES.includes(currency), 'unsupported currency');
  if (currency !== g.currency) {
    const n = await db.prepare('SELECT COUNT(*) AS n FROM expenses WHERE group_id = ? AND deleted_at IS NULL').bind(g.id).first();
    check(!n.n, 'the currency can only change before any expenses are added');
  }
  await db.prepare('UPDATE groups SET name = ?, currency = ?, simplify = ?, archived = ? WHERE id = ?')
    .bind(name, currency, 'simplify' in b ? (b.simplify ? 1 : 0) : g.simplify, 'archived' in b ? (b.archived ? 1 : 0) : g.archived, g.id).run();
  return json({ ok: true });
});

route('DELETE', '/api/groups/:id', async ({ db, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const n = await db.prepare('SELECT COUNT(*) AS n FROM expenses WHERE group_id = ? AND deleted_at IS NULL').bind(g.id).first();
  check(!n.n, 'delete its expenses first, or archive the group instead');
  await db.prepare('DELETE FROM groups WHERE id = ?').bind(g.id).run();
  return json({ ok: true });
});

// Adds someone to a group: a person already known (person_id), or a new
// name.
route('POST', '/api/groups/:id/members', async ({ db, request, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const b = await body(request);
  let id = b.person_id;
  if (id == null) {
    const name = text(b.name, 60);
    check(name, 'enter a name');
    id = (await db.prepare('INSERT INTO people (name) VALUES (?) RETURNING id').bind(name).first()).id;
  } else check(await db.prepare('SELECT 1 FROM people WHERE id = ?').bind(id).first(), 'unknown person');
  await db.prepare('INSERT OR IGNORE INTO group_members (group_id, person_id) VALUES (?, ?)').bind(g.id, id).run();
  const p = await db.prepare('SELECT name FROM people WHERE id = ?').bind(id).first();
  await log(db, g.id, null, me.name, 'member', `added ${p.name}`);
  return json({ ok: true, id }, 201);
});

// Removes someone who isn't in any of the group's expenses.
route('DELETE', '/api/groups/:id/members/:pid', async ({ db, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const pid = Number(params[1]);
  const used = await db.prepare(
    `SELECT 1 FROM expenses e WHERE e.group_id = ? AND e.deleted_at IS NULL AND (
       EXISTS (SELECT 1 FROM expense_payers p WHERE p.expense_id = e.id AND p.person_id = ?) OR
       EXISTS (SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.person_id = ?))`,
  ).bind(g.id, pid, pid).first();
  check(!used, 'they are in some of this group’s expenses; change or delete those first');
  await db.prepare('DELETE FROM group_members WHERE group_id = ? AND person_id = ?').bind(g.id, pid).run();
  return json({ ok: true });
});

// ---------- expenses ----------

// Checks an expense and works out its shares, in the group's currency.
// b: { date, description, category, notes, amount_cents, currency, split,
//      payers: [{ id, cents }], shares: [{ id, value }], is_payment }
// Amounts are typed in b.currency; when that isn't the group's, the total is
// converted at the day's rate and payers and exact shares follow in proportion.
async function prepareExpense(db, g, memberIds, b) {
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

function writeParts(db, id, x) {
  return [
    db.prepare('DELETE FROM expense_payers WHERE expense_id = ?').bind(id),
    db.prepare('DELETE FROM expense_shares WHERE expense_id = ?').bind(id),
    ...[...x.paid].map(([pid, c]) => db.prepare('INSERT INTO expense_payers (expense_id, person_id, amount_cents) VALUES (?, ?, ?)').bind(id, pid, c)),
    ...[...x.owed].map(([pid, c]) => db.prepare('INSERT INTO expense_shares (expense_id, person_id, amount_cents, value) VALUES (?, ?, ?, ?)').bind(id, pid, c, x.values.get(pid) ?? null)),
  ];
}

const money = (c, cur) => `${(c / 100).toFixed(2)} ${cur}`;

route('POST', '/api/groups/:id/expenses', async ({ db, request, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const memberIds = new Set((await members(db, g.id)).map((m) => m.id));
  const x = await prepareExpense(db, g, memberIds, await body(request));
  const r = x.row;
  const row = await db.prepare(
    `INSERT INTO expenses (group_id, date, description, category, notes, amount_cents, original_cents, currency, split, is_payment, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(g.id, r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment, me.email).first();
  await db.batch(writeParts(db, row.id, x));
  await log(db, g.id, row.id, me.name, 'added', `${r.is_payment ? 'recorded a payment' : `added “${r.description}”`} (${money(r.amount_cents, g.currency)})`);
  return json({ id: row.id }, 201);
});

async function expenseFor(db, me, id) {
  const e = await db.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first();
  check(e, 'no such expense', 404);
  return { e, g: await groupFor(db, me, e.group_id) };
}

route('PUT', '/api/expenses/:id', async ({ db, request, me, params }) => {
  const { e, g } = await expenseFor(db, me, params[0]);
  check(!e.deleted_at, 'restore it before editing');
  const memberIds = new Set((await members(db, g.id)).map((m) => m.id));
  const x = await prepareExpense(db, g, memberIds, await body(request));
  const r = x.row;
  await db.batch([
    db.prepare(`UPDATE expenses SET date = ?, description = ?, category = ?, notes = ?, amount_cents = ?, original_cents = ?, currency = ?, split = ?, is_payment = ?,
                updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(r.date, r.description, r.category, r.notes, r.amount_cents, r.original_cents, r.currency, r.split, r.is_payment, me.email, e.id),
    ...writeParts(db, e.id, x),
  ]);
  await log(db, g.id, e.id, me.name, 'edited', `edited “${r.description}” (${money(r.amount_cents, g.currency)})`);
  return json({ ok: true });
});

route('DELETE', '/api/expenses/:id', async ({ db, me, params }) => {
  const { e, g } = await expenseFor(db, me, params[0]);
  await db.prepare('UPDATE expenses SET deleted_at = CURRENT_TIMESTAMP, deleted_by = ? WHERE id = ?').bind(me.email, e.id).run();
  await log(db, g.id, e.id, me.name, 'deleted', `deleted “${e.description}” (${money(e.amount_cents, g.currency)})`);
  return json({ ok: true });
});

route('POST', '/api/expenses/:id/restore', async ({ db, me, params }) => {
  const { e, g } = await expenseFor(db, me, params[0]);
  await db.prepare('UPDATE expenses SET deleted_at = NULL, deleted_by = NULL WHERE id = ?').bind(e.id).run();
  await log(db, g.id, e.id, me.name, 'restored', `restored “${e.description}”`);
  return json({ ok: true });
});

// ---------- entry ----------

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store, private',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};

async function handle(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) {
    // The page itself only for people on the list; Access normally stops
    // others first.
    if (url.pathname === '/' && !(await identify(request, env).catch(() => null))) {
      return new Response('You aren’t on the list of people who can use this site. Ask the owner to add your email.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    const res = await env.ASSETS.fetch(request);
    if (url.pathname !== '/') return res;
    return new Response(res.body, { status: res.status, headers: PAGE_HEADERS });
  }
  try {
    if (request.method !== 'GET') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) throw new HttpError(403, 'bad origin');
    }
    const me = await identify(request, env);
    if (!me) throw new HttpError(403, 'not allowed');
    for (const r of routes) {
      if (r.method !== request.method) continue;
      const m = url.pathname.match(r.re);
      if (m) return await r.handler({ request, env, db: env.DB, url, me, params: m.slice(1) });
    }
    throw new HttpError(404, 'not found');
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    console.error(err);
    return json({ error: 'server error' }, 500);
  }
}

export default {
  async fetch(request, env) {
    const started = Date.now();
    const res = await handle(request, env);
    const timed = new Response(res.body, res);
    timed.headers.set('Server-Timing', `app;dur=${Date.now() - started}`);
    return timed;
  },
};
