-- Only processing evidence. The server worker never persists audio or results here.
create table somna_voice_job (
  owner text not null,
  recording text not null,
  attempt text not null,
  sequence integer not null,
  session_id text not null,
  run text not null,
  purpose text not null,
  recipient text not null,
  phase text not null,
  received_at integer not null,
  dispatched_at integer,
  expires_at integer not null,
  lease_until integer not null,
  released_at integer,
  primary key (owner, attempt, sequence)
);
create index somna_voice_lookup on somna_voice_job(owner, recording);
create index somna_voice_expiry on somna_voice_job(expires_at);
