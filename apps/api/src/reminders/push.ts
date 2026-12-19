import { createECDH, ECDH } from "node:crypto"
import { generateRequestDetails } from "web-push"
import { DUE_WINDOW_MS, type ReminderSubscription } from "../../../../packages/domain/src/reminders.ts"

export type Delivery = "accepted" | "gone" | "retry" | "failed" | "expired"

const provider = (url: URL) =>
  url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
  (url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com" ||
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+push\.apple\.com$/.test(url.hostname))

/**
 * The operator supplies only exact provider origins whose whole delivery
 * route has been reviewed. An empty list keeps all external sends disabled.
 */
export function pushTransport() {
  const origins = new Set((process.env.SOMNA_PUSH_EEA_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean))
  if (!origins.size) return null
  const privateKey = process.env.SOMNA_PUSH_PRIVATE_KEY ?? ""
  const subject = process.env.SOMNA_PUSH_SUBJECT ?? ""
  const signing = createECDH("prime256v1")
  try {
    if (!/^[\w-]{43}$/.test(privateKey) || !/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) throw Error()
    signing.setPrivateKey(Buffer.from(privateKey, "base64url"))
    for (const origin of origins) {
      const url = new URL(origin)
      if (!provider(url) || url.origin !== origin) throw Error()
    }
  } catch {
    throw new Error("Check the Somna Web Push key, contact and reviewed origins.")
  }
  const publicKey = signing.getPublicKey().toString("base64url")

  function allowed(subscription: ReminderSubscription) {
    try {
      const url = new URL(subscription.endpoint)
      if (!provider(url) || !origins.has(url.origin) || url.href !== subscription.endpoint || url.pathname === "/") return false
      if (url.hostname === "fcm.googleapis.com" && !url.pathname.startsWith("/fcm/send/")) return false
      const key = Buffer.from(subscription.keys.p256dh, "base64url")
      return key.length === 65 && key[0] === 4 && ECDH.convertKey(key, "prime256v1").length === 65 &&
        Buffer.from(subscription.keys.auth, "base64url").length === 16
    } catch { return false }
  }

  async function send(subscription: ReminderSubscription, channel: string, at: number, signal: AbortSignal): Promise<Delivery> {
    if (!allowed(subscription)) return "gone"
    const left = at + DUE_WINDOW_MS - Date.now()
    if (left <= 0 || left > DUE_WINDOW_MS || signal.aborted) return "expired"
    // The provider sees only an encrypted generic trigger. Never forward a
    // subscription, a signed request or an error body through a redirect.
    const request = generateRequestDetails(subscription, JSON.stringify({ channel, at }), {
      vapidDetails: { subject, publicKey, privateKey },
      TTL: Math.floor(left / 1000), urgency: "normal", contentEncoding: "aes128gcm"
    })
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) headers.set(name, String(value))
    try {
      const response = await fetch(request.endpoint, {
        method: "POST", headers, body: new Uint8Array(request.body), credentials: "omit", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(8000, left))])
      })
      void response.body?.cancel().catch(() => undefined)
      if (response.ok) return "accepted"
      if (response.status === 404 || response.status === 410) return "gone"
      if (response.status === 429 || response.status >= 500) return "retry"
      return "failed"
    } catch { return "retry" }
  }

  return { publicKey, send, allowed }
}
export type PushTransport = NonNullable<ReturnType<typeof pushTransport>>
