import { resolve } from "node:path"
import { outbox } from "../packages/auth/src/outbox.ts"

const email = process.argv[2]?.trim().toLowerCase()
const messages = await outbox(resolve(process.env.SOMNA_DATA_DIR || ".somna"))
const shown = new Set<string>()
for (const mail of messages) {
  if (email && email !== mail.to) continue
  const key = mail.purpose + "/" + mail.to
  if (shown.has(key)) continue
  shown.add(key)
  console.log(mail.to, mail.purpose === "verify" ? "Verify email" : "Reset password",
    mail.code, "expires", new Date(mail.expiresAt).toLocaleTimeString())
}
if (!shown.size) console.log("No recent messages in the local Somna outbox.")
