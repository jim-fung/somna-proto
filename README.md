# Somna

An installable dream journal for the web. This checkout is the first local development increment of V1. Use a disposable email, a unique sample password and fictional dream entries.

## Run locally

Use Bun 1.4.4. Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run dev
```

Open [Somna on localhost](http://localhost:4173) in a browser with persistent storage enabled. Keep the same host, port and browser profile between sessions. Each origin has its own local database and service worker. For a different port, set `PORT` before starting the process.

- `bun run check` checks the TypeScript sources using Effect tsgo.
- `bun run build` bundles the application and database workers, copies the public assets and generates the offline cache manifest and service worker.
- `bun run start` serves an existing build on loopback. Restart after a server change. Rebuild for client changes and close all open Somna windows before reopening to let a waiting service worker activate.

## Try the journal

1. Create a local account while connected to the server. In **Settings → Offline access**, check that both the app files and journal storage are available.
2. Open **Capture** and choose **Type** or **Tags**. Select a feeling or add a custom tag, then choose **Keep dream**. Wait for **Saved on this device** before closing the app. A tag on its own is enough.
3. Use **Logbook** to reopen and edit a saved dream. Add a second dream with a shared tag and a new one. In **Patterns**, choose the shared tag to see its connections and both entries. The map shows up to 12 tags at once. The list includes every tag.
4. In **Settings**, choose pinned feelings and sleep hours. Automatic appearance uses Midnight during sleep hours and Daylight or Indigo at other times. Opening the home address during sleep hours takes you to Capture.

An expired server session leaves your local journal available. Signing out explicitly locks the journal across tabs in this browser profile. You need the local server and your password to sign back in. Unsaved text can be lost when a browser closes or discards the tab.

## Where the data lives

- **Accounts** use Better Auth with email and password on a local Bun server. The server stores its Turso database and development session secret in `.somna/` by default. Override the directory with `SOMNA_DATA_DIR`. The development setup sends no email.
- **Journal entries** live in this browser’s origin-private storage. The database worker writes the entry, a save receipt and a pending operation together. An operation waiting to sync is still local. A different browser or device cannot retrieve it.
- **Offline assets** belong to the service worker. The private API bypasses the static cache. Let the initial setup finish online before trying to reopen offline.

Clearing site data can permanently remove local entries. Losing the local server database can also make old entries inaccessible. This is a development build. Keep it on loopback and use fictional material until data protection, recovery and device support have been verified.

## Project layout

| Area | Responsibility |
| --- | --- |
| `apps/web` | Effect UI pages, routes, local install assets and theme bootstrap |
| `packages/ui` | Moonlight controls, theme rules, illustrations and icons |
| `packages/domain` | Shared validation of journal entries and save intents |
| `packages/database/browser` | Turso WASM worker, write ownership, operation receipts and pending changes |
| `apps/api` and `packages/auth` | Local Bun HTTP server, access checks and email/password sessions |
| `packages/database/server` | Kysely dialect, migrations and embedded account database |
| `scripts` | Bun build, Turso worker assets and service worker generation |

## Scope of this build

This is a local development build of the planned cloud-connected app. Journal content currently has no application-level encryption, cross-device synchronization or backup. Sign-up uses the local account database without email verification or password recovery. Recording, cloud analysis and the Lucid Dreaming Trainer are future work. Installation and storage durability on physical Android and iOS devices still need verification.
