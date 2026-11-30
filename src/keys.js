// Personal API keys, for the MCP endpoint. A key is shown once when made;
// only its SHA-256 hash is kept. It acts as the login it belongs to, and
// stops working when revoked or when that email can no longer log in.

import { loginFor } from './auth.js';

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function newKey() {
  return `spl_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function hashKey(key) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The login a key acts as, or null.
export async function identifyKey(env, key) {
  if (typeof key !== 'string' || !/^spl_[A-Za-z0-9_-]{20,}$/.test(key)) return null;
  const row = await env.DB.prepare('SELECT id, email, last_used_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').bind(await hashKey(key)).first();
  if (!row) return null;
  const me = await loginFor(env, row.email);
  if (!me) return null;
  // Last used, to the minute (so most calls don't write).
  const now = new Date().toISOString().slice(0, 16);
  if (!row.last_used_at || row.last_used_at.slice(0, 16) !== now.replace('T', ' ')) {
    await env.DB.prepare("UPDATE api_keys SET last_used_at = strftime('%Y-%m-%d %H:%M', 'now') WHERE id = ?").bind(row.id).run();
  }
  return { ...me, key_id: row.id };
}
