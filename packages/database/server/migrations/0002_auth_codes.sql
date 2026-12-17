-- Verification and reset codes for Somna accounts. Only keyed digests are kept:
-- never an address or a code in clear. A resend replaces the row for its purpose.
create table if not exists somna_code (
  email_key text not null,
  purpose text not null,
  code_hash text not null,
  attempts integer not null,
  expires_at integer not null,
  created_at integer not null,
  primary key (email_key, purpose)
);
