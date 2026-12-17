import { mkdir, rename, unlink } from "node:fs/promises"
import { resolve } from "node:path"

// Pin both the multilingual model revision and the bytes. This script sends no audio.
const source = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin"
const sha256 = "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"
const directory = resolve(import.meta.dir, "../.somna/models")
const target = resolve(directory, "ggml-small.bin")

async function verify(file: string) {
  const hasher = new Bun.CryptoHasher("sha256")
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk)
  if (hasher.digest("hex") !== sha256) throw new Error("The speech model checksum did not match.")
}

await mkdir(directory, { recursive: true, mode: 0o700 })
if (await Bun.file(target).exists()) {
  await verify(target)
} else {
  const partial = target + "." + crypto.randomUUID() + ".part"
  try {
    console.log("Downloading the multilingual Whisper small model (488 MB)…")
    const response = await fetch(source)
    if (!response.ok || response.body === null) throw new Error("Could not download the speech model.")
    await Bun.write(partial, response)
    await verify(partial)
    await rename(partial, target)
  } finally {
    await unlink(partial).catch(() => undefined)
  }
}
console.log("Verified the server speech model in .somna/models.")
