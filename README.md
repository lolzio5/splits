# Splits

Self-hosted shared expenses (a Splitwise alternative) on Cloudflare's free
tier, behind a login only the emails you choose can pass.

- Groups with a currency; members can log in or just be names.
- Expenses with one or more payers, split equally, by exact amounts,
  percentages, shares or item by item. Other currencies convert at the ECB
  rate, and changing a group's currency converts every expense.
- Recurring expenses, receipts (photos or PDFs) and receipt scanning.
- Balances, simplified debts, one-click payments, charts, search across
  groups, totals in your home currency, CSV and JSON export.
- An MCP server so assistants like Claude can add expenses for you.

Runs on Workers, D1, R2, Workers AI and Zero Trust Access, all within their
free tiers for a group of friends.

## Compared with Splitwise

| Feature | Splitwise | Splitwise Pro | Splits |
| --- | --- | --- | --- |
| Groups, balances, simplified debts | ✓ | ✓ | ✓ |
| Equal, exact, percentage and share splits | ✓ | ✓ | ✓ |
| Recurring expenses | ✓ | ✓ | ✓ |
| CSV export | ✓ | ✓ | ✓ |
| Unlimited expenses, no ads | Limited, ads | ✓ | ✓ |
| Currency conversion | | ✓ | ✓ |
| Receipt photos and scanning | | ✓ | ✓ |
| Itemised bills | | ✓ | ✓ |
| Charts | | ✓ | ✓ |
| Search | | ✓ | ✓ |
| Default splits | | ✓ | ✓ |
| JSON backup | | ✓ | ✓ |
| Bank transaction import (US) | | ✓ | |
| Mobile apps, notifications | ✓ | ✓ | Web only |
| Self-hosted, your data, open source | | | ✓ |
| MCP server for AI assistants | | | ✓ |
| Price | Free | Paid | Free |

Splitwise columns as of late 2026; check their site for current details.

## Set up

Needs a Cloudflare account, a domain on it and Node.js 20+.

```sh
git clone https://github.com/<you>/splits.git && cd splits
npm install
cp wrangler.example.jsonc wrangler.jsonc   # your settings, not committed
npx wrangler login
npx wrangler d1 create splits              # put the database_id in wrangler.jsonc
npm run db:migrate
npx wrangler r2 bucket create splits-receipts
```

**Login.** In Zero Trust (Free plan), Access → Applications → Add →
Self-hosted: your subdomain (e.g. `splits.example.com`), login method
One-time PIN, policy Allow → Emails → yours. Copy the application's AUD tag.

In `wrangler.jsonc` set the route to your subdomain, `OWNERS` to your email,
`ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD`. Then:

```sh
npm run deploy
```

**Adding people.** Owners add emails on the People page. Each must also be
allowed by the Access policy: add it there, or let the app do it by setting
`CF_ACCOUNT_ID` and `ACCESS_POLICY_ID` (the policy's id, from the dashboard
URL) and a token with *Account · Access: Apps and Policies · Edit*:

```sh
npx wrangler secret put CF_API_TOKEN && npm run deploy
```

## MCP

Create a key on the People page (it acts as you), then add the app to your
assistant, e.g. Claude Code:

```sh
claude mcp add --transport http splits https://splits.example.com/mcp \
  --header "Authorization: Bearer spl_..."
```

Assistants can't pass the Access login, so add a second Access application
for your subdomain with paths `mcp` and `mcp/*` and a **Bypass → Everyone**
policy; the app checks the key itself. Clients without custom headers can use
`https://splits.example.com/mcp/spl_...` (keep it private).

Tools: `list_groups`, `get_group`, `find_expenses`, `add_expenses` (up to 100
at once, with an optional `ref` to skip duplicates), `record_payment`,
`update_expense`, `delete_expenses`, `restore_expense`.

## Develop

```sh
cp .dev.vars.example .dev.vars   # DEV_EMAIL: your OWNERS email
npm run db:migrate:local
npm run dev                      # http://localhost:8787
npm test
```

## Licence

[MIT](LICENSE).
