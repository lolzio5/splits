// MCP server (Model Context Protocol, Streamable HTTP, stateless) at /mcp,
// so an assistant can read and update groups. Authenticated by a personal API
// key (Authorization: Bearer spl_..., or /mcp/spl_... for clients that can't
// send headers); a key can do what its login can in the app, nothing more.
//
// Made for efficient automatic updates: add_expenses takes many expenses in
// one call with defaults (today, paid by me, split equally between everyone),
// an optional ref skips anything already added, and every change answers with
// the group's new balances, so no extra round trips are needed.

import { identifyKey } from './keys.js';
import {
  HttpError, createExpense, deleteExpense, expensesOf, groupFor, members, myGroups, restoreExpense, settle, updateExpense,
} from './core.js';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BATCH = 100;

const INSTRUCTIONS = `Splits tracks shared expenses in groups (like Splitwise).
- Amounts are in the group's currency, in units (12.5 = 12.50), unless an expense gives another currency, which is converted at that day's ECB rate.
- Refer to groups and people by name (case-insensitive, unique prefixes work) or id; "me" is the key's owner. If you are in only one active group, group can be left out.
- add_expenses takes up to ${MAX_BATCH} expenses at once. Defaults: date today, paid by me, split equally between all members. Give a ref (e.g. a receipt or transaction id) to make retries safe: an expense with a ref already used in the group is skipped.
- Splits: equal (optionally between some people), exact amounts, percent (summing to 100), shares, or items (an itemised bill); several payers via payers; repeat makes an expense recurring.
- Expenses in another currency are converted to the group's; changing a group's currency (in the app) converts them all.
- Every change returns the group's balances (positive: is owed; negative: owes) and the payments that would settle everyone up.`;

// ---------- names ----------

const norm = (s) => String(s ?? '').trim().toLowerCase();
const ME = new Set(['me', 'i', 'myself', 'you', 'self']);

function pick(list, ref, what, label = (x) => x.name) {
  if (ref == null || ref === '') throw new HttpError(400, `say which ${what}`);
  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
    const byId = list.find((x) => x.id === Number(ref));
    if (byId) return byId;
  }
  const r = norm(ref);
  const exact = list.filter((x) => norm(label(x)) === r);
  if (exact.length === 1) return exact[0];
  const pre = list.filter((x) => norm(label(x)).startsWith(r) || norm(label(x)).split(/\s+/).some((w) => w.startsWith(r)));
  if (pre.length === 1) return pre[0];
  const names = list.map(label).join(', ');
  throw new HttpError(400, pre.length > 1 ? `“${ref}” could be ${pre.map(label).join(' or ')}` : `no ${what} called “${ref}” (${what}s: ${names})`);
}

async function findGroup(db, me, ref) {
  const groups = await myGroups(db, me);
  if (ref == null || ref === '') {
    const active = groups.filter((g) => !g.archived);
    if (active.length === 1) return groupFor(db, me, active[0].id);
    throw new HttpError(400, `say which group (${groups.map((g) => g.name).join(', ') || 'you are in none'})`);
  }
  return groupFor(db, me, pick(groups, ref, 'group').id);
}

function personIn(mem, me, ref) {
  if (ME.has(norm(ref))) return mem.find((m) => m.id === me.person_id) || pick(mem, ref, 'member');
  return pick(mem, ref, 'member');
}

const units = (c) => Math.round(c) / 100;
const cents = (v, what) => {
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new HttpError(400, `${what} must be a number`);
  return Math.round(n * 100);
};
const today = () => new Date().toISOString().slice(0, 10);

// ---------- views ----------

function nameMap(mem, me) {
  return Object.fromEntries(mem.map((m) => [m.id, m.id === me.person_id ? `${m.name} (me)` : m.name]));
}

function compactExpense(e, names, cur) {
  const o = { id: e.id, date: e.date, desc: e.is_payment ? 'Payment' : e.description, amount: units(e.amount_cents) };
  if (e.currency) o.original = `${units(e.original_cents)} ${e.currency}`;
  if (e.is_payment) {
    o.payment = `${names[e.payers[0][0]]} -> ${names[e.shares[0][0]]}`;
  } else {
    o.paid = Object.fromEntries(e.payers.map(([id, c]) => [names[id] ?? id, units(c)]));
    o.shares = Object.fromEntries(e.shares.map(([id, c]) => [names[id] ?? id, units(c)]));
    o.split = e.split;
    if (e.category) o.category = e.category;
  }
  if (e.notes) o.notes = e.notes;
  if (e.external_ref) o.ref = e.external_ref;
  if (e.deleted_at) o.deleted = true;
  return o;
}

async function balancesOf(db, me, g) {
  const mem = await members(db, g.id);
  const names = nameMap(mem, me);
  const ex = await expensesOf(db, g.id);
  const s = settle(g, ex);
  return {
    mem, names, ex,
    view: {
      group: g.name,
      currency: g.currency,
      balances: Object.fromEntries(mem.map((m) => [names[m.id], units(s.balances[m.id] || 0)])),
      settle_up: s.debts.map((d) => `${names[d.from]} pays ${names[d.to]} ${units(d.amount)}`),
    },
  };
}

// An expense as the API takes it, from the tool's friendlier input.
function toBody(input, mem, me, defaults = {}) {
  const b = { ...defaults };
  if (input.description != null) b.description = input.description;
  if (input.amount != null) b.amount_cents = cents(input.amount, 'amount');
  if (input.currency != null) b.currency = String(input.currency).toUpperCase();
  if (input.date != null) b.date = input.date;
  if (input.category != null) b.category = input.category;
  if (input.notes != null) b.notes = input.notes;
  if (input.ref != null) b.ref = String(input.ref);
  if (input.repeat !== undefined) b.repeat = input.repeat || null;
  const amount = b.amount_cents;
  if (input.payers != null) {
    b.payers = input.payers.map((p) => ({ id: personIn(mem, me, p.name ?? p.person).id, cents: cents(p.amount, `what ${p.name} paid`) }));
  } else if (input.paid_by != null || !b.payers) {
    b.payers = [{ id: personIn(mem, me, input.paid_by ?? 'me').id, cents: amount }];
  } else if (b.payers.length === 1 && input.amount != null) {
    b.payers = [{ id: b.payers[0].id, cents: amount }];
  }
  if (input.items != null) {
    // Itemised: each item shared by who had it; extras on top in proportion.
    b.split = 'items';
    b.items = input.items.map((it) => ({ name: String(it.name ?? ''), cents: cents(it.amount, `the price of ${it.name}`), people: (it.people ?? mem.map((m) => m.name)).map((n) => personIn(mem, me, n).id) }));
    delete b.shares;
    return b;
  }
  const split = input.split ?? (b.split === 'items' ? 'equal' : b.split) ?? 'equal';
  if (input.split != null || input.between != null || input.values != null || !b.shares) {
    b.split = split;
    if (split === 'equal') {
      // Who shares it: those named; else, when editing an equal split, the
      // same people as before; else everyone in the group.
      const keep = input.split == null && defaults.split === 'equal' && defaults.shares;
      const who = input.between ? input.between.map((n) => personIn(mem, me, n)) : keep ? defaults.shares.map((x) => ({ id: x.id })) : mem;
      b.shares = who.map((m) => ({ id: m.id }));
    } else {
      if (!input.values || typeof input.values !== 'object') throw new HttpError(400, `give values for a ${split} split, e.g. {"Sam": 2, "me": 1}`);
      b.shares = Object.entries(input.values).map(([n, v]) => ({ id: personIn(mem, me, n).id, value: split === 'exact' ? cents(v, `${n}'s amount`) : Number(v) }));
    }
  }
  return b;
}

// ---------- tools ----------

const S = { type: 'string' };
const N = { type: 'number' };
const GROUP = { description: 'Group name or id. Optional if you are in only one active group.', oneOf: [S, N] };
const EXPENSE_FIELDS = {
  description: { ...S, description: 'What it was for' },
  amount: { ...N, description: 'Total, in units (12.5 = 12.50)' },
  currency: { ...S, description: 'If not the group currency (e.g. EUR); converted at that day\'s rate' },
  date: { ...S, description: 'YYYY-MM-DD; default today' },
  paid_by: { ...S, description: 'Who paid (name or "me"); default me' },
  payers: { type: 'array', description: 'Several payers instead of paid_by; amounts must add up to amount', items: { type: 'object', properties: { name: S, amount: N }, required: ['name', 'amount'] } },
  split: { type: 'string', enum: ['equal', 'exact', 'percent', 'shares'], description: 'Default equal' },
  between: { type: 'array', items: S, description: 'For an equal split: who shares it (default everyone in the group)' },
  values: { type: 'object', additionalProperties: N, description: 'For exact/percent/shares: {"name": amount | percent | shares}' },
  category: { ...S, description: 'General, Food & drink, Groceries, Transport, Accommodation, Activities, Shopping, Bills, Rent, Gifts, Other' },
  notes: S,
  ref: { ...S, description: 'Your id for it (receipt, bank transaction); an expense with a ref already in the group is skipped' },
  items: { type: 'array', description: 'Itemised bill instead of split: each item shared equally by who had it (default everyone); anything amount adds on top (tax, tip) is shared in proportion', items: { type: 'object', properties: { name: S, amount: N, people: { type: 'array', items: S } }, required: ['name', 'amount'] } },
  repeat: { type: 'string', enum: ['weekly', 'monthly', 'yearly'], description: 'Make it recurring: a copy is added automatically on each due date' },
};

const TOOLS = [
  {
    name: 'list_groups',
    description: 'Your groups with your balance in each (positive: you are owed) and members.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async run(db, me) {
      const groups = await myGroups(db, me);
      const out = [];
      for (const g of groups) {
        const mem = await members(db, g.id);
        out.push({ id: g.id, name: g.name, currency: g.currency, archived: !!g.archived, my_balance: units(g.mine), members: mem.map((m) => (m.id === me.person_id ? `${m.name} (me)` : m.name)), expenses: g.count, last: g.last });
      }
      return { me: me.name, groups: out };
    },
  },
  {
    name: 'get_group',
    description: 'A group\'s balances, who should pay whom to settle up, totals and recent expenses.',
    inputSchema: { type: 'object', properties: { group: GROUP, recent: { ...N, description: 'How many recent expenses (default 10, max 100)' } } },
    annotations: { readOnlyHint: true },
    async run(db, me, a) {
      const g = await findGroup(db, me, a.group);
      const { names, ex, view } = await balancesOf(db, me, g);
      const spent = ex.filter((e) => !e.is_payment);
      return {
        ...view,
        total_spent: units(spent.reduce((t, e) => t + e.amount_cents, 0)),
        expenses: ex.length,
        recent: ex.slice(0, Math.min(100, Math.max(0, a.recent ?? 10))).map((e) => compactExpense(e, names, g.currency)),
      };
    },
  },
  {
    name: 'find_expenses',
    description: 'Search a group\'s expenses by text, date range or person (newest first).',
    inputSchema: {
      type: 'object',
      properties: {
        group: GROUP,
        query: { ...S, description: 'Text in the description, notes, category or ref' },
        since: { ...S, description: 'YYYY-MM-DD, inclusive' },
        until: { ...S, description: 'YYYY-MM-DD, inclusive' },
        person: { ...S, description: 'Only expenses this person paid for or shares' },
        include_deleted: { type: 'boolean' },
        limit: { ...N, description: 'Default 30, max 200' },
      },
    },
    annotations: { readOnlyHint: true },
    async run(db, me, a) {
      const g = await findGroup(db, me, a.group);
      const mem = await members(db, g.id);
      const names = nameMap(mem, me);
      let ex = await expensesOf(db, g.id);
      if (a.include_deleted) ex = ex.concat(await expensesOf(db, g.id, { deleted: true }));
      const q = norm(a.query);
      const pid = a.person != null ? personIn(mem, me, a.person).id : null;
      const hits = ex.filter((e) => (!q || [e.description, e.notes, e.category, e.external_ref].some((t) => norm(t).includes(q)))
        && (!a.since || e.date >= a.since) && (!a.until || e.date <= a.until)
        && (pid == null || e.payers.some(([id]) => id === pid) || e.shares.some(([id]) => id === pid)))
        .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : y.id - x.id));
      const limit = Math.min(200, Math.max(1, a.limit ?? 30));
      return { group: g.name, currency: g.currency, found: hits.length, expenses: hits.slice(0, limit).map((e) => compactExpense(e, names, g.currency)) };
    },
  },
  {
    name: 'add_expenses',
    description: `Add one or more expenses (up to ${MAX_BATCH}) to a group in one call. Each is checked and added on its own; failures are reported without stopping the rest. Returns the new balances.`,
    inputSchema: {
      type: 'object',
      properties: {
        group: GROUP,
        expenses: { type: 'array', maxItems: MAX_BATCH, items: { type: 'object', properties: EXPENSE_FIELDS, required: ['description', 'amount'] } },
      },
      required: ['expenses'],
    },
    async run(db, me, a) {
      const g = await findGroup(db, me, a.group);
      if (!Array.isArray(a.expenses) || !a.expenses.length) throw new HttpError(400, 'give at least one expense');
      if (a.expenses.length > MAX_BATCH) throw new HttpError(400, `at most ${MAX_BATCH} expenses per call`);
      const mem = await members(db, g.id);
      const added = [];
      const skipped = [];
      const failed = [];
      for (const [i, input] of a.expenses.entries()) {
        try {
          const r = await createExpense(db, me, g, toBody(input, mem, me, { date: today() }));
          if (r.duplicate) skipped.push({ index: i, ref: input.ref, id: r.id });
          else added.push({ index: i, id: r.id, desc: input.description, amount: units(r.amount_cents) });
        } catch (err) {
          failed.push({ index: i, desc: input.description, error: err.message });
        }
      }
      const { view } = await balancesOf(db, me, g);
      return { added, ...(skipped.length ? { skipped_already_added: skipped } : {}), ...(failed.length ? { failed } : {}), ...view };
    },
  },
  {
    name: 'record_payment',
    description: 'Record money paid back between two people (settling up). Returns the new balances.',
    inputSchema: {
      type: 'object',
      properties: { group: GROUP, from: { ...S, description: 'Who paid; default me' }, to: { ...S, description: 'Who received it' }, amount: N, date: { ...S, description: 'YYYY-MM-DD; default today' }, ref: EXPENSE_FIELDS.ref },
      required: ['to', 'amount'],
    },
    async run(db, me, a) {
      const g = await findGroup(db, me, a.group);
      const mem = await members(db, g.id);
      const from = personIn(mem, me, a.from ?? 'me');
      const to = personIn(mem, me, a.to);
      const c = cents(a.amount, 'amount');
      const r = await createExpense(db, me, g, { is_payment: true, description: 'Payment', amount_cents: c, currency: g.currency, date: a.date || today(), split: 'exact', payers: [{ id: from.id, cents: c }], shares: [{ id: to.id, value: c }], ref: a.ref });
      const { view } = await balancesOf(db, me, g);
      return { [r.duplicate ? 'already_recorded' : 'recorded']: r.id, ...view };
    },
  },
  {
    name: 'update_expense',
    description: 'Change an expense or payment by id; give only the fields to change (the rest stay). Returns the new balances.',
    inputSchema: { type: 'object', properties: { id: N, ...Object.fromEntries(Object.entries(EXPENSE_FIELDS).filter(([k]) => k !== 'ref')) }, required: ['id'] },
    async run(db, me, a) {
      const e = await db.prepare('SELECT group_id FROM expenses WHERE id = ?').bind(a.id).first();
      if (!e) throw new HttpError(404, `no expense ${a.id}`);
      const g = await groupFor(db, me, e.group_id);
      const mem = await members(db, g.id);
      const cur = [...await expensesOf(db, g.id)].find((x) => x.id === Number(a.id));
      if (!cur) throw new HttpError(400, 'it is deleted; restore it first');
      // What's there now, as the API takes it; then the changes on top.
      const typed = (c) => (cur.currency ? Math.round((c * cur.original_cents) / cur.amount_cents) : c);
      const defaults = {
        description: cur.description, amount_cents: cur.original_cents ?? cur.amount_cents, currency: cur.currency || g.currency, date: cur.date,
        category: cur.category, notes: cur.notes, split: cur.split, is_payment: !!cur.is_payment,
        payers: cur.payers.map(([id, c]) => ({ id, cents: typed(c) })),
        shares: cur.shares.map(([id, c]) => ({ id, value: cur.split === 'exact' ? typed(c) : cur.values[id] })),
      };
      const changesShares = ['split', 'between', 'values'].some((k) => a[k] != null);
      const b = toBody(a, mem, me, defaults);
      if (!changesShares && a.amount != null && cur.split === 'exact') throw new HttpError(400, 'it is split by exact amounts: give values with the new amount');
      if (cur.is_payment) b.shares = [{ id: cur.shares[0][0], value: b.amount_cents }];
      await updateExpense(db, me, a.id, b);
      const { names, view } = await balancesOf(db, me, g);
      const after = (await expensesOf(db, g.id)).find((x) => x.id === Number(a.id));
      return { updated: compactExpense(after, names, g.currency), ...view };
    },
  },
  {
    name: 'delete_expenses',
    description: 'Delete expenses or payments by id (they can be restored). Returns the new balances.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: N } }, required: ['ids'] },
    annotations: { destructiveHint: true },
    async run(db, me, a) {
      if (!Array.isArray(a.ids) || !a.ids.length) throw new HttpError(400, 'give the ids to delete');
      const deleted = [];
      const failed = [];
      let g = null;
      for (const id of a.ids) {
        try {
          g = (await deleteExpense(db, me, id)).g;
          deleted.push(id);
        } catch (err) {
          failed.push({ id, error: err.message });
        }
      }
      return { deleted, ...(failed.length ? { failed } : {}), ...(g ? (await balancesOf(db, me, g)).view : {}) };
    },
  },
  {
    name: 'restore_expense',
    description: 'Bring back a deleted expense or payment by id.',
    inputSchema: { type: 'object', properties: { id: N }, required: ['id'] },
    async run(db, me, a) {
      const { g } = await restoreExpense(db, me, a.id);
      return { restored: a.id, ...(await balancesOf(db, me, g)).view };
    },
  },
];

// ---------- protocol ----------

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-expose-headers': 'mcp-protocol-version',
};
const reply = (data, status = 200, extra = {}) => new Response(data == null ? null : JSON.stringify(data), {
  status, headers: { ...(data == null ? {} : { 'content-type': 'application/json' }), 'cache-control': 'no-store', ...CORS, ...extra },
});
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function answer(msg, env, me) {
  const { id, method, params = {} } = msg || {};
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(id, -32600, 'invalid request');
  const isNotification = id === undefined;
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'splits', title: 'Splits', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `unknown tool ${params.name}`);
      try {
        const out = await tool.run(env.DB, me, params.arguments || {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out } };
      } catch (err) {
        const message = err instanceof HttpError ? err.message : 'server error';
        if (!(err instanceof HttpError)) console.error(err);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } };
      }
    }
    default:
      if (isNotification || method.startsWith('notifications/')) return null;
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

export async function handleMcp(request, env, pathKey) {
  if (request.method === 'OPTIONS') return reply(null, 204);
  if (request.method !== 'POST') return reply(rpcError(null, -32000, 'use POST'), 405, { allow: 'POST, OPTIONS' });
  const header = request.headers.get('authorization') || '';
  const key = pathKey || (header.match(/^Bearer\s+(\S+)$/i) || [])[1];
  const me = key ? await identifyKey(env, key) : null;
  if (!me) return reply(rpcError(null, -32001, 'a valid Splits API key is needed (People page → API keys)'), 401, { 'www-authenticate': 'Bearer realm="splits"' });
  let msg;
  try {
    msg = await request.json();
  } catch {
    return reply(rpcError(null, -32700, 'parse error'), 400);
  }
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => answer(m, env, me)))).filter(Boolean);
    return out.length ? reply(out) : reply(null, 202);
  }
  const out = await answer(msg, env, me);
  return out ? reply(out) : reply(null, 202);
}
