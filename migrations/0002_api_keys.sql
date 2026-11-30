-- Personal API keys for the MCP endpoint (/mcp). A key acts as the login it
-- belongs to; only a SHA-256 hash is stored, and the key stops working when
-- revoked or when its email can no longer log in.
CREATE TABLE api_keys (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  label TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,                  -- first characters, to recognise it
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT,
  revoked_at TEXT
);

-- A reference the client gives an expense (e.g. a receipt id), so sending
-- the same one twice doesn't add it twice.
ALTER TABLE expenses ADD COLUMN external_ref TEXT;
CREATE UNIQUE INDEX expenses_ref ON expenses(group_id, external_ref) WHERE external_ref IS NOT NULL;
