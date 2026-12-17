-- Status-only records deliberately outlive a session and account. Closing
-- removes labels and session references while unreachable devices catch up.
CREATE TABLE somna_installation (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  session_id TEXT UNIQUE,
  credential TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('active', 'lock', 'erase')),
  revision INTEGER NOT NULL,
  acknowledged INTEGER NOT NULL
);
CREATE INDEX somna_installation_owner ON somna_installation(owner);
CREATE TABLE somna_closure (
  owner TEXT PRIMARY KEY NOT NULL,
  receipt TEXT NOT NULL UNIQUE,
  receipt_hash TEXT NOT NULL UNIQUE,
  complete INTEGER NOT NULL DEFAULT 0
);
