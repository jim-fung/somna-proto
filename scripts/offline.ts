#!/usr/bin/env bun
/**
 * Offline packaging. scripts/build.ts runs this after everything else is in dist/:
 *   dist/turso.wasm32-wasi.wasm  Turso engine, fetched by dist/db-worker.js when it starts
 *   dist/worker.js               Turso file-I/O worker, spawned by dist/db-worker.js
 *   dist/release.json            what this release is: shell, worker, protocol, journal schema, API, operations
 *   dist/sw.js                   service worker that precaches every file in dist/
 *
 * The two Turso files keep the names the engine resolves relative to their own
 * URL, so they sit flat next to db-worker.js. Bun runs this from the repo root,
 * after scripts/build.ts has set SOMNA_RELEASE_TOKEN.
 */
import { syncFormats } from "../packages/domain/src/sync.ts"
import { PROTOCOL } from "../packages/database/browser/protocol.ts"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { contentSecurityPolicy, isolationHeaders } from "../apps/api/src/http/headers.ts"

const root = resolve(import.meta.dir, "..")
const dist = join(root, "dist")
const CACHE_PREFIX = "somna-precache-"
const WASM_FILE = "turso.wasm32-wasi.wasm"
const WORKER_FILE = "worker.js"
const RELEASE_FILE = "release.json"

const fail = (message: string): never => {
  throw new Error(message)
}

async function listFiles(directory: string): Promise<Array<string>> {
  const out: Array<string> = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...(await listFiles(path)))
    else if (entry.isFile()) out.push(path)
  }
  return out.sort()
}

const sha256 = (content: Uint8Array): string => createHash("sha256").update(content).digest("hex")
const digest = (text: string): string => sha256(new TextEncoder().encode(text))

// ---- What this release is ----------------------------------------------------------------------

/**
 * One token per build, written into the shell by scripts/build.ts and into
 * this worker's script here. A page can therefore say which release it runs,
 * and the service worker only accepts that word for its own release.
 */
const TOKEN = process.env.SOMNA_RELEASE_TOKEN ?? ""
if (!/^[\w-]{16,64}$/.test(TOKEN)) fail("SOMNA_RELEASE_TOKEN is missing; only scripts/build.ts should run this script")

/**
 * The declared version of the wire protocol between the shell and the database
 * worker (packages/database/browser/protocol.ts). Bump it when the two stop
 * understanding each other; the digest below changes whenever the file does.
 */

const workerBundle = await readFile(join(dist, "db-worker.js"), "utf8").catch(() => fail("dist/db-worker.js is missing; run scripts/build.ts first"))
if (!workerBundle.includes(`"./${WASM_FILE}"`) || !workerBundle.includes(`"./${WORKER_FILE}"`)) {
  fail(`dist/db-worker.js no longer loads ./${WASM_FILE} and ./${WORKER_FILE} next to itself; update scripts/offline.ts to match the bundler`)
}

/** The newest journal migration a bundle or source applies, taken from its list of migrations. */
const newestMigration = (source: string): number => {
  let newest = 0
  for (const match of source.matchAll(/\bid:\s*(\d+)\s*,\s*name:\s*"/g)) newest = Math.max(newest, Number(match[1]))
  return newest
}
const MIGRATION = newestMigration(await readFile(join(root, "packages/database/browser/store.ts"), "utf8").catch(() => ""))
if (MIGRATION === 0) fail("could not read the journal migrations in packages/database/browser/store.ts; update scripts/offline.ts to match the source")
if (newestMigration(workerBundle) < MIGRATION) fail("dist/db-worker.js applies older journal migrations than the source; build it again")

/** One digest for a group of files: their paths and contents, in a fixed order. */
const digestOf = async (paths: ReadonlyArray<string>): Promise<string> => {
  const hash = createHash("sha256")
  for (const path of paths) hash.update(path).update("\0").update(await readFile(join(root, path))).update("\0")
  return hash.digest("hex").slice(0, 16)
}
// What the shell and the database worker send each other.
const WIRE = ["packages/database/browser/protocol.ts", "packages/database/browser/connection.ts"]
// The server API as the shell uses it.
const API = [
  "packages/domain/src/sync.ts", "packages/domain/src/training.ts", "packages/domain/src/retention.ts",
  "apps/web/src/sync/Transport.ts", "apps/api/src/sync/api.ts", "apps/api/src/voice.ts",
  "packages/domain/src/wipes.ts", "packages/domain/src/processing.ts",
]
// How changes waiting to be sent are kept on this phone.
const OPERATIONS = [
  "packages/database/browser/replicaQueue.ts", "packages/database/browser/replicaStore.ts",
  "packages/database/browser/trainingStore.ts", "packages/database/browser/lifecycle.ts",
  "packages/database/browser/voiceStore.ts", "packages/domain/src/dream.ts",
]
const BINDING = { protocolDigest: await digestOf(WIRE), api: await digestOf(API), operations: await digestOf(OPERATIONS) }

// Build revisions include a random token and are never Git commit IDs.
// The previous writer recorded only protocol 4 and migration 11. This is
// the one legacy queue for which we provide an explicit upgrade path.
const MIGRATES = ["4/11/legacy"]

// Turso engine: the package's own binary, copied under the name the bundle asks for.
const packageDir = dirname(Bun.resolveSync("@tursodatabase/database-wasm/package.json", root))
await copyFile(join(packageDir, "dist", WASM_FILE), join(dist, WASM_FILE))
console.log(`copied ${WASM_FILE} (${(await stat(join(dist, WASM_FILE))).size} bytes)`)

// Turso file-I/O worker: one standalone module with its bare import bundled in.
const worker = await Bun.build({
    minify: { whitespace: true },
  entrypoints: [join(packageDir, "dist", WORKER_FILE)],
  outdir: dist,
  target: "browser",
  format: "esm",
  naming: { entry: `${WORKER_FILE.replace(/\.js$/, "")}.[ext]` },
})
if (!worker.success) {
  for (const message of worker.logs) console.error(message)
  fail(`failed to bundle ${WORKER_FILE}`)
}
console.log(`built ${WORKER_FILE}`)

// ---- Precache ----------------------------------------------------------------------------------

// Every file a restart needs, with the hash of what was built. Source maps and
// the release record itself stay out: the record names the revision computed here.
const entries: Array<{ url: string; integrity: string }> = []
for (const file of await listFiles(dist)) {
  const rel = relative(dist, file)
  if (rel === "sw.js" || rel === RELEASE_FILE || rel.endsWith(".map")) continue
  const content = await readFile(file)
  entries.push({ url: `/${rel.split("/").map(encodeURIComponent).join("/")}`, integrity: "sha256-" + createHash("sha256").update(content).digest("base64") })
}
const urls = new Map(entries.map((entry) => [entry.url, entry.integrity]))
for (const required of [
  "index.html", "help.html", "manifest.webmanifest", "theme-boot.js", "styles.css", "patterns.css", "main.js",
  "voice-capture.css", "review.css",
  "account.css", "sync.css", "privacy.css", "trainer.css", "timing.css", "sessions.css", "exercises.css",
  "icon-192.png", "icon-512.png", "apple-touch-icon.png", "icon-maskable-512.png", "icon.svg",
  "db-worker.js", WORKER_FILE, WASM_FILE,
]) {
  if (!urls.has(`/${required}`)) fail(`dist/${required} is missing; the installed app could not start offline`)
}
const revision = digest(JSON.stringify(entries)).slice(0, 16)
const cache = `${CACHE_PREFIX}${revision}`

/**
 * The release record ties together what has to agree on one phone: the shell,
 * the database worker, the protocol between them, the journal schema the
 * worker applies, the server API and the format of pending operations. The
 * api and operations digests declare the formats this release understands;
 * migrates names the predecessor releases it can take over from.
 */
const manifest = {
  revision,
  token: TOKEN,
  protocol: PROTOCOL,
  migration: MIGRATION,
  ...BINDING,
  formats: syncFormats,
  migrates: MIGRATES,
  shell: Object.fromEntries(entries.filter((entry) => !/^\/(db-worker\.js|worker\.js|turso\.wasm32-wasi\.wasm)$/.test(entry.url)).map((entry) => [entry.url, entry.integrity])),
  worker: Object.fromEntries(entries.filter((entry) => /^\/(db-worker\.js|worker\.js|turso\.wasm32-wasi\.wasm)$/.test(entry.url)).map((entry) => [entry.url, entry.integrity])),
}
await writeFile(join(dist, RELEASE_FILE), JSON.stringify(manifest, null, 2) + "\n")

// ---- Service worker ----------------------------------------------------------------------------

// A page for when nothing cached may be served and the network is not there.
// It carries no journal content and runs no script.
const surface = [
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Somna</title></head><body>",
  "<main class=\"shield\"><h1 class=\"shield-note\">Somna needs a compatible update</h1>",
  "<p class=\"shield-note\">Keep site data on this phone. Finish recording in any open tab, then close Somna. ",
  "Reconnect and reopen Somna when the update is available. If this keeps happening, check with the operator before clearing storage.</p></main></body></html>",
].join("")
const surfaceHeaders = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": contentSecurityPolicy,
  ...isolationHeaders,
  "cache-control": "no-store",
}

const serviceWorker = `// Generated by scripts/offline.ts from the contents of dist/. Do not edit.
const RELEASE = ${JSON.stringify(manifest)};
const CACHE = ${JSON.stringify(cache)};
const PRECACHE = ${JSON.stringify(entries)};
const SHELL = "/index.html";
const PREVIOUS = ${JSON.stringify(CACHE_PREFIX)};
const STATE_CACHE = "somna-release-state";
const STATE = "/somna-release-state";
// Anything under /api/ is private or authenticated and is never touched here.
const BYPASS = /^\\/api(?:\\/|$)/;
const HEADERS = ${JSON.stringify(surfaceHeaders)};
const SURFACE = ${JSON.stringify(surface)};
const asset = entry => new Request(entry.url, {
  integrity: entry.integrity, credentials: "omit", mode: "same-origin", cache: "reload", redirect: "error"
});
const surface = () => new Response(SURFACE, { headers: HEADERS });

// What this phone has settled: which release is current, which release last
// opened the journal and how far that release had moved it, and whether
// nothing cached may be served until a release has proved itself.
let state = null;
const empty = () => ({ release: null, proven: null, predecessor: null, recovery: false, incompatible: false });
const loaded = async () => {
  if (state !== null) return state;
  const cache = await caches.open(STATE_CACHE);
  const stored = await cache.match(STATE);
  state = stored ? await stored.json() : empty();
  return state;
};
const save = async () => {
  const cache = await caches.open(STATE_CACHE);
  await cache.put(STATE, new Response(JSON.stringify(state), { headers: { "content-type": "application/json" } }));
};
const precaches = async () => (await caches.keys()).filter(key => key.startsWith(PREVIOUS));
// Answers to a page that asked with a port, so no other listener hears them.
const reply = (event, message) => {
  if (event.ports && event.ports[0]) event.ports[0].postMessage(message);
};
// The deployment must still declare the compatibility this release was built with.
const sameMigrates = list => Array.isArray(list) && list.length === RELEASE.migrates.length &&
  RELEASE.migrates.every(id => list.includes(id));
// Each open tab is served the release it was opened with, while that release is still kept.
const openedWith = new Map();
const writer = {
  revision: RELEASE.revision, migration: RELEASE.migration, protocol: RELEASE.protocol,
  protocolDigest: RELEASE.protocolDigest, api: RELEASE.api, operations: RELEASE.operations,
  formats: RELEASE.formats
};
const sameFormats = formats => formats?.api === RELEASE.formats.api && formats.operations === RELEASE.formats.operations;
const understands = prior => {
  if (!prior) return true;
  if (prior.protocol > RELEASE.protocol || prior.migration > RELEASE.migration) return false;
  if (prior.api === RELEASE.api && prior.operations === RELEASE.operations && sameFormats(prior.formats)) return true;
  const pair = prior.api == null && prior.operations == null ? "legacy" : prior.api + "/" + prior.operations;
  return RELEASE.migrates.includes(prior.protocol + "/" + prior.migration + "/" + pair);
};
const intact = async (cache, entry) => {
  const response = await cache.match(entry.url);
  if (!response || !response.ok) return false;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await response.arrayBuffer()));
  return entry.integrity === "sha256-" + btoa(String.fromCharCode(...hash));
};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(PRECACHE.map(asset)))
      .catch(async error => {
        // Nothing of a release that could not be fetched completely is kept. The
        // release in use stays, whatever went wrong here, also when space ran out.
        await caches.delete(CACHE);
        throw error;
      }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(loaded().then(async stored => {
    // The release in use before this one is kept until this one has opened the journal.
    const candidates = (await precaches()).filter(key => key !== CACHE);
    const predecessor = stored.proven ? PREVIOUS + stored.proven.revision :
      stored.predecessor || candidates.at(-1) || null;
    // Even a provisional shell could have accepted offline edits. Its reader
    // requirements persist until a complete authenticated round trip.
    const floor = Math.max(stored.floor || 0, stored.proven?.migration || 0);
    const older = floor > RELEASE.migration || (stored.proven?.protocol || 0) > RELEASE.protocol;
    const incompatible = !older && (!understands(stored.proven) || !understands(stored.writer));
    state = {
      release: RELEASE.revision,
      proven: stored.proven,
      writer: older || incompatible ? stored.writer : writer,
      floor: older || incompatible ? floor : Math.max(floor, RELEASE.migration),
      predecessor: predecessor === CACHE ? null : predecessor,
      recovery: older || (incompatible && stored.writer && stored.writer.revision !== stored.proven?.revision),
      incompatible
    };
    try { await save(); } catch { state.recovery = true; return; }
    await self.clients.claim();
    // Tabs that were already open run the previous release. They keep getting its files while it is kept.
    if (state.predecessor) {
      for (const client of await self.clients.matchAll({ type: "window" })) openedWith.set(client.id, state.predecessor);
    }
  }));
});

// Always let existing tabs finish their recording, review and sync first: a new
// release waits for them. A page that is idle may ask it to take over.
self.addEventListener("message", event => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SOMNA_STATUS" && event.source) {
    event.waitUntil(loaded().then(async () => {
      const cache = await caches.open(CACHE);
      const found = await Promise.all(PRECACHE.map(entry => intact(cache, entry)));
      let missing = PRECACHE.filter((_, index) => !found[index]);
      if (data.repair === true && missing.length) {
        // addAll is atomic. Never mix a new release into an older shell.
        try { await cache.addAll(missing.map(asset)); missing = []; } catch {}
      }
      event.source.postMessage({
        type: "SOMNA_STATUS", revision: RELEASE.revision, migration: RELEASE.migration, protocol: RELEASE.protocol,
        missing: missing.map(entry => entry.url), waiting: !!self.registration.waiting,
        predecessor: !!state.predecessor, recovery: !!state.recovery || !!state.incompatible
      });
    }));
    return;
  }
  // Only the page of this release can vouch for it or report it.
  if (data.token !== RELEASE.token) return;
  if (data.type === "SOMNA_READY") {
    event.waitUntil(loaded().then(async current => {
      if (current.recovery || current.incompatible || current.release !== RELEASE.revision) return;
      try {
        const response = await fetch("/release.json", { cache: "no-store", credentials: "omit", redirect: "error" });
        const deployed = await response.json();
        if (!response.ok || deployed.token !== RELEASE.token || deployed.api !== RELEASE.api ||
          deployed.revision !== RELEASE.revision || deployed.protocolDigest !== RELEASE.protocolDigest ||
          deployed.protocol !== RELEASE.protocol || deployed.operations !== RELEASE.operations ||
          !sameFormats(deployed.formats) ||
          deployed.migration !== RELEASE.migration || !sameMigrates(deployed.migrates)) return;
        const cache = await caches.open(CACHE);
        if (!(await Promise.all(PRECACHE.map(entry => intact(cache, entry)))).every(Boolean)) return;
        // The page only asks here once it has re-read the pending journal
        // behind an authenticated pull, so these formats are proved against
        // the server and the previous shell's cache may finally be retired.
        state = { ...current, proven: writer, predecessor: null };
        await save();
        if (current.predecessor && current.predecessor !== CACHE) await caches.delete(current.predecessor);
        reply(event, { type: "SOMNA_READY" });
      } catch {
        // Keep the last working cache if the deployment changed or storage ran out.
        state = current;
      }
    }));
  }
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || BYPASS.test(url.pathname)) return;
  event.respondWith(loaded().then(async current => {
    // Recovery: nothing of a release is served. What the network has is, or else the protected surface.
    // The same answer when the last usable shell has been lost underneath us.
    if (current.recovery || current.release !== RELEASE.revision ||
        (current.incompatible && (!current.predecessor || !await caches.has(current.predecessor)))) {
      return request.mode === "navigate" ? surface() : Response.error();
    }
    let name = CACHE;
    // An incompatible predecessor keeps the last usable shell for every
    // request, navigations included, until a compatible release is confirmed.
    if (current.incompatible) name = current.predecessor;
    else if (current.predecessor && request.mode !== "navigate" && event.clientId) {
      const origin = openedWith.get(event.clientId);
      if (origin && await caches.has(origin)) name = origin;
    }
    if (request.mode === "navigate" && event.resultingClientId) openedWith.set(event.resultingClientId, name);
    const cache = await caches.open(name);
    const cached = await cache.match(url, { ignoreSearch: true });
    if (cached) return cached;
    if (name !== CACHE) {
      if (request.mode === "navigate") return (await cache.match(SHELL)) || surface();
      return Response.error();
    }
    const entry = PRECACHE.find(item => item.url === url.pathname);
    if (entry) {
      const fresh = await fetch(asset(entry));
      if (fresh.ok) await cache.put(entry.url, fresh.clone()).catch(() => undefined);
      return fresh;
    }
    if (request.mode === "navigate") {
      const shell = await cache.match(SHELL);
      if (shell) return shell;
      const index = PRECACHE.find(item => item.url === SHELL);
      try {
        const repaired = await fetch(asset(index));
        if (repaired.ok) {
          await cache.put(SHELL, repaired.clone()).catch(() => undefined);
          return repaired;
        }
      } catch {}
      return surface();
    }
    // Not in the precache: pass through without storing anything.
    return fetch(request);
  }));
});
`
await mkdir(dist, { recursive: true })
// Keep push handling in the same service worker and scope as offline startup.
const reminders = await Bun.build({
  entrypoints: [join(root, "apps/web/src/install/daytime-worker.ts")],
  target: "browser", format: "iife", minify: true
})
if (!reminders.success || reminders.outputs.length !== 1) fail("could not bundle daytime reminders")
await writeFile(join(dist, "sw.js"), serviceWorker + "\n;" + await reminders.outputs[0].text())

let total = 0
for (const file of await listFiles(dist)) total += (await stat(file)).size
console.log(
  `generated sw.js and ${RELEASE_FILE}: revision ${revision}, protocol ${PROTOCOL}, journal migration ${MIGRATION}, ` +
  `migrates from ${MIGRATES.join(", ") || "nothing"}, ${entries.length} precached files, dist is ${(total / 1_048_576).toFixed(1)} MB`,
)
