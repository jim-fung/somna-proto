-- An absent installation never acknowledges by proxy.
CREATE TABLE somna_wipe_ack (
  owner TEXT NOT NULL,
  recording TEXT NOT NULL,
  device TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  PRIMARY KEY(owner, recording, device)
);
