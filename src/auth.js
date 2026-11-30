// Identifies the caller from the Cloudflare Access token, then checks they are
// on the app's list of logins. Access blocks others at the edge too (when its
// policy is kept in sync, see access.js); checking here keeps the API closed
// even if Access were misconfigured or bypassed.

let jwksCache = { domain: null, keys: [], fetchedAt: 0 };

function b64urlDecode(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function signingKeys(domain, force) {
  const fresh = Date.now() - jwksCache.fetchedAt < 60 * 60 * 1000;
  if (!force && jwksCache.domain === domain && fresh) return jwksCache.keys;
  // Kept in Cloudflare's edge cache for an hour too, so a freshly started
  // Worker doesn't fetch them again before answering.
  const url = `https://${domain}/cdn-cgi/access/certs`;
  const edge = typeof caches !== 'undefined' ? caches.default : null;
  let res = !force && edge ? await edge.match(url) : null;
  if (!res) {
    res = await fetch(url);
    if (!res.ok) throw new Error(`could not fetch Access keys (${res.status})`);
    if (edge) {
      await edge.put(url, new Response(await res.clone().text(), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' } }));
    }
  }
  const { keys } = await res.json();
  jwksCache = { domain, keys, fetchedAt: Date.now() };
  return keys;
}

export async function verifyAccessToken(token, domain, aud) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [h, p, s] = parts;
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  if (header.alg !== 'RS256') throw new Error('unexpected algorithm');

  let jwk = (await signingKeys(domain)).find((k) => k.kid === header.kid);
  // Access rotates keys; refetch once before giving up on an unknown kid.
  if (!jwk) jwk = (await signingKeys(domain, true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown signing key');

  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`),
  );
  if (!valid) throw new Error('bad signature');

  const now = Math.floor(Date.now() / 1000);
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) throw new Error('wrong audience');
  if (payload.iss !== `https://${domain}`) throw new Error('wrong issuer');
  if (typeof payload.exp !== 'number' || payload.exp < now) throw new Error('token expired');
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) throw new Error('token not yet valid');
  if (!payload.email) throw new Error('token has no email');
  return payload;
}

// Owners: the OWNERS setting, comma-separated emails. They can always log in
// and are the only ones who can change who else can.
export function owners(env) {
  return String(env.OWNERS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

const nameFrom = (email) => email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// The person making the request, or null if they may not come in. Allowed:
// owners and the emails in the logins table. Each login gets a person (to
// be put in groups) the first time it is seen.
export async function identify(request, env) {
  const url = new URL(request.url);
  let email = null;
  // Local development only: `wrangler dev` reads DEV_EMAIL from .dev.vars. The
  // hostname check keeps this from ever applying on the real domain.
  if (env.DEV_EMAIL && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    email = env.DEV_EMAIL;
  } else {
    // Fail closed if Access has not been configured yet.
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
    const token = request.headers.get('cf-access-jwt-assertion');
    if (!token) return null;
    try {
      email = (await verifyAccessToken(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD)).email;
    } catch {
      return null;
    }
  }
  return loginFor(env, email);
}

// The login for an email (and its person, made the first time), or null if
// it may not come in: owners and the emails on the list. Browser logins
// (identify) and API keys (keys.js) both go through here.
export async function loginFor(env, rawEmail) {
  const email = String(rawEmail).trim().toLowerCase();
  const owner = owners(env).includes(email);
  const db = env.DB;
  let login = await db.prepare('SELECT l.email, l.person_id, p.name, l.home_currency FROM logins l LEFT JOIN people p ON p.id = l.person_id WHERE l.email = ?').bind(email).first();
  if (!login && !owner) return null;
  if (!login) {
    await db.prepare('INSERT OR IGNORE INTO logins (email, added_by) VALUES (?, ?)').bind(email, 'owner').run();
    login = { email, person_id: null, name: null };
  }
  if (login.person_id == null) {
    const p = await db.prepare('INSERT INTO people (name) VALUES (?) RETURNING id, name').bind(nameFrom(email)).first();
    await db.prepare('UPDATE logins SET person_id = ? WHERE email = ?').bind(p.id, email).run();
    login = { email, person_id: p.id, name: p.name };
  }
  return { email, person_id: login.person_id, name: login.name, owner, home_currency: login.home_currency || 'GBP' };
}
