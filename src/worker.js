// The Worker: the web API under /api, the MCP endpoint at /mcp, the page
// itself (for people on the list), and the daily run of recurring expenses.
// Static files in dist/ are served by the assets binding.

import { accessConfigured, syncAccess } from './access.js';
import { identify, owners } from './auth.js';
import {
  EMAIL_RE, HttpError, allPeople, check, convertGroup, createExpense, deleteExpense, expenseFor, expensesOf, groupFor,
  log, loginEmails, members, myGroups, restoreExpense, runRecurring, settle, text, today, updateExpense,
} from './core.js';
import { CURRENCIES, rate } from './fx.js';
import { hashKey, newKey } from './keys.js';
import { handleMcp } from './mcp.js';
import { scanReceipt } from './scan.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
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
  await db.batch([
    db.prepare('DELETE FROM logins WHERE email = ?').bind(email),
    db.prepare('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE email = ? AND revoked_at IS NULL').bind(email),
  ]);
  return json({ ok: true, access: await syncAccess(env, await loginEmails(db, env)) });
});

route('POST', '/api/logins/sync', async ({ db, env, me }) => {
  ownerOnly(me);
  return json(await syncAccess(env, await loginEmails(db, env)));
});

// ---------- groups ----------

// Everything on the home page: each of my groups with my balance in it,
// and what I owe or am owed person by person.
// Totals are in my home currency: groups in another are converted at
// today's rate (an estimate; each group keeps its own currency).
route('GET', '/api/home', async ({ db, me }) => {
  const groups = await myGroups(db, me);
  const home = me.home_currency;
  const totals = { currency: home, owed: 0, owe: 0, approx: groups.some((g) => g.currency !== home) };
  for (const g of groups) {
    g.rate_to_home = g.currency === home ? 1 : await rate(db, g.currency, home, today()).catch(() => null);
    if (g.rate_to_home == null) continue;
    for (const d of g.debts) {
      if (d.to === me.person_id) totals.owed += Math.round(d.amount * g.rate_to_home);
      if (d.from === me.person_id) totals.owe += Math.round(d.amount * g.rate_to_home);
    }
  }
  return json({ groups, totals });
});

route('PUT', '/api/me', async ({ db, request, me }) => {
  const b = await body(request);
  check(CURRENCIES.includes(b.home_currency), 'unsupported currency');
  await db.prepare('UPDATE logins SET home_currency = ? WHERE email = ?').bind(b.home_currency, me.email).run();
  return json({ ok: true });
});

route('POST', '/api/groups', async ({ db, request, me }) => {
  const b = await body(request);
  const name = text(b.name, 80);
  check(name, 'name the group');
  const currency = b.currency || 'GBP';
  check(CURRENCIES.includes(currency), 'unsupported currency');
  const g = await db.prepare('INSERT INTO groups (name, currency, created_by) VALUES (?, ?, ?) RETURNING id').bind(name, currency, me.email).first();
  const ids = new Set([me.person_id, ...(Array.isArray(b.members) ? b.members.filter(Number.isInteger) : [])]);
  for (const raw of Array.isArray(b.newNames) ? b.newNames : []) {
    const newName = text(raw, 60);
    if (newName) ids.add((await db.prepare('INSERT INTO people (name) VALUES (?) RETURNING id').bind(newName).first()).id);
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
  let defaultSplit = g.default_split;
  if ('default_split' in b) {
    // { method: 'equal', people: [ids] } or { method, values: { id: value } }
    const d = b.default_split;
    const valid = d == null || (d.method === 'equal' ? Array.isArray(d.people) : ['exact', 'percent', 'shares'].includes(d.method) && d.values && typeof d.values === 'object');
    check(valid, 'bad default split');
    defaultSplit = d == null ? null : JSON.stringify(d);
  }
  await db.prepare('UPDATE groups SET name = ?, simplify = ?, archived = ?, default_split = ? WHERE id = ?')
    .bind(name, 'simplify' in b ? (b.simplify ? 1 : 0) : g.simplify, 'archived' in b ? (b.archived ? 1 : 0) : g.archived, defaultSplit, g.id).run();
  // A new currency converts every expense at the rate of its own date.
  const converted = currency !== g.currency ? await convertGroup(db, me, g, currency) : 0;
  return json({ ok: true, converted });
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

route('POST', '/api/groups/:id/expenses', async ({ db, request, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const { id } = await createExpense(db, me, g, await body(request));
  return json({ id }, 201);
});

route('PUT', '/api/expenses/:id', async ({ db, request, me, params }) => {
  await updateExpense(db, me, params[0], await body(request));
  return json({ ok: true });
});

route('DELETE', '/api/expenses/:id', async ({ db, me, params }) => {
  await deleteExpense(db, me, params[0]);
  return json({ ok: true });
});

route('POST', '/api/expenses/:id/restore', async ({ db, me, params }) => {
  await restoreExpense(db, me, params[0]);
  return json({ ok: true });
});

// ---------- export, search, stats ----------

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLine = (cells) => cells.map(csvCell).join(',');
const units = (cents) => (cents / 100).toFixed(2);
const download = (body, type, name) => new Response(body, { headers: { 'content-type': type, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });
const safeName = (s) => s.replace(/[^\w.-]+/g, '-').replace(/^-|-$/g, '') || 'group';

// A group as CSV in Splitwise's export format (each person's net per
// expense, then the total balance), so it opens anywhere and Splitwise can
// read it back.
route('GET', '/api/groups/:id/export.csv', async ({ db, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const mem = await members(db, g.id);
  const ex = (await expensesOf(db, g.id)).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
  const lines = [csvLine(['Date', 'Description', 'Category', 'Cost', 'Currency', ...mem.map((m) => m.name)]), ''];
  const total = Object.fromEntries(mem.map((m) => [m.id, 0]));
  for (const e of ex) {
    const net = Object.fromEntries(mem.map((m) => [m.id, 0]));
    for (const [id, c] of e.payers) net[id] += c;
    for (const [id, c] of e.shares) net[id] -= c;
    for (const m of mem) total[m.id] += net[m.id];
    const [description, category] = e.is_payment ? ['Payment', 'Payment'] : [e.description, e.category || 'General'];
    lines.push(csvLine([e.date, description, category, units(e.amount_cents), g.currency, ...mem.map((m) => units(net[m.id]))]));
  }
  lines.push('', csvLine([today(), 'Total balance', ' ', ' ', g.currency, ...mem.map((m) => units(total[m.id]))]));
  return download(`${lines.join('\n')}\n`, 'text/csv; charset=utf-8', `${safeName(g.name)}_${today()}.csv`);
});

// Everything I can see, as JSON: a full backup of my groups.
route('GET', '/api/export.json', async ({ db, me }) => {
  const out = { app: 'splits', exported_at: new Date().toISOString(), me: { email: me.email, name: me.name }, groups: [] };
  for (const { id } of await myGroups(db, me)) {
    const g = await groupFor(db, me, id);
    const mem = await members(db, g.id);
    const names = Object.fromEntries(mem.map((m) => [m.id, m.name]));
    const ex = await expensesOf(db, g.id);
    out.groups.push({
      name: g.name, currency: g.currency, members: mem.map((m) => m.name),
      balances: Object.fromEntries(Object.entries(settle(g, ex).balances).map(([id, c]) => [names[id], c / 100])),
      expenses: ex.map((e) => ({
        date: e.date, description: e.description, category: e.category, amount: e.amount_cents / 100, payment: !!e.is_payment,
        original: e.currency ? { amount: e.original_cents / 100, currency: e.currency } : undefined,
        split: e.split, paid: Object.fromEntries(e.payers.map(([id, c]) => [names[id], c / 100])), shares: Object.fromEntries(e.shares.map(([id, c]) => [names[id], c / 100])),
        items: e.items ? JSON.parse(e.items) : undefined, notes: e.notes || undefined, repeat: e.repeat || undefined, created_by: e.created_by,
      })),
    });
  }
  return download(JSON.stringify(out, null, 2), 'application/json', `splits_${today()}.json`);
});

// Search across all my groups.
route('GET', '/api/search', async ({ db, me, url }) => {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const category = url.searchParams.get('category');
  const results = [];
  for (const g of await myGroups(db, me)) {
    const mem = await members(db, g.id);
    const names = Object.fromEntries(mem.map((m) => [m.id, m.name]));
    // Text matches the description, notes, category or anyone in it.
    const words = (e) => [e.description, e.notes, e.category, ...[...e.payers, ...e.shares].map(([id]) => names[id])];
    for (const e of await expensesOf(db, g.id)) {
      if (q && !words(e).some((t) => String(t || '').toLowerCase().includes(q))) continue;
      if ((from && e.date < from) || (to && e.date > to) || (category && e.category !== category)) continue;
      const mine = (Object.fromEntries(e.payers)[me.person_id] || 0) - (Object.fromEntries(e.shares)[me.person_id] || 0);
      results.push({ id: e.id, group_id: g.id, group: g.name, currency: g.currency, date: e.date, description: e.is_payment ? 'Payment' : e.description, category: e.category, amount_cents: e.amount_cents, is_payment: e.is_payment, mine });
    }
  }
  results.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : y.id - x.id));
  return json({ results: results.slice(0, 300), total: results.length });
});

// Spending in a group by category and by month (payments left out), for
// everyone and for me.
route('GET', '/api/groups/:id/stats', async ({ db, me, params }) => {
  const g = await groupFor(db, me, params[0]);
  const ex = (await expensesOf(db, g.id)).filter((e) => !e.is_payment);
  const byCategory = new Map();
  const byMonth = new Map();
  const add = (map, name, e) => {
    const row = map.get(name) || { name, total: 0, mine: 0 };
    row.total += e.amount_cents;
    row.mine += Object.fromEntries(e.shares)[me.person_id] || 0;
    map.set(name, row);
  };
  for (const e of ex) {
    add(byCategory, e.category || 'General', e);
    add(byMonth, e.date.slice(0, 7), e);
  }
  return json({
    currency: g.currency,
    categories: [...byCategory.values()].sort((x, y) => y.total - x.total),
    months: [...byMonth.values()].sort((x, y) => (x.name < y.name ? -1 : 1)),
  });
});

// ---------- receipts ----------

const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/gif', 'application/pdf'];
const MAX_RECEIPT = 10 * 1024 * 1024;

async function receiptBody(request) {
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  check(RECEIPT_TYPES.includes(type), 'receipts can be photos (JPEG, PNG, WebP, HEIC) or PDFs');
  const buf = await request.arrayBuffer();
  check(buf.byteLength > 0 && buf.byteLength <= MAX_RECEIPT, 'receipts can be up to 10 MB');
  return { type, buf };
}

route('PUT', '/api/expenses/:id/receipt', async ({ db, env, request, me, params }) => {
  check(env.RECEIPTS, 'receipts aren’t set up (no R2 bucket bound)', 501);
  const { e, g } = await expenseFor(db, me, params[0]);
  const { type, buf } = await receiptBody(request);
  const key = `g${g.id}/e${e.id}/${crypto.randomUUID()}`;
  await env.RECEIPTS.put(key, buf, { httpMetadata: { contentType: type } });
  if (e.receipt_key) await env.RECEIPTS.delete(e.receipt_key);
  await db.prepare('UPDATE expenses SET receipt_key = ?, receipt_type = ? WHERE id = ?').bind(key, type, e.id).run();
  await log(db, g.id, e.id, me.name, 'receipt', `added a receipt to “${e.description}”`);
  return json({ ok: true });
});

route('GET', '/api/expenses/:id/receipt', async ({ db, env, me, params }) => {
  const { e } = await expenseFor(db, me, params[0]);
  check(e.receipt_key && env.RECEIPTS, 'no receipt', 404);
  const obj = await env.RECEIPTS.get(e.receipt_key);
  check(obj, 'no receipt', 404);
  return new Response(obj.body, { headers: { 'content-type': e.receipt_type || 'application/octet-stream', 'cache-control': 'private, no-store', 'content-disposition': 'inline' } });
});

route('DELETE', '/api/expenses/:id/receipt', async ({ db, env, me, params }) => {
  const { e } = await expenseFor(db, me, params[0]);
  if (e.receipt_key && env.RECEIPTS) await env.RECEIPTS.delete(e.receipt_key);
  await db.prepare('UPDATE expenses SET receipt_key = NULL, receipt_type = NULL WHERE id = ?').bind(e.id).run();
  return json({ ok: true });
});

// Reads a receipt photo into a draft expense for the form (see scan.js).
route('POST', '/api/scan', async ({ env, request }) => {
  check(env.AI, 'receipt scanning isn’t set up (no Workers AI binding)', 501);
  const { type, buf } = await receiptBody(request);
  check(type.startsWith('image/') && type !== 'image/heic', 'scan a JPEG, PNG or WebP photo');
  let draft;
  try {
    draft = await scanReceipt(env.AI, buf);
  } catch (err) {
    throw new HttpError(502, `couldn’t read the receipt (${err.message})`);
  }
  check(draft, 'couldn’t read the receipt; try a sharper, straighter photo', 422);
  return json(draft);
});

// ---------- API keys (for the MCP endpoint) ----------

route('GET', '/api/keys', async ({ db, me }) => {
  const { results } = await db.prepare('SELECT id, label, prefix, created_at, last_used_at FROM api_keys WHERE email = ? AND revoked_at IS NULL ORDER BY id DESC').bind(me.email).all();
  return json({ keys: results });
});

// Makes a key for the caller. The key itself is only in this answer.
route('POST', '/api/keys', async ({ db, request, me }) => {
  const b = await body(request);
  const label = text(b.label, 60) || 'MCP key';
  const n = await db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE email = ? AND revoked_at IS NULL').bind(me.email).first();
  check(n.n < 20, 'you already have 20 keys; revoke some first');
  const key = newKey();
  const row = await db.prepare('INSERT INTO api_keys (email, label, key_hash, prefix) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(me.email, label, await hashKey(key), key.slice(0, 10)).first();
  return json({ id: row.id, key, label }, 201);
});

route('DELETE', '/api/keys/:id', async ({ db, me, params }) => {
  const r = await db.prepare('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND email = ? AND revoked_at IS NULL').bind(params[0], me.email).run();
  check(r.meta.changes, 'no such key', 404);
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
  // The MCP endpoint logs in with API keys, so Access is bypassed for /mcp
  // (see README): nothing else is served under it.
  if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
    const mcp = url.pathname.match(/^\/mcp(?:\/(spl_[A-Za-z0-9_-]+))?\/?$/);
    if (mcp) return handleMcp(request, env, mcp[1]);
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (!url.pathname.startsWith('/api/')) {
    // The page only for people on the list (Access normally stops others first).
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
  // Daily: add the copies of recurring expenses that are due.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runRecurring(env));
  },

  async fetch(request, env) {
    const started = Date.now();
    const res = await handle(request, env);
    const timed = new Response(res.body, res);
    timed.headers.set('Server-Timing', `app;dur=${Date.now() - started}`);
    return timed;
  },
};
