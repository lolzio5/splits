// API for splits: groups, expenses, balances and who can log in. Static files
// in dist/ are served by the assets binding; this Worker answers /api/*.

import { identify, owners } from './auth.js';
import { accessConfigured, syncAccess } from './access.js';
import { CURRENCIES } from './fx.js';
import { handleMcp } from './mcp.js';
import { hashKey, newKey } from './keys.js';
import {
  EMAIL_RE, HttpError, allPeople, check, createExpense, deleteExpense, expensesOf, groupFor, log, loginEmails, members, myGroups, restoreExpense, settle, text, updateExpense,
} from './core.js';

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
route('GET', '/api/home', async ({ db, me }) => json({ groups: await myGroups(db, me) }));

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
  // The MCP endpoint has its own login (API keys), so Access is bypassed for
  // it (see README); everything else needs Access and the list of logins.
  // Anything else under /mcp is a plain 404: the bypassed path serves nothing
  // but the endpoint.
  if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
    const mcp = url.pathname.match(/^\/mcp(?:\/(spl_[A-Za-z0-9_-]+))?\/?$/);
    if (mcp) return handleMcp(request, env, mcp[1]);
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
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
