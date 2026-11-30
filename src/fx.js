// Converting an expense in another currency to the group's, at the European
// Central Bank's rate for its date (from Frankfurter, free and keyless: only
// two currency codes and dates are sent). Rates are cached in D1.

export const CURRENCIES = ['GBP', 'EUR', 'USD', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'CAD', 'AUD', 'JPY'];

const shift = (d, days) => new Date(Date.parse(d) + days * 864e5).toISOString().slice(0, 10);

// The rate on a date: that day's, or the last before it (none are published
// at weekends or on holidays). rates: [[date, rate], ...] sorted by date.
export function rateFor(date, rates) {
  let found = null;
  for (const [d, r] of rates) {
    if (d > date) break;
    found = r;
  }
  return found;
}

// The rate from `base` to `quote` on `date`, fetching it if not cached.
// Throws if there is none, so nothing is saved unconverted.
export async function rate(db, base, quote, date) {
  if (base === quote) return 1;
  const from = shift(date, -7); // a week back covers weekends and holidays
  const cached = async () => (await db.prepare(
    'SELECT date, rate FROM fx_rates WHERE base = ? AND quote = ? AND date BETWEEN ? AND ? ORDER BY date',
  ).bind(base, quote, from, date).all()).results.map((r) => [r.date, r.rate]);
  let rates = await cached();
  if (rateFor(date, rates) == null) {
    const res = await fetch(`https://api.frankfurter.dev/v1/${from}..${date}?from=${base}&to=${quote}`);
    if (!res.ok) throw new Error(`exchange rates unavailable (${res.status})`);
    const data = await res.json();
    const fresh = Object.entries(data.rates || {}).map(([d, r]) => [d, r[quote]]).filter(([, r]) => typeof r === 'number');
    if (fresh.length) {
      await db.batch(fresh.map(([d, r]) => db.prepare('INSERT OR REPLACE INTO fx_rates (date, base, quote, rate) VALUES (?, ?, ?, ?)').bind(d, base, quote, r)));
    }
    rates = await cached();
  }
  const r = rateFor(date, rates);
  if (r == null) throw new Error(`no ${base} to ${quote} rate for ${date}`);
  return r;
}
