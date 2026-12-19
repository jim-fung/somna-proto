import { readFile, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { CodeMail } from "./mail.ts"

/** Operator-only development inbox. Never exposed as an HTTP route. */
export async function outbox(root: string, removeFor?: string, purpose?: CodeMail["purpose"], before = Infinity) {
  const directory = join(root, "mail")
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const messages: CodeMail[] = []
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9-]{36}\.json$/.test(file.name)) continue
    const path = join(directory, file.name)
    try {
      const mail = JSON.parse(await readFile(path, "utf8")) as CodeMail
      const retire = mail.to === removeFor && (!purpose || mail.purpose === purpose) && mail.expiresAt <= before
      if (mail.expiresAt <= Date.now() || retire) await unlink(path)
      else if (!removeFor) messages.push(mail)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return messages.sort((a, b) => b.expiresAt - a.expiresAt)
}
