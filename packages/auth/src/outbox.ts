import { readFile, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { CodeMail } from "./mail.ts"

/** Operator-only development inbox. Never exposed as an HTTP route. */
export async function outbox(root: string, removeFor?: string) {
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
      if (mail.expiresAt <= Date.now() || mail.to === removeFor) await unlink(path)
      else if (!removeFor) messages.push(mail)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return messages.sort((a, b) => b.expiresAt - a.expiresAt)
}
