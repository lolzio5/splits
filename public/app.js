import { itemized, shares as splitShares } from './split.js';

// ---------- helpers ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    // Through the style API: the page's security policy blocks style attributes.
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') el[k] = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmtCache = new Map();
const money = (cents, cur = 'GBP') => {
  if (!fmtCache.has(cur)) fmtCache.set(cur, new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur }));
  return fmtCache.get(cur).format((cents || 0) / 100);
};
const toCents = (s) => {
  const v = parseFloat(String(s).replace(/[^0-9.,-]/g, '').replace(',', '.'));
  return Number.isFinite(v) ? Math.round(v * 100) : NaN;
};
const today = () => new Date().toISOString().slice(0, 10);
const shortDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.slice(0, 4) === today().slice(0, 4) ? undefined : 'numeric' });
const CATEGORIES = ['General', 'Food & drink', 'Groceries', 'Transport', 'Accommodation', 'Activities', 'Shopping', 'Bills', 'Rent', 'Gifts', 'Other'];

let toastTimer;
function toast(msg, isError = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, isError ? 5000 : 2500);
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method, credentials: 'same-origin', redirect: 'manual',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Network error, or your login has expired. Reload the page.');
  }
  if (res.type === 'opaqueredirect' || res.status === 0) throw new Error('Your login has expired. Reload the page.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
// Sends a file as the request body (receipts).
async function upload(method, path, file) {
  const res = await fetch(path, { method, credentials: 'same-origin', redirect: 'manual', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file });
  if (res.type === 'opaqueredirect' || res.status === 0) throw new Error('Your login has expired. Reload the page.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return data;
}

async function run(fn) {
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
    return undefined;
  }
}

// A form in a dialog. With onSave, "save" runs it first and the dialog stays
// open (keeping what was typed) unless it succeeds.
function dialog(title, body, buttons, { wide = false, onSave = null } = {}) {
  const form = h('form', { method: 'dialog' },
    h('h2', {}, title),
    body,
    h('p', { class: 'form-row buttons' }, buttons.map(([value, label, cls]) => h('button', { value, class: cls, formnovalidate: value !== 'save' }, label))));
  const dlg = h('dialog', { class: `card${wide ? ' wide' : ''}` }, form);
  if (onSave) {
    form.addEventListener('submit', async (ev) => {
      if (ev.submitter?.value !== 'save') return;
      ev.preventDefault();
      ev.submitter.disabled = true;
      const ok = await run(onSave);
      ev.submitter.disabled = false;
      if (ok) dlg.close('save');
    });
  }
  document.body.append(dlg);
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue); }));
}

const state = { me: null, people: [], currencies: [] };
const personName = (id) => (id === state.me?.person_id ? 'You' : state.people.find((p) => p.id === id)?.name ?? '?');
const mount = (...nodes) => document.getElementById('app').replaceChildren(...nodes.flat().filter(Boolean));

async function loadInit() {
  const init = await api('GET', '/api/init');
  Object.assign(state, init);
  document.getElementById('who').textContent = `${init.me.name} · ${init.me.email}`;
}

// "You owe Sam £12.00" / "Sam owes you £12.00" / "Sam owes Alex £12.00"
function debtLine(d, cur) {
  const me = state.me.person_id;
  if (d.from === me) return ['You owe ', h('strong', {}, personName(d.to)), ' ', h('strong', { class: 'owe' }, money(d.amount, cur))];
  if (d.to === me) return [h('strong', {}, personName(d.from)), ' owes you ', h('strong', { class: 'owed' }, money(d.amount, cur))];
  return [h('strong', {}, personName(d.from)), ' owes ', h('strong', {}, personName(d.to)), ' ', money(d.amount, cur)];
}

// ---------- home ----------

async function home() {
  const { groups, totals: tot } = await api('GET', '/api/home');
  const active = groups.filter((g) => !g.archived);
  // Totals in my home currency (converted at today's rate when a group uses another).
  const hc = tot.currency;
  const totals = { [hc]: { owed: tot.owed, owe: tot.owe } };
  const curs = tot.owed || tot.owe ? [hc] : [];
  const homeSel = h('select', { class: 'small', onchange: (ev) => run(async () => { await api('PUT', '/api/me', { home_currency: ev.target.value }); state.me.home_currency = ev.target.value; route(); }) },
    state.currencies.map((c) => h('option', { value: c, selected: c === hc }, c)));
  mount(
    h('div', { class: 'toolbar' }, h('h1', {}, 'Your balances'), h('span', { class: 'spacer' }),
      h('button', { class: 'primary', onclick: newGroup }, '+ New group')),
    h('div', { class: 'grid stats' },
      curs.length ? curs.map((c) => [
        h('div', { class: 'card stat' }, h('div', { class: 'label' }, `You are owed${curs.length > 1 ? ` (${c})` : ''}`), h('div', { class: 'value owed' }, money(totals[c].owed, c))),
        h('div', { class: 'card stat' }, h('div', { class: 'label' }, `You owe${curs.length > 1 ? ` (${c})` : ''}`), h('div', { class: 'value owe' }, money(totals[c].owe, c))),
      ]) : h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Balance'), h('div', { class: 'value' }, 'All settled up'))),
    h('p', { class: 'muted small' }, 'Totals in ', homeSel, tot.approx ? ' · groups in other currencies converted at today’s rate' : ''),
    h('div', { class: 'card' },
      h('h2', {}, 'Groups'),
      groups.length ? h('ul', { class: 'list' }, [...active, ...groups.filter((g) => g.archived)].map((g) => h('li', { class: g.archived ? 'archived' : '' },
        h('a', { href: `#/groups/${g.id}`, class: 'grow' }, h('strong', {}, g.name), g.archived ? h('span', { class: 'pill' }, 'archived') : null,
          h('div', { class: 'muted small' }, `${g.count} expense${g.count === 1 ? '' : 's'}${g.last ? ` · last ${shortDate(g.last)}` : ''}`)),
        h('span', { class: `num ${g.mine > 0 ? 'owed' : g.mine < 0 ? 'owe' : 'muted'}` },
          g.mine > 0 ? `you are owed ${money(g.mine, g.currency)}` : g.mine < 0 ? `you owe ${money(-g.mine, g.currency)}` : 'settled up',
          g.mine && g.currency !== hc && g.rate_to_home ? h('div', { class: 'muted small' }, `≈ ${money(Math.abs(Math.round(g.mine * g.rate_to_home)), hc)}`) : null))))
        : h('p', { class: 'muted' }, 'No groups yet. Make one for a trip, a flat or a friend.')),
    groups.some((g) => g.debts.length) && h('div', { class: 'card' },
      h('h2', {}, 'Who owes what'),
      h('ul', { class: 'list' }, groups.flatMap((g) => g.debts.map((d) => h('li', {},
        h('span', { class: 'grow' }, debtLine(d, g.currency)),
        h('a', { href: `#/groups/${g.id}`, class: 'muted small' }, g.name)))))),
  );
}

// ---------- groups ----------

function peoplePicker(selected = new Set()) {
  const others = state.people.filter((p) => p.id !== state.me.person_id);
  const boxes = others.map((p) => {
    const cb = h('input', { type: 'checkbox', value: p.id, checked: selected.has(p.id) });
    return { p, cb, el: h('label', { class: 'check' }, cb, p.name, p.email ? h('span', { class: 'muted small' }, ` (${p.email})`) : '') };
  });
  const names = h('input', { type: 'text', placeholder: 'New people, separated by commas (e.g. Sam, Alex)' });
  return {
    el: [others.length ? h('div', { class: 'choices' }, boxes.map((b) => b.el)) : null, h('label', { class: 'field' }, 'Add people by name', names)],
    value: () => ({ members: boxes.filter((b) => b.cb.checked).map((b) => b.p.id), newNames: names.value.split(',').map((s) => s.trim()).filter(Boolean) }),
  };
}

async function newGroup() {
  const name = h('input', { type: 'text', required: true, placeholder: 'e.g. Lisbon trip' });
  const currency = h('select', {}, state.currencies.map((c) => h('option', { value: c, selected: c === 'GBP' }, c)));
  const picker = peoplePicker();
  const choice = await dialog('New group', [
    h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Name', name), h('label', { class: 'field' }, 'Currency', currency)),
    h('p', { class: 'muted small' }, 'You are in it. Who else?'),
    picker.el,
  ], [['save', 'Create', 'primary'], ['cancel', 'Cancel']], { onSave: async () => {
    const r = await api('POST', '/api/groups', { name: name.value, currency: currency.value, ...picker.value() });
    await loadInit();
    location.hash = `#/groups/${r.id}`;
    return true;
  } });
  if (choice !== 'save') return;
}

async function groupPage(id) {
  const d = await api('GET', `/api/groups/${id}`);
  const g = d.group;
  const cur = g.currency;
  const me = state.me.person_id;
  const nameIn = (pid) => (pid === me ? 'You' : d.members.find((m) => m.id === pid)?.name ?? personName(pid));

  const balanceRows = d.members.map((m) => ({ m, v: d.balances[m.id] || 0 })).sort((a, b) => b.v - a.v);
  const record = (debt) => paymentDialog(d, { from: debt.from, to: debt.to, amount: debt.amount });

  mount(
    h('div', { class: 'toolbar' },
      h('a', { href: '#/' }, '←'),
      h('h1', {}, g.name), g.archived ? h('span', { class: 'pill' }, 'archived') : null,
      h('span', { class: 'spacer' }),
      h('a', { class: 'button', href: `/api/groups/${g.id}/export.csv`, download: '' }, 'Export CSV'),
      h('button', { onclick: () => paymentDialog(d) }, 'Settle up'),
      h('button', { class: 'primary', onclick: () => expenseDialog(d) }, '+ Add expense')),
    h('div', { class: 'grid' },
      h('div', { class: 'card' },
        h('h2', {}, 'Balances'),
        h('ul', { class: 'list' }, balanceRows.map(({ m, v }) => h('li', {},
          h('span', { class: 'grow' }, nameIn(m.id), m.email ? '' : h('span', { class: 'muted small' }, ' · name only')),
          h('span', { class: `num ${v > 0 ? 'owed' : v < 0 ? 'owe' : 'muted'}` }, v > 0 ? `gets back ${money(v, cur)}` : v < 0 ? `owes ${money(-v, cur)}` : 'settled up')))),
        h('p', { class: 'muted small' }, `Total spent ${money(d.totals.spent, cur)}`, d.totals.shares[me] ? ` · your share ${money(d.totals.shares[me], cur)}` : '')),
      h('div', { class: 'card' },
        h('h2', {}, g.simplify ? 'To settle up' : 'Who owes whom'),
        d.debts.length ? h('ul', { class: 'list' }, d.debts.map((x) => h('li', {},
          h('span', { class: 'grow' }, debtLine(x, cur)),
          h('button', { class: 'small', onclick: () => record(x) }, 'Record')))) : h('p', { class: 'muted' }, 'Everyone is settled up.'),
        h('label', { class: 'check small muted' },
          h('input', { type: 'checkbox', checked: !!g.simplify, onchange: (e) => run(async () => { await api('PUT', `/api/groups/${g.id}`, { simplify: e.target.checked }); route(); }) }),
          'Simplify debts (fewest payments)'))),
    h('div', { class: 'card' },
      h('h2', {}, 'Expenses'),
      d.expenses.length ? h('ul', { class: 'list expenses' }, d.expenses.map((e) => {
        const paid = Object.fromEntries(e.payers);
        const owed = Object.fromEntries(e.shares);
        const mine = (paid[me] || 0) - (owed[me] || 0);
        const payerText = e.payers.length === 1 ? `${nameIn(e.payers[0][0])} paid` : `${e.payers.length} people paid`;
        return h('li', { class: `clickable${e.is_payment ? ' payment' : ''}`, onclick: () => (e.is_payment ? paymentDialog(d, null, e) : expenseDialog(d, e)) },
          h('span', { class: 'date small muted' }, shortDate(e.date)),
          h('span', { class: 'grow' },
            e.is_payment ? h('span', {}, `${nameIn(e.payers[0][0])} paid ${nameIn(e.shares[0][0])}`) : h('strong', {}, e.description),
            e.receipt_key ? h('span', { title: 'Has a receipt' }, ' 🧾') : null,
            e.repeat ? h('span', { class: 'pill', title: `Repeats; next on ${e.repeat_next}` }, `↻ ${e.repeat}`) : null,
            e.split === 'items' ? h('span', { class: 'pill' }, 'itemised') : null,
            h('div', { class: 'muted small' },
              e.is_payment ? 'payment' : [payerText, ' ', money(e.amount_cents, cur)],
              e.currency ? ` (${money(e.original_cents, e.currency)})` : '',
              e.category && !e.is_payment ? ` · ${e.category}` : '')),
          h('span', { class: `num small ${mine > 0 ? 'owed' : mine < 0 ? 'owe' : 'muted'}` },
            e.is_payment ? money(e.amount_cents, cur) : mine > 0 ? `you lent ${money(mine, cur)}` : mine < 0 ? `you borrowed ${money(-mine, cur)}` : 'not involved'));
      })) : h('p', { class: 'muted' }, 'No expenses yet.')),
    d.expenses.some((e) => !e.is_payment) && chartsCard(g),
    h('div', { class: 'grid' },
      h('div', { class: 'card' },
        h('h2', {}, 'Members'),
        h('ul', { class: 'list' }, d.members.map((m) => h('li', {},
          h('span', { class: 'grow' }, m.name, m.email ? h('span', { class: 'muted small' }, ` · ${m.email}`) : h('span', { class: 'muted small' }, ' · name only')),
          m.id !== me && h('button', { class: 'link small danger', onclick: () => removeMember(g, m) }, 'Remove')))),
        h('button', { onclick: () => addMember(d) }, '+ Add someone'),
        h('details', { class: 'small' }, h('summary', {}, 'Group settings'), groupSettings(d))),
      h('div', { class: 'card' },
        h('h2', {}, 'Activity'),
        d.activity.length ? h('ul', { class: 'list small' }, d.activity.slice(0, 15).map((a) => h('li', {},
          h('span', { class: 'grow' }, h('strong', {}, a.who), ' ', a.summary),
          h('span', { class: 'muted' }, shortDate(a.at.slice(0, 10)))))) : h('p', { class: 'muted' }, 'Nothing yet.'),
        d.deleted.length > 0 && h('details', { class: 'small' }, h('summary', {}, `Deleted expenses (${d.deleted.length})`),
          h('ul', { class: 'list' }, d.deleted.map((e) => h('li', {},
            h('span', { class: 'grow' }, `${shortDate(e.date)} · ${e.is_payment ? 'Payment' : e.description} · ${money(e.amount_cents, cur)}`),
            h('button', { class: 'link small', onclick: () => run(async () => { await api('POST', `/api/expenses/${e.id}/restore`); toast('Restored'); route(); }) }, 'Restore'))))))),
  );
}

function groupSettings(d) {
  const g = d.group;
  const name = h('input', { type: 'text', value: g.name });
  const currency = h('select', {}, state.currencies.map((c) => h('option', { value: c, selected: c === g.currency }, c)));
  const def = g.default_split ? JSON.parse(g.default_split) : null;
  const nameOf = (id) => d.members.find((m) => m.id === Number(id))?.name ?? '?';
  const defText = !def ? 'Equally between everyone (the usual)'
    : def.method === 'equal' ? `Equally between ${def.people.map(nameOf).join(', ')}`
      : `${{ exact: 'Exact amounts', percent: 'Percentages', shares: 'Shares' }[def.method]}: ${Object.entries(def.values).map(([id, v]) => `${nameOf(id)} ${def.method === 'exact' ? money(v, g.currency) : def.method === 'percent' ? `${v}%` : v}`).join(', ')}`;
  const save = () => run(async () => {
    const changing = currency.value !== g.currency;
    if (changing && d.expenses.length && !confirm(`Change the currency to ${currency.value}? Every expense is converted from what was entered at the rate on its own date, and balances will be in ${currency.value}.`)) return;
    const r = await api('PUT', `/api/groups/${g.id}`, { name: name.value, currency: currency.value });
    toast(r.converted ? `Saved · ${r.converted} expenses converted to ${currency.value}` : 'Saved');
    route();
  });
  return h('div', { class: 'settings' },
    h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Name', name), h('label', { class: 'field' }, 'Currency', currency)),
    h('p', { class: 'muted small' }, `Expenses entered in another currency are converted to ${g.currency} at that day’s rate. Changing the group’s currency converts every expense the same way.`),
    h('p', { class: 'small' }, 'Default split: ', h('strong', {}, defText),
      def ? h('button', { class: 'link small', onclick: () => run(async () => { await api('PUT', `/api/groups/${g.id}`, { default_split: null }); toast('Default split cleared'); route(); }) }, 'Clear') : null,
      h('div', { class: 'muted small' }, 'Set it with “Make this the group’s default split” when adding an expense.')),
    h('div', { class: 'form-row' },
      h('button', { onclick: save }, 'Save'),
      h('button', { onclick: () => run(async () => { await api('PUT', `/api/groups/${g.id}`, { archived: !g.archived }); route(); }) }, g.archived ? 'Unarchive' : 'Archive'),
      !d.expenses.length && h('button', { class: 'danger', onclick: () => confirm(`Delete “${g.name}”?`) && run(async () => { await api('DELETE', `/api/groups/${g.id}`); location.hash = '#/'; }) }, 'Delete group')));
}

// Spending by category and by month, for the group and for me.
function chartsCard(g) {
  const card = h('div', { class: 'card' }, h('h2', {}, 'Spending'), h('p', { class: 'muted small' }, 'Loading…'));
  api('GET', `/api/groups/${g.id}/stats`).then((st) => {
    const cur = st.currency;
    const bars = (rows, label) => {
      const max = Math.max(1, ...rows.map((r) => r.total));
      return h('div', { class: 'chart' }, h('h3', {}, label), rows.map((r) => h('div', { class: 'chart-row' },
        h('span', { class: 'chart-label' }, r.name),
        h('span', { class: 'chart-bar' },
          h('span', { class: 'bar-all', style: `width:${(r.total / max) * 100}%` }),
          h('span', { class: 'bar-mine', style: `width:${(r.mine / max) * 100}%` })),
        h('span', { class: 'num small' }, money(r.total, cur), h('span', { class: 'muted' }, ` · you ${money(r.mine, cur)}`)))));
    };
    const monthName = (m) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
    card.replaceChildren(
      h('h2', {}, 'Spending'),
      h('div', { class: 'chart-legend small muted' }, h('span', { class: 'swatch all' }), 'Group ', h('span', { class: 'swatch mine' }), 'Your share'),
      h('div', { class: 'grid charts' }, bars(st.categories, 'By category'), bars(st.months.map((m) => ({ ...m, name: monthName(m.name) })), 'By month')));
  }).catch((err) => card.replaceChildren(h('h2', {}, 'Spending'), h('p', { class: 'muted' }, err.message)));
  return card;
}

async function addMember(d) {
  const inGroup = new Set(d.members.map((m) => m.id));
  const known = state.people.filter((p) => !inGroup.has(p.id));
  const pick = h('select', {}, h('option', { value: '' }, known.length ? 'Choose someone…' : 'Nobody else yet'), known.map((p) => h('option', { value: p.id }, p.name + (p.email ? ` (${p.email})` : ''))));
  const name = h('input', { type: 'text', placeholder: 'or a new name' });
  const choice = await dialog('Add someone', [
    h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Someone you know', pick)),
    h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Someone new (just a name; they don’t need to log in)', name)),
  ], [['save', 'Add', 'primary'], ['cancel', 'Cancel']], { onSave: async () => {
    await api('POST', `/api/groups/${d.group.id}/members`, pick.value ? { person_id: Number(pick.value) } : { name: name.value });
    return true;
  } });
  if (choice !== 'save') return;
  await loadInit();
  route();
}

function removeMember(g, m) {
  if (!confirm(`Remove ${m.name} from ${g.name}?`)) return;
  run(async () => { await api('DELETE', `/api/groups/${g.id}/members/${m.id}`); toast('Removed'); route(); });
}

// ---------- expense form ----------

async function expenseDialog(d, existing = null) {
  const g = d.group;
  const me = state.me.person_id;
  const ids = d.members.map((m) => m.id);
  const nameIn = (pid) => (pid === me ? 'You' : d.members.find((m) => m.id === pid)?.name ?? '?');
  const e = existing;
  const typedCur = e?.currency || g.currency;
  const typed = (cents) => (e?.currency ? Math.round((cents * e.original_cents) / e.amount_cents) : cents); // back to what was typed
  // A new expense starts from the group's default split, if it has one.
  const def = !e && g.default_split ? JSON.parse(g.default_split) : null;

  const desc = h('input', { type: 'text', required: true, value: e?.description || '', placeholder: 'e.g. Dinner' });
  const amount = h('input', { type: 'text', inputmode: 'decimal', required: true, value: e ? (((e.original_cents ?? e.amount_cents)) / 100).toFixed(2) : '', placeholder: '0.00', size: 9 });
  const currency = h('select', {}, state.currencies.map((c) => h('option', { value: c, selected: c === typedCur }, c)));
  const date = h('input', { type: 'date', value: e?.date || today() });
  const category = h('select', {}, CATEGORIES.map((c) => h('option', { value: c, selected: c === (e?.category || 'General') }, c)));
  const notes = h('textarea', { rows: 2, placeholder: 'Notes (optional)' }, e?.notes || '');
  const repeat = h('select', {}, [['', 'Doesn’t repeat'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['yearly', 'Every year']].map(([v, l]) => h('option', { value: v, selected: (e?.repeat || '') === v }, l)));
  const convertNote = h('p', { class: 'muted small' });

  // Who paid: one person, or several with amounts.
  const multi = e && e.payers.length > 1;
  const payer = h('select', {}, ids.map((id) => h('option', { value: id, selected: e ? e.payers[0][0] === id : id === me }, nameIn(id))));
  const payerAmounts = new Map(ids.map((id) => {
    const p = e?.payers.find(([pid]) => pid === id);
    return [id, h('input', { type: 'text', inputmode: 'decimal', size: 8, value: p ? (typed(p[1]) / 100).toFixed(2) : '' })];
  }));
  const multiBox = h('input', { type: 'checkbox', checked: multi });
  const payersArea = h('div');

  // How it's split.
  let method = e?.split || def?.method || 'equal';
  const startPeople = e ? new Set(e.shares.map(([pid]) => pid)) : def?.method === 'equal' ? new Set(def.people) : new Set(ids);
  const included = new Map(ids.map((id) => [id, h('input', { type: 'checkbox', checked: startPeople.has(id) })]));
  const values = new Map(ids.map((id) => {
    let v = '';
    if (e && !['equal', 'items'].includes(e.split)) {
      if (e.split === 'exact') { const sh = e.shares.find(([pid]) => pid === id); v = sh ? (typed(sh[1]) / 100).toFixed(2) : ''; } else v = e.values[id] ?? '';
    } else if (def?.values) v = def.values[id] != null ? String(def.method === 'exact' ? (def.values[id] / 100).toFixed(2) : def.values[id]) : '';
    return [id, h('input', { type: 'text', inputmode: 'decimal', size: 7, value: v })];
  }));
  // Itemised: rows of name, price and who had it.
  const items = [];
  const itemsArea = h('div', { class: 'items' });
  const addItem = (it = {}) => {
    const row = {
      name: h('input', { type: 'text', placeholder: 'Item', value: it.name || '', size: 14 }),
      price: h('input', { type: 'text', inputmode: 'decimal', placeholder: '0.00', size: 7, value: it.cents ? (it.cents / 100).toFixed(2) : it.amount ? Number(it.amount).toFixed(2) : '' }),
      people: new Map(ids.map((id) => [id, h('input', { type: 'checkbox', checked: it.people ? it.people.includes(id) : true })])),
    };
    for (const el of [row.name, row.price, ...row.people.values()]) el.addEventListener('input', update);
    items.push(row);
    renderSplit();
  };
  if (e?.items) for (const it of JSON.parse(e.items)) addItemSilently(it);
  function addItemSilently(it) {
    const row = {
      name: h('input', { type: 'text', placeholder: 'Item', value: it.name || '', size: 14 }),
      price: h('input', { type: 'text', inputmode: 'decimal', placeholder: '0.00', size: 7, value: it.cents ? (typed(it.cents) / 100).toFixed(2) : '' }),
      people: new Map(ids.map((id) => [id, h('input', { type: 'checkbox', checked: it.people.includes(id) })])),
    };
    for (const el of [row.name, row.price, ...row.people.values()]) el.addEventListener('input', update);
    items.push(row);
  }
  const readItems = () => items.map((r) => ({ name: r.name.value, cents: toCents(r.price.value), people: ids.filter((id) => r.people.get(id).checked) })).filter((it) => it.name || it.cents);

  const tabs = h('div', { class: 'segmented', role: 'group' });
  const splitArea = h('div');
  const preview = h('p', { class: 'small preview' });
  const saveDefault = h('input', { type: 'checkbox' });

  // Receipt: attach a photo or PDF, or scan a photo to fill the form.
  let receiptFile = null;
  let removeReceipt = false;
  const fileInput = h('input', { type: 'file', accept: 'image/*,application/pdf', hidden: true });
  const receiptInfo = h('span', { class: 'small muted' });
  const scanBtn = h('button', { type: 'button', class: 'small', onclick: () => scanReceipt() }, 'Scan receipt');
  const showReceipt = () => receiptInfo.replaceChildren(
    receiptFile ? `📎 ${receiptFile.name}` : e?.receipt_key && !removeReceipt ? h('a', { href: `/api/expenses/${e.id}/receipt`, target: '_blank', rel: 'noopener' }, '🧾 View receipt') : 'No receipt',
    (receiptFile || (e?.receipt_key && !removeReceipt)) ? h('button', { type: 'button', class: 'link small danger', onclick: () => { receiptFile = null; removeReceipt = !!e?.receipt_key; showReceipt(); } }, 'Remove') : null);
  fileInput.addEventListener('change', () => { receiptFile = fileInput.files[0] || null; removeReceipt = false; showReceipt(); });
  async function scanReceipt() {
    if (!receiptFile || !receiptFile.type.startsWith('image/')) {
      fileInput.click();
      fileInput.addEventListener('change', () => receiptFile?.type.startsWith('image/') && scanReceipt(), { once: true });
      return;
    }
    scanBtn.disabled = true;
    scanBtn.textContent = 'Reading…';
    const r = await run(() => upload('POST', '/api/scan', receiptFile));
    scanBtn.disabled = false;
    scanBtn.textContent = 'Scan receipt';
    if (!r) return;
    if (r.description && !desc.value) desc.value = r.description;
    if (r.total) amount.value = r.total.toFixed(2);
    if (r.date) date.value = r.date;
    if (r.currency && state.currencies.includes(r.currency)) currency.value = r.currency;
    if (r.items?.length) {
      items.length = 0;
      for (const it of r.items) addItemSilently({ name: it.name, cents: Math.round(it.amount * 100), people: ids });
      method = 'items';
    }
    renderSplit();
    toast(`Read the receipt${r.items?.length ? ` (${r.items.length} items)` : ''}: check it before saving`);
  }

  const readPayers = () => {
    const total = toCents(amount.value);
    if (!multiBox.checked) return [{ id: Number(payer.value), cents: total }];
    return ids.map((id) => ({ id, cents: toCents(payerAmounts.get(id).value || '0') })).filter((p) => p.cents > 0);
  };
  const readShares = () => (method === 'equal'
    ? ids.filter((id) => included.get(id).checked).map((id) => ({ id }))
    : ids.map((id) => ({ id, value: method === 'exact' ? toCents(values.get(id).value || '0') : parseFloat(values.get(id).value || '0') || 0 })));

  function update() {
    const total = toCents(amount.value);
    const cur = currency.value;
    convertNote.textContent = cur !== g.currency ? `Entered in ${cur}: converted to ${g.currency} at the rate on that day when saved.` : '';
    if (!(total > 0)) { preview.replaceChildren(h('span', { class: 'muted' }, 'Enter the amount to see each share.')); return; }
    const paidSum = readPayers().reduce((t, p) => t + (p.cents || 0), 0);
    const problems = [];
    if (multiBox.checked && paidSum !== total) problems.push(`paid adds up to ${money(paidSum, cur)}, not ${money(total, cur)}`);
    let parts = null;
    let note = '';
    try {
      if (method === 'items') {
        const its = readItems();
        parts = itemized(total, its);
        const extra = total - its.reduce((t, it) => t + it.cents, 0);
        if (extra) note = ` (incl. ${money(extra, cur)} tax/tip/service shared in proportion)`;
      } else parts = splitShares(total, method, readShares().filter((x) => method === 'equal' || x.value > 0));
    } catch (err) {
      problems.push(err.message);
    }
    preview.replaceChildren(
      problems.length ? h('span', { class: 'owe' }, problems.join(' · ')) : null,
      parts && !problems.length ? [[...parts].map(([id, c], i) => [i ? ' · ' : '', `${nameIn(id)} ${money(c, cur)}`]), note] : null);
  }

  const renderPayers = () => {
    payersArea.replaceChildren(multiBox.checked
      ? h('div', { class: 'rows' }, ids.map((id) => h('label', { class: 'row-input' }, h('span', {}, nameIn(id)), payerAmounts.get(id))))
      : h('label', { class: 'field' }, 'Paid by', payer));
    update();
  };
  function renderSplit() {
    tabs.replaceChildren(...[['equal', 'Equally'], ['exact', 'Exact amounts'], ['percent', 'Percentages'], ['shares', 'Shares'], ['items', 'Items']].map(([m, label]) =>
      h('button', { type: 'button', class: m === method ? 'active' : '', onclick: () => { method = m; if (m === 'items' && !items.length) addItem(); else renderSplit(); } }, label)));
    const unit = { exact: currency.value, percent: '%', shares: 'shares' }[method];
    if (method === 'items') {
      itemsArea.replaceChildren(
        ...items.map((r, i) => h('div', { class: 'item-row' },
          r.name, r.price,
          h('span', { class: 'chips' }, ids.map((id) => h('label', { class: 'chip' }, r.people.get(id), nameIn(id)))),
          h('button', { type: 'button', class: 'link small danger', onclick: () => { items.splice(i, 1); renderSplit(); } }, '✕'))),
        h('button', { type: 'button', class: 'link small', onclick: () => addItem() }, '+ Add item'),
        h('p', { class: 'muted small' }, 'Anything the total adds on top of the items (tax, tip, service) is shared in proportion to what each person had.'));
      splitArea.replaceChildren(itemsArea);
    } else {
      splitArea.replaceChildren(method === 'equal'
        ? h('div', { class: 'rows' }, ids.map((id) => h('label', { class: 'check' }, included.get(id), nameIn(id))))
        : h('div', { class: 'rows' }, ids.map((id) => h('label', { class: 'row-input' }, h('span', {}, nameIn(id)), values.get(id), h('span', { class: 'muted small' }, unit)))));
    }
    saveDefault.parentElement && (saveDefault.parentElement.hidden = method === 'items');
    update();
  }
  for (const el of [amount, currency, payer, ...payerAmounts.values(), ...values.values(), ...included.values()]) el.addEventListener('input', update);
  currency.addEventListener('change', renderSplit);
  multiBox.addEventListener('change', renderPayers);
  renderPayers();
  renderSplit();
  showReceipt();

  const choice = await dialog(e ? 'Edit expense' : 'Add an expense', [
    h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Description', desc), scanBtn),
    h('div', { class: 'form-row' }, h('label', { class: 'field' }, 'Amount', amount), h('label', { class: 'field' }, 'Currency', currency),
      h('label', { class: 'field' }, 'Date', date), h('label', { class: 'field' }, 'Category', category)),
    convertNote,
    h('fieldset', {}, h('legend', {}, 'Who paid'), payersArea, h('label', { class: 'check small' }, multiBox, 'More than one person paid')),
    h('fieldset', {}, h('legend', {}, 'Split'), tabs, splitArea, preview,
      h('label', { class: 'check small muted', hidden: method === 'items' }, saveDefault, 'Make this the group’s default split')),
    h('div', { class: 'form-row' }, h('label', { class: 'field' }, 'Repeat', repeat), h('div', { class: 'field' }, 'Receipt', h('div', {}, receiptInfo, ' ', h('button', { type: 'button', class: 'link small', onclick: () => fileInput.click() }, 'Attach…'), fileInput))),
    notes,
  ], [['save', e ? 'Save' : 'Add', 'primary'], ...(e ? [['delete', 'Delete', 'danger']] : []), ['cancel', 'Cancel']], { wide: true, onSave: async () => {
    const body = {
      description: desc.value, amount_cents: toCents(amount.value), currency: currency.value, date: date.value,
      category: category.value, notes: notes.value, split: method, repeat: repeat.value || null,
      payers: readPayers(),
      ...(method === 'items' ? { items: readItems() } : { shares: readShares().filter((x) => method === 'equal' || x.value > 0) }),
    };
    const r = await api(e ? 'PUT' : 'POST', e ? `/api/expenses/${e.id}` : `/api/groups/${g.id}/expenses`, body);
    const id = e ? e.id : r.id;
    if (receiptFile) await upload('PUT', `/api/expenses/${id}/receipt`, receiptFile);
    else if (removeReceipt) await api('DELETE', `/api/expenses/${id}/receipt`);
    if (saveDefault.checked && method !== 'items') {
      const sh = readShares();
      await api('PUT', `/api/groups/${g.id}`, { default_split: method === 'equal' ? { method, people: sh.map((x) => x.id) } : { method, values: Object.fromEntries(sh.filter((x) => x.value > 0).map((x) => [x.id, x.value])) } });
    }
    return true;
  } });

  if (choice === 'delete') {
    return run(async () => { await api('DELETE', `/api/expenses/${e.id}`); toast('Deleted · it can be restored from the activity card'); route(); });
  }
  if (choice === 'save') { toast(e ? 'Saved' : 'Added'); route(); }
}

// Record a payment between two people (settling up), or edit one.
async function paymentDialog(d, suggestion = null, existing = null) {
  const g = d.group;
  const me = state.me.person_id;
  const ids = d.members.map((m) => m.id);
  const nameIn = (pid) => (pid === me ? 'You' : d.members.find((m) => m.id === pid)?.name ?? '?');
  const s = existing ? { from: existing.payers[0][0], to: existing.shares[0][0], amount: existing.amount_cents } : suggestion || { from: me, to: d.debts.find((x) => x.from === me)?.to ?? ids.find((id) => id !== me), amount: d.debts.find((x) => x.from === me)?.amount || 0 };
  const from = h('select', {}, ids.map((id) => h('option', { value: id, selected: id === s.from }, nameIn(id))));
  const to = h('select', {}, ids.map((id) => h('option', { value: id, selected: id === s.to }, nameIn(id))));
  const amount = h('input', { type: 'text', inputmode: 'decimal', value: s.amount ? (s.amount / 100).toFixed(2) : '', size: 9 });
  const date = h('input', { type: 'date', value: existing?.date || today() });
  const choice = await dialog(existing ? 'Edit payment' : 'Record a payment', [
    h('div', { class: 'form-row' }, h('label', { class: 'field' }, 'From', from), h('span', { class: 'arrow' }, '→'), h('label', { class: 'field' }, 'To', to)),
    h('div', { class: 'form-row' }, h('label', { class: 'field' }, `Amount (${g.currency})`, amount), h('label', { class: 'field' }, 'Date', date)),
    h('p', { class: 'muted small' }, 'Record money paid back outside the app (bank transfer, cash…).'),
  ], [['save', existing ? 'Save' : 'Record', 'primary'], ...(existing ? [['delete', 'Delete', 'danger']] : []), ['cancel', 'Cancel']], { onSave: async () => {
    const cents = toCents(amount.value);
    const body = { is_payment: true, description: 'Payment', amount_cents: cents, currency: g.currency, date: date.value, split: 'exact', payers: [{ id: Number(from.value), cents }], shares: [{ id: Number(to.value), value: cents }] };
    await api(existing ? 'PUT' : 'POST', existing ? `/api/expenses/${existing.id}` : `/api/groups/${g.id}/expenses`, body);
    return true;
  } });
  if (choice === 'delete') return run(async () => { await api('DELETE', `/api/expenses/${existing.id}`); toast('Deleted'); route(); });
  if (choice === 'save') { toast('Payment recorded'); route(); }
}

// ---------- search ----------

async function searchPage(params) {
  const q = h('input', { type: 'search', placeholder: 'Search descriptions, notes, people…', value: params.get('q') || '', size: 30 });
  const from = h('input', { type: 'date', value: params.get('from') || '' });
  const to = h('input', { type: 'date', value: params.get('to') || '' });
  const cat = h('select', {}, h('option', { value: '' }, 'Any category'), CATEGORIES.map((c) => h('option', { value: c, selected: c === params.get('category') }, c)));
  const go = () => {
    const p = new URLSearchParams();
    for (const [k, el] of [['q', q], ['from', from], ['to', to], ['category', cat]]) if (el.value) p.set(k, el.value);
    location.hash = `#/search?${p}`;
  };
  q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
  const any = ['q', 'from', 'to', 'category'].some((k) => params.get(k));
  const r = any ? await api('GET', `/api/search?${params}`) : null;
  const me = state.me.person_id;
  mount(
    h('h1', {}, 'Search'),
    h('div', { class: 'card' }, h('div', { class: 'form-row' }, h('label', { class: 'field grow' }, 'Text', q), h('label', { class: 'field' }, 'From', from), h('label', { class: 'field' }, 'To', to), h('label', { class: 'field' }, 'Category', cat), h('button', { class: 'primary', onclick: go }, 'Search'))),
    r && h('div', { class: 'card' },
      h('p', { class: 'muted small' }, `${r.total} found${r.total > r.results.length ? `, showing ${r.results.length}` : ''}`),
      r.results.length ? h('ul', { class: 'list expenses' }, r.results.map((x) => h('li', { class: 'clickable', onclick: () => { location.hash = `#/groups/${x.group_id}`; } },
        h('span', { class: 'date small muted' }, shortDate(x.date)),
        h('span', { class: 'grow' }, h('strong', {}, x.description), h('div', { class: 'muted small' }, x.group, x.category && !x.is_payment ? ` · ${x.category}` : '')),
        h('span', { class: 'num small' }, money(x.amount_cents, x.currency),
          x.mine ? h('div', { class: x.mine > 0 ? 'owed' : 'owe' }, x.mine > 0 ? `you lent ${money(x.mine, x.currency)}` : `you borrowed ${money(-x.mine, x.currency)}`) : null)))) : h('p', { class: 'muted' }, 'Nothing matches.')),
  );
}

// ---------- people and logins ----------

async function peoplePage() {
  await loadInit();
  const [logins, keys] = await Promise.all([
    state.me.owner ? run(() => api('GET', '/api/logins')) : null,
    run(() => api('GET', '/api/keys')),
  ]);
  const email = h('input', { type: 'email', placeholder: 'friend@example.com', size: 28 });
  const lname = h('input', { type: 'text', placeholder: 'Their name', size: 16 });
  const nameOnly = state.people.filter((p) => !p.email);
  const link = h('select', {}, h('option', { value: '' }, 'a new person'), nameOnly.map((p) => h('option', { value: p.id }, `${p.name} (already in groups by name)`)));
  link.addEventListener('change', () => { lname.disabled = !!link.value; });
  const accessNote = (r) => (r?.access?.synced ? ' · Access login updated' : r?.access && !r.access.synced && state.access ? ` · Access not updated: ${r.access.reason}` : '');

  mount(
    h('h1', {}, 'People'),
    logins && h('div', { class: 'card' },
      h('h2', {}, 'Who can log in'),
      h('p', { class: 'muted small' }, 'Only these emails can open the site. Anyone else can still be in a group as just a name.',
        logins.access ? ' Changes here also update the Cloudflare Access login.' : ' (Cloudflare Access isn’t connected: the app checks this list itself, but Access lets more people reach the login. See the README to connect it.)'),
      h('ul', { class: 'list' }, logins.logins.map((l) => h('li', {},
        h('span', { class: 'grow' }, h('strong', {}, l.email), l.name ? h('span', { class: 'muted' }, ` · ${l.name}`) : '', l.owner ? h('span', { class: 'pill' }, 'owner') : ''),
        !l.owner && h('button', { class: 'link small danger', onclick: () => confirm(`Stop ${l.email} logging in? Their expenses stay, under their name.`) && run(async () => { const r = await api('DELETE', `/api/logins/${encodeURIComponent(l.email)}`); toast(`Removed${accessNote(r)}`); route(); }) }, 'Remove')))),
      h('div', { class: 'form-row' },
        h('label', { class: 'field' }, 'Email', email),
        h('label', { class: 'field' }, 'Is', link),
        h('label', { class: 'field' }, 'Name', lname),
        h('button', { class: 'primary', onclick: () => run(async () => {
          const r = await api('POST', '/api/logins', { email: email.value, name: lname.value, person_id: link.value ? Number(link.value) : null });
          toast(`${email.value} can now log in${accessNote(r)}`);
          route();
        }) }, 'Add')),
      logins.access && h('button', { class: 'link small', onclick: () => run(async () => { const r = await api('POST', '/api/logins/sync'); toast(r.synced ? 'Access login is up to date' : `Couldn’t update Access: ${r.reason}`, !r.synced); }) }, 'Update the Access login now')),
    h('div', { class: 'card' },
      h('h2', {}, 'You'),
      h('div', { class: 'form-row' },
        h('label', { class: 'field' }, 'Home currency (for totals across groups)', h('select', { onchange: (ev) => run(async () => { await api('PUT', '/api/me', { home_currency: ev.target.value }); toast('Saved'); }) }, state.currencies.map((c) => h('option', { value: c, selected: c === state.me.home_currency }, c)))),
        h('a', { class: 'button', href: '/api/export.json', download: '' }, 'Download all my data (JSON)'))),
    keys && keysCard(keys.keys),
    h('div', { class: 'card' },
      h('h2', {}, 'Everyone'),
      h('p', { class: 'muted small' }, 'Rename anyone; the new name shows in every group.'),
      h('ul', { class: 'list' }, state.people.map((p) => h('li', {},
        h('span', { class: 'grow' }, p.name, p.email ? h('span', { class: 'muted small' }, ` · ${p.email}`) : h('span', { class: 'muted small' }, ' · name only')),
        h('button', { class: 'link small', onclick: () => {
          const n = prompt('Name', p.name);
          if (n && n.trim() && n !== p.name) run(async () => { await api('PUT', `/api/people/${p.id}`, { name: n }); toast('Renamed'); route(); });
        } }, 'Rename'))))),
  );
}

// ---------- API keys ----------

// Keys let an assistant (Claude, or any MCP client) read and update your
// groups as you, through the MCP endpoint at /mcp.
function keysCard(keys) {
  const label = h('input', { type: 'text', placeholder: 'e.g. Claude on my laptop', size: 24 });
  return h('div', { class: 'card' },
    h('h2', {}, 'API keys for assistants'),
    h('p', { class: 'muted small' }, 'Connect Claude or another MCP app to add expenses and check balances for you. A key acts as you: it sees your groups and can change them, nothing else. It stops working if you revoke it or your email is removed.'),
    keys.length ? h('ul', { class: 'list' }, keys.map((k) => h('li', {},
      h('span', { class: 'grow' }, h('strong', {}, k.label), h('span', { class: 'muted small' }, ` · ${k.prefix}… · made ${shortDate(k.created_at.slice(0, 10))}${k.last_used_at ? ` · last used ${shortDate(k.last_used_at.slice(0, 10))}` : ' · not used yet'}`)),
      h('button', { class: 'link small danger', onclick: () => confirm(`Revoke “${k.label}”? Anything using it stops working.`) && run(async () => { await api('DELETE', `/api/keys/${k.id}`); toast('Revoked'); route(); }) }, 'Revoke'))))
      : h('p', { class: 'muted' }, 'No keys yet.'),
    h('div', { class: 'form-row' }, h('label', { class: 'field' }, 'Name it', label),
      h('button', { class: 'primary', onclick: () => run(async () => { const r = await api('POST', '/api/keys', { label: label.value }); await showKey(r); route(); }) }, 'Create key')));
}

async function showKey({ key, label }) {
  const url = `${location.origin}/mcp`;
  const block = (title, text) => h('div', { class: 'snippet' },
    h('div', { class: 'snippet-head' }, h('span', { class: 'small muted' }, title),
      h('button', { type: 'button', class: 'link small', onclick: () => navigator.clipboard.writeText(text).then(() => toast('Copied')) }, 'Copy')),
    h('pre', {}, text));
  await dialog(`Key “${label}”`, [
    h('p', { class: 'small' }, h('strong', {}, 'Copy it now: it won’t be shown again.')),
    block('Key', key),
    block('Claude Code', `claude mcp add --transport http splits ${url} --header "Authorization: Bearer ${key}"`),
    block('Claude Desktop and other MCP apps (JSON config)', JSON.stringify({ mcpServers: { splits: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2)),
    block('Apps that only take a URL (keep it private: the key is in it)', `${url}/${key}`),
  ], [['close', 'Done', 'primary']], { wide: true });
}

// ---------- routing ----------

async function route() {
  const hash = location.hash || '#/';
  for (const a of document.querySelectorAll('.top nav a')) a.classList.toggle('active', a.getAttribute('href') === (hash.startsWith('#/groups') ? '#/' : hash.split('?')[0]));
  try {
    if (!state.me) await loadInit();
    const m = hash.match(/^#\/groups\/(\d+)/);
    if (m) await groupPage(m[1]);
    else if (hash.startsWith('#/people')) await peoplePage();
    else if (hash.startsWith('#/search')) await searchPage(new URLSearchParams(hash.split('?')[1] || ''));
    else await home();
  } catch (e) {
    mount(h('div', { class: 'card' }, h('p', {}, e.message)));
  }
}
window.addEventListener('hashchange', route);
route();
