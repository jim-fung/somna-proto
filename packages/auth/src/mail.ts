import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CodePurpose } from "./codes.ts"

/** What a person needs to prove they can read their own mail. Nothing else ever leaves the server. */
export interface CodeMail {
  readonly to: string
  readonly purpose: CodePurpose
  readonly code: string
  readonly expiresAt: number
}

export type DeliverCode = (mail: CodeMail) => Promise<void>

const outboxDelivery = (dataDirectory: string): DeliverCode => async (mail) => {
  const directory = join(dataDirectory, "mail")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, `${randomUUID()}.json`), JSON.stringify(mail), { mode: 0o600 })
}

const webhookDelivery = (url: string, token: string): DeliverCode => async (mail) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(mail),
    redirect: "error",
    signal: AbortSignal.timeout(5000)
  })
  if (!response.ok) throw new Error("mail was refused")
}

/**
 * Where codes go. By default into a local outbox that only the server account
 * can read; the development mail command picks them up. A private HTTPS webhook
 * takes over only when both SOMNA_MAIL_URL and SOMNA_MAIL_TOKEN are set.
 */
export const deliveryMode = () => {
  const url = process.env.SOMNA_MAIL_URL
  const token = process.env.SOMNA_MAIL_TOKEN
  if (url === undefined && token === undefined) return "local"
  if (!url || !token || !URL.canParse(url)) return "unavailable"
  const endpoint = new URL(url)
  return endpoint.protocol === "https:" && !endpoint.username && !endpoint.password ? "email" : "unavailable"
}

export const deliveryFor = (dataDirectory: string): DeliverCode => {
  switch (deliveryMode()) {
    case "local": return outboxDelivery(dataDirectory)
    case "email": return webhookDelivery(process.env.SOMNA_MAIL_URL!, process.env.SOMNA_MAIL_TOKEN!)
    default: return async () => { throw new Error("Mail delivery is unavailable") }
  }
}
