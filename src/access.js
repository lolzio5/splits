// Keeps the Cloudflare Access policy in front of the site in step with the
// app's list of logins, so people not on it are stopped at the login page.
// Needs CF_ACCOUNT_ID and ACCESS_POLICY_ID (vars) and the secret CF_API_TOKEN
// (permission: Access: Apps and Policies, Edit). ACCESS_APP_ID is only for an
// older policy that belongs to one application; policies made in today's
// dashboard are reusable and don't need it. Without these the app still
// refuses anyone not on its list; Access just lets more people reach that
// refusal.

export const accessConfigured = (env) => !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.ACCESS_POLICY_ID);

export async function syncAccess(env, emails) {
  if (!accessConfigured(env)) return { synced: false, reason: 'not set up' };
  const base = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access`;
  const url = env.ACCESS_APP_ID ? `${base}/apps/${env.ACCESS_APP_ID}/policies/${env.ACCESS_POLICY_ID}` : `${base}/policies/${env.ACCESS_POLICY_ID}`;
  const headers = { authorization: `Bearer ${env.CF_API_TOKEN}`, 'content-type': 'application/json' };
  try {
    const current = await (await fetch(url, { headers })).json();
    if (!current.success) return { synced: false, reason: current.errors?.[0]?.message || 'could not read the Access policy' };
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        name: current.result.name,
        decision: 'allow',
        include: [...new Set(emails)].sort().map((email) => ({ email: { email } })),
        exclude: current.result.exclude || [],
        require: current.result.require || [],
        session_duration: current.result.session_duration,
      }),
    });
    const out = await res.json();
    return out.success ? { synced: true } : { synced: false, reason: out.errors?.[0]?.message || `Access update failed (${res.status})` };
  } catch (err) {
    return { synced: false, reason: err.message };
  }
}
