-- Minimal anti-replay fence. Per-attempt evidence can be erased at expiry.
create table somna_voice_limit (
  owner text not null,
  recording text not null,
  expires_at integer not null,
  primary key (owner, recording)
);
insert into somna_voice_limit (owner, recording, expires_at)
  select owner, recording, min(expires_at) from somna_voice_job group by owner, recording;
