# Splits

A small, self-hosted alternative to Splitwise for friends and family: groups,
shared expenses, who owes whom, and settling up. It runs on your own Cloudflare
account, entirely on the free tier, behind a login that only the emails you
choose can get through.

- Groups with a currency (a trip, a flat, two friends). Members can be people
  who log in or just names: friends don't need an account to be in an expense.
- Expenses paid by one or several people, split equally, by exact amounts, by
  percentages or by shares, always adding up to the cent.
- Expenses in another currency are converted to the group's at the European
  Central Bank rate for their date.
- Balances, who owes whom, and "simplify debts" (the fewest payments that
  settle everyone up). Record a payment in one click.
- Edit or delete anything (deleted expenses can be restored); every change is
  in the group's activity.
- An owner page to add or remove the emails that can log in.

No framework, no build tools beyond Node, no tracking, and nothing to pay for.

## How it works

| Part | Cloudflare product | Free tier |
| --- | --- | --- |
| The app (HTML, CSS, JS) | Workers static assets | Free, unlimited static requests |
| The API (`src/worker.js`) | Workers | 100,000 requests a day |
| The database | D1 (SQLite) | 5 GB, 5 million rows read a day |
| The login | Zero Trust Access | Up to 50 users |

(Limits as published by Cloudflare at the time of writing.) For a group of
friends this uses a tiny fraction of each. The only cost is a domain, if you
don't already have one on Cloudflare.

Who can get in is checked twice: Cloudflare Access stops strangers at a login
page (a one-time code sent by email), and the Worker verifies Access's signed
token on every request and checks the email is on the app's own list. If
Access were ever misconfigured, the app still refuses everyone not on the list.

```
public/        the app: index.html, app.js, styles.css, and split.js (the maths)
src/           the Worker: worker.js (API), auth.js (login check),
               access.js (keeps the Access policy in step), fx.js (currencies)
migrations/    the database schema
test/          unit tests for the splitting maths
scripts/       build.mjs: copies public/ to dist/ with content-hashed file names
```

## Run your own

You need a Cloudflare account (free), a domain on it (the app will live on a
subdomain such as `splits.example.com`), and Node.js 20 or later.

### 1. Get the code

```sh
git clone https://github.com/<you>/splits.git
cd splits
npm install
cp wrangler.example.jsonc wrangler.jsonc
```

`wrangler.jsonc` holds your settings and is not committed.

### 2. Sign in to Cloudflare from the command line

```sh
npx wrangler login
```

(Or create an API token with the "Edit Cloudflare Workers" template plus
*Account · D1 · Edit*, and `export CLOUDFLARE_API_TOKEN=...`.)

### 3. Create the database

```sh
npx wrangler d1 create splits
```

Copy the `database_id` it prints into `wrangler.jsonc`, then create the tables:

```sh
npm run db:migrate
```

### 4. Set up the login (Cloudflare Access)

Do this before the first deploy, so the site is never open.

1. In the Cloudflare dashboard, open **Zero Trust**. The first time, choose a
   team name (this gives you `<team>.cloudflareaccess.com`) and the **Free**
   plan. A payment card may be asked for; the Free plan isn't charged.
2. **Access → Applications → Add an application → Self-hosted.**
   - Application domain: the subdomain you'll use, e.g. `splits.example.com`.
   - Session duration: whatever suits you, e.g. 1 month.
   - Login method: **One-time PIN** (a code by email; nothing else to set up).
     You can add Google or GitHub later under Settings → Authentication.
3. Add a policy: Action **Allow**, Include → **Emails** → your email.
4. Save, then open the application's overview and copy its
   **Application Audience (AUD) Tag**.

In `wrangler.jsonc`, set:

- `routes[0].pattern`: your subdomain;
- `OWNERS`: your email (comma-separate several). Owners can always log in and
  manage who else can;
- `ACCESS_TEAM_DOMAIN`: `<team>.cloudflareaccess.com`;
- `ACCESS_AUD`: the AUD tag.

### 5. Deploy

```sh
npm run deploy
```

This builds the app, uploads it and creates the DNS record for your
subdomain. Open it, log in with your email and the code you're sent, and
you're in.

### 6. Let other people in

On the **People** page, add the emails of people who should be able to log
in. You can also give a login to someone who's already in groups by name;
they keep their expenses.

Each email must also be allowed by the Access policy. Either add it there by
hand (Zero Trust → Access → Applications → your app → its policy → Emails),
or let the app do it (next step).

### 7. Optional: let the app update the Access policy

With this set up, adding or removing an email on the People page also updates
the Access policy, so there's only one place to manage.

1. Create an API token (My Profile → API Tokens → Create Token → Custom):
   permission **Account · Access: Apps and Policies · Edit**, for your account.
2. Find your account ID (`npx wrangler whoami`) and the policy's ID. In the
   dashboard the policy ID is in the address bar when you edit the policy, or
   list your policies with the token:

   ```sh
   curl -s -H "Authorization: Bearer $TOKEN" \
     https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/access/policies
   ```

   (An older policy that belongs to a single application is listed under
   `/access/apps/$APP_ID/policies` instead; then also set `ACCESS_APP_ID`.)
3. Put them in `wrangler.jsonc` (`CF_ACCOUNT_ID`, `ACCESS_POLICY_ID`), store
   the token as a secret and deploy again:

   ```sh
   npx wrangler secret put CF_API_TOKEN
   npm run deploy
   ```

The People page then says changes update the Access login, and has a button
to push the whole list again.

## Develop

```sh
cp .dev.vars.example .dev.vars   # put your OWNERS email in DEV_EMAIL
npm run db:migrate:local
npm run dev                      # http://localhost:8787
npm test
```

Locally you're signed in as `DEV_EMAIL` without Access. That shortcut only
works on localhost, and `.dev.vars` is never deployed.

After changing the schema, add a new file in `migrations/` and run
`npm run db:migrate` before deploying.

## Notes

- Amounts are stored as whole cents. Splits that don't divide evenly give the
  leftover cents to the largest remainders, so totals always match.
- A payment is stored as an expense paid by the person paying back and
  "shared" by the person receiving it, so balances need no special cases.
- Exchange rates come from [Frankfurter](https://frankfurter.dev) (ECB data,
  free, no key); only currency codes and dates are sent, and rates are cached.
- The page and API send strict security headers (no third-party scripts, no
  framing) and ask search engines not to index the site.

## Licence

[MIT](LICENSE).
