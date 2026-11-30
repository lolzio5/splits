-- Amounts are integer cents. Dates are YYYY-MM-DD.

-- Who can log in. Owners (the OWNERS setting) manage this list; it is also
-- copied to the Cloudflare Access policy when that is set up (src/access.js).
CREATE TABLE logins (
  email TEXT PRIMARY KEY,          -- lower case
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
  added_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Everyone who can be in a group: people who log in (logins.person_id) and
-- people who are just a name.
CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'GBP',
  simplify INTEGER NOT NULL DEFAULT 1,   -- show the fewest payments to settle up
  archived INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, person_id)
);

-- An expense, or a payment between two people (is_payment: paid by the one
-- paying back, "shared" by the one receiving it).
CREATE TABLE expenses (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT,
  amount_cents INTEGER NOT NULL,         -- in the group's currency
  original_cents INTEGER,                -- as entered, when in another currency
  currency TEXT,                         -- that other currency, or NULL
  split TEXT NOT NULL DEFAULT 'equal',   -- equal, exact, percent, shares
  is_payment INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT,
  updated_at TEXT,
  deleted_at TEXT,                       -- deleted expenses can be restored
  deleted_by TEXT
);
CREATE INDEX expenses_group ON expenses(group_id, date);

CREATE TABLE expense_payers (
  expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id),
  amount_cents INTEGER NOT NULL,
  PRIMARY KEY (expense_id, person_id)
);

-- Each person's share. value is what was typed for the split (the exact
-- amount, the percentage or the number of shares), kept to edit it again.
CREATE TABLE expense_shares (
  expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people(id),
  amount_cents INTEGER NOT NULL,
  value REAL,
  PRIMARY KEY (expense_id, person_id)
);

-- What happened, for the activity feed.
CREATE TABLE activity (
  id INTEGER PRIMARY KEY,
  group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
  expense_id INTEGER,
  who TEXT NOT NULL,
  action TEXT NOT NULL,                  -- added, edited, deleted, restored, ...
  summary TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX activity_group ON activity(group_id, at);

-- ECB daily rates to the group's currency, cached (see src/fx.js).
CREATE TABLE fx_rates (
  date TEXT NOT NULL,
  base TEXT NOT NULL,
  quote TEXT NOT NULL,
  rate REAL NOT NULL,
  PRIMARY KEY (date, base, quote)
);
