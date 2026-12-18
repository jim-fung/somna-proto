-- One replaceable, session-bound delivery window per installation.
-- The revision survives opt-out so a late registration cannot re-enable it.
ALTER TABLE somna_installation ADD COLUMN reminder_rev INTEGER NOT NULL DEFAULT 0;
CREATE TABLE somna_reminder (
  device TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  endpoint_hash TEXT NOT NULL UNIQUE,
  sealed TEXT NOT NULL,
  until_at INTEGER NOT NULL,
  next_at INTEGER,
  retry_at INTEGER NOT NULL,
  failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX somna_reminder_due ON somna_reminder(next_at);
CREATE INDEX somna_reminder_owner ON somna_reminder(owner);
