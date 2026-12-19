#!/usr/bin/env bun
/**
 * Builds the installed client into dist/:
 *   dist/main.js       from apps/web/src/main.ts            (browser ESM)
 *   dist/timeline.js   from apps/web/src/patterns/graphic.ts (optional browser ESM)
 *   dist/db-worker.js  from packages/database/browser/worker.ts (browser ESM)
 *   everything in apps/web/public/ (index.html, styles, fonts, manifest, icons)
 * then runs scripts/offline.ts, which adds the Turso WASM assets and dist/sw.js.
 *
 * Bun runs this from the repo root. Filenames in dist/ stay flat and stable so
 * the service worker precache and index.html can reference them by name.
 */
import { copyFile, mkdir, rm, stat } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename, dirname, join, resolve, sep } from "node:path"

const root = resolve(import.meta.dir, "..")
const dist = join(root, "dist")
const publicDir = join(root, "apps", "web", "public")
const offlineScript = join(root, "scripts", "offline.ts")

/**
 * One token per build. It is written into the shell bundle, so a page can say
 * which release it runs and the service worker can tell its own release's
 * pages from those of the release before. The database worker does not refer
 * to it; the release record binds that worker by the hashes of its files.
 * scripts/offline.ts receives the token too.
 */
const releaseToken = randomUUID()

interface Bundle {
  readonly entry: string
  readonly root: string
  /** Required output under dist/, relative to the repo root. */
  readonly output: string
}

const bundles: ReadonlyArray<Bundle> = [
  { entry: "apps/web/src/main.ts", root: "apps/web/src", output: "dist/main.js" },
  { entry: "apps/web/src/patterns/graphic.ts", root: "apps/web/src/patterns", output: "dist/timeline.js" },
  { entry: "packages/database/browser/worker.ts", root: "packages/database/browser", output: "dist/db-worker.js" },
]

/** A complete release also precaches the independently loaded timeline. */
const required: ReadonlyArray<string> = ["dist/main.js", "dist/timeline.js", "dist/db-worker.js", "dist/index.html", "dist/sw.js"]

const warnings: Array<string> = []

async function exists(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isFile(), () => false)
}

async function buildBundle(bundle: Bundle): Promise<void> {
  const entry = join(root, bundle.entry)
  if (!(await exists(entry))) {
    warnings.push(`${bundle.entry} does not exist yet; ${bundle.output} was not built`)
    return
  }
  // The entry is named after the required output, so worker.ts becomes
  // db-worker.js. Chunks and assets are hashed so the builds never share a name.
  const stem = basename(bundle.output, ".js")
  const result = await Bun.build({
    minify: { whitespace: true },
    entrypoints: [entry],
    outdir: dist,
    root: join(root, bundle.root),
    target: "browser",
    format: "esm",
    splitting: true,
    naming: {
      entry: `${stem}.[ext]`,
      chunk: `[name]-[hash].[ext]`,
      asset: `[name]-[hash].[ext]`
    },
    // No linked source maps are shipped: every file in dist/ is one the installed app needs.
    sourcemap: "none",
    define: { SOMNA_RELEASE_TOKEN: JSON.stringify(releaseToken) },
  })
  if (!result.success) {
    for (const message of result.logs) console.error(message)
    throw new Error(`Failed to build ${bundle.entry}`)
  }
  const output = join(root, bundle.output)
  if (!(await exists(output))) {
    throw new Error(`Building ${bundle.entry} did not produce ${bundle.output}`)
  }
  console.log(`built ${bundle.output}`)
}

async function copyPublic(): Promise<void> {
  if (!(await stat(publicDir).then((info) => info.isDirectory(), () => false))) {
    warnings.push("apps/web/public does not exist yet; no public assets were copied")
    return
  }
  let count = 0
  for await (const relative of new Bun.Glob("**/*").scan({ cwd: publicDir, dot: true })) {
    const source = join(publicDir, relative)
    if (!(await exists(source))) continue
    const target = join(dist, relative)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
    count += 1
  }
  console.log(`copied ${count} public ${count === 1 ? "asset" : "assets"} from apps/web/public`)
}

async function runOfflinePackaging(): Promise<void> {
  if (!(await exists(offlineScript))) {
    warnings.push("scripts/offline.ts does not exist yet; offline assets and dist/sw.js were not generated")
    return
  }
  const child = Bun.spawn(["bun", "scripts/offline.ts"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, SOMNA_RELEASE_TOKEN: releaseToken },
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`scripts/offline.ts exited with code ${code}`)
}

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

for (const bundle of bundles) await buildBundle(bundle)
await copyPublic()
await runOfflinePackaging()

let complete = true
for (const file of required) {
  if (!(await exists(join(root, file)))) {
    warnings.push(`${file} is missing`)
    complete = false
  }
}

if (!complete) {
  console.error("\nbuild failed, required output is missing:")
  for (const warning of warnings) console.error(`  - ${warning}`)
  process.exit(1)
}

console.log(`\nbuild complete -> dist${sep}`)
