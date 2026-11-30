-- Each login's home currency: totals across groups are shown in it.
ALTER TABLE logins ADD COLUMN home_currency TEXT NOT NULL DEFAULT 'GBP';

-- A group's default split for new expenses: {"method": "percent", "values": {"<person id>": 60, ...}}.
ALTER TABLE groups ADD COLUMN default_split TEXT;

-- Itemised bills: [{"name": "Pizza", "cents": 1200, "people": [1, 2]}, ...]
-- plus extras (tax, tip, service) spread in proportion: {"items": [...], "extra_cents": 300}.
ALTER TABLE expenses ADD COLUMN items TEXT;
-- A receipt (photo or PDF) in R2, under this key.
ALTER TABLE expenses ADD COLUMN receipt_key TEXT;
ALTER TABLE expenses ADD COLUMN receipt_type TEXT;
-- Recurring expenses: how often, and the date of the next copy. Copies point
-- back at the expense they repeat.
ALTER TABLE expenses ADD COLUMN repeat TEXT;            -- weekly, monthly, yearly
ALTER TABLE expenses ADD COLUMN repeat_next TEXT;
ALTER TABLE expenses ADD COLUMN repeat_of INTEGER;
CREATE INDEX expenses_repeat ON expenses(repeat_next) WHERE repeat IS NOT NULL AND deleted_at IS NULL;
