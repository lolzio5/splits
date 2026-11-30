// Reading a receipt photo into a draft expense with Workers AI (a vision
// model on the free daily allowance). Nothing is saved: the app fills in the
// expense form with the result for the person to check.

import { CURRENCIES } from './fx.js';

const MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const PROMPT = 'Read this receipt. Answer with JSON only, no other text: {"merchant": string, "date": the date exactly as printed (or null), '
  + '"currency": ISO code or null, "total": number, "items": [{"name": string, "amount": number}]}. Amounts are numbers in units (12.50). '
  + 'Leave out tax, tip and service lines from items; they are included in total.';

// Service, tax and tip lines aren't items: left out, they become the gap
// between the items and the total, which is shared in proportion.
const EXTRA = /\b(service|servizio|coperto|tip|gratuity|pourboire|tax|vat|iva|tva|mwst|surcharge|cover charge)\b/i;

const number = (v) => (typeof v === 'number' ? v : Number(String(v ?? '').replace(/[^0-9.,-]/g, '').replace(',', '.')));

// Dates as printed: ISO, or day/month/year as on European receipts.
function isoDate(printed) {
  let d = String(printed ?? '').trim();
  const dmy = d.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (dmy) d = `${dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  // A real date only: "2026-02-30" would otherwise roll over into March.
  const t = Date.parse(`${d}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(t) && new Date(t).toISOString().startsWith(d) ? d : null;
}

// The model's answer, tidied into { description, date, currency, total, items }.
export function draftFrom(r) {
  const currency = String(r.currency || '').toUpperCase();
  return {
    description: String(r.merchant || '').slice(0, 120) || null,
    date: isoDate(r.date),
    currency: CURRENCIES.includes(currency) ? currency : null,
    total: number(r.total) > 0 ? number(r.total) : null,
    items: (Array.isArray(r.items) ? r.items : [])
      .map((it) => ({ name: String(it.name || '').slice(0, 80), amount: number(it.amount) }))
      .filter((it) => it.name && it.amount > 0 && !EXTRA.test(it.name)),
  };
}

// The model answers with the object itself, or with text containing it.
function answerOf(out) {
  if (out?.response && typeof out.response === 'object') return out.response;
  const m = String(out?.response ?? '').match(/\{[\s\S]*\}/);
  try {
    return m ? JSON.parse(m[0]) : null;
  } catch {
    return null;
  }
}

// Throws an Error with a message for the person on failure; returns null if
// the photo couldn't be read.
export async function scanReceipt(ai, image) {
  const ask = () => ai.run(MODEL, { image: [...new Uint8Array(image)], prompt: PROMPT, max_tokens: 1024 });
  let out;
  try {
    out = await ask();
  } catch (err) {
    if (!/agree/i.test(err.message)) throw err;
    // The model's licence is accepted once by sending "agree" (Cloudflare
    // confirms with an error, so that one is ignored).
    await ai.run(MODEL, { prompt: 'agree' }).catch(() => {});
    out = await ask();
  }
  const answer = answerOf(out);
  return answer ? draftFrom(answer) : null;
}
