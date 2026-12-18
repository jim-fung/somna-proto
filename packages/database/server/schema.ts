import type { Generated, ColumnType } from "kysely"

/** Dates are ISO text and booleans are 0 or 1; Better Auth converts both. */
type DateText = string
type Bit = ColumnType<number, number | undefined, number>

export interface UserTable {
  id: string
  name: string
  email: string
  emailVerified: Bit
  image: string | null
  createdAt: DateText
  updatedAt: DateText
}

export interface SessionTable {
  id: string
  expiresAt: DateText
  token: string
  createdAt: DateText
  updatedAt: DateText
  ipAddress: string | null
  userAgent: string | null
  userId: string
}

export interface AccountTable {
  id: string
  accountId: string
  providerId: string
  userId: string
  accessToken: string | null
  refreshToken: string | null
  idToken: string | null
  accessTokenExpiresAt: DateText | null
  refreshTokenExpiresAt: DateText | null
  scope: string | null
  password: string | null
  createdAt: DateText
  updatedAt: DateText
}

export interface VerificationTable {
  id: string
  identifier: string
  value: string
  expiresAt: DateText
  createdAt: DateText
  updatedAt: DateText
}

export interface MigrationTable {
  name: Generated<string>
  applied_at: number
}

/** Address and code as keyed digests; see packages/auth/src/codes.ts. */
export interface CodeTable {
  email_key: string
  purpose: string
  code_hash: string
  attempts: number
  expires_at: number
  created_at: number
}

export interface DatabaseSchema {
  somna_voice_limit: { owner: string; recording: string; expires_at: number }
  somna_wipe_ack: { owner: string; recording: string; device: string; confirmed_at: number }
  somna_voice_job: {
    owner: string
    recording: string
    attempt: string
    sequence: number
    session_id: string
    run: string
    purpose: "transcribe" | "tone"
    recipient: string
    phase: "reserved" | "dispatched" | "not_sent" | "uncertain" | "completed"
    received_at: number
    dispatched_at: number | null
    expires_at: number
    lease_until: number
    released_at: number | null
    generation: string | null
    consent: string | null
    withdrawn_at: number | null
  }
  somna_reminder: {
    device: string
    owner: string
    session_id: string
    channel: string
    endpoint_hash: string
    sealed: string
    until_at: number
    next_at: number | null
    retry_at: number
    failed: number
  }
  somna_installation: {
    reminder_rev: Generated<number>
    id: string
    owner: string
    session_id: string | null
    credential: string
    label: string
    seen_at: number
    decision: "active" | "lock" | "erase"
    revision: number
    acknowledged: number
  }
  somna_closure: {
    owner: string
    receipt: string
    receipt_hash: string
    complete: number
  }
  user: UserTable
  session: SessionTable
  account: AccountTable
  verification: VerificationTable
  somna_migration: MigrationTable
  somna_code: CodeTable
}
