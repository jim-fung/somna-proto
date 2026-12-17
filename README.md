# Somna

An installable dream journal for the web. This V1 preview syncs kept dreams and unreviewed recordings across devices using the same account and Bun server. Use a disposable email, a unique sample password and fictional material, including for recordings.

## Run locally

Use Bun 1.4.4. For voice analysis, put `ffmpeg` and `whisper-cli` on the server’s PATH. On this Mac they come from the Homebrew packages `ffmpeg` and `whisper.cpp`. Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run voice:model
bun run dev
```

The model command downloads the [multilingual Whisper small model](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-small.bin) once, checks its SHA-256 digest and stores it in `.somna/models/` (about 488 MB). Set `SOMNA_WHISPER_MODEL` to use an existing compatible model file. Recording, playback and manual review work without the tools or model. Tone analysis needs FFmpeg only.

Open [Somna on localhost](http://localhost:4173) in a browser with persistent storage enabled. Keep the same host, port and browser profile between sessions. Each origin has its own local database and service worker. For a different port, set `PORT` before starting the process.

- `bun run check` checks the TypeScript sources using Effect tsgo.
- `bun run build` bundles the application and database workers, copies the public assets and generates the offline cache manifest and service worker.
- `bun run start` serves an existing build on loopback by default. Restart after a server change. Rebuild for client changes and close all open Somna windows before reopening to let a waiting service worker activate.

## Use two devices

For a local walkthrough, open [Somna](http://localhost:4173) in two independent browser profiles. Create a sample account in one and sign in to that account in the other. Two tabs in one profile share local storage.

On physical phones, use one HTTPS address that both phones can reach and a matching certificate they trust. The address `localhost` points back to each phone. To run on a private network, substitute the server’s actual private interface, DNS name and PEM paths below. Keep certificate keys outside the repository. The origin must include any nonstandard port and omit the trailing slash.

```sh
bun run build
PORT=4173 SOMNA_HOST=192.168.1.20 SOMNA_ORIGIN=https://somna.example.test:4173 \
  SOMNA_TLS_CERT=/path/to/fullchain.pem SOMNA_TLS_KEY=/path/to/key.pem \
  bun run start
```

Alternatively, keep Bun on loopback behind a local HTTPS reverse proxy. Set `SOMNA_ORIGIN` to the exact HTTPS origin. Forward the app and API together, preserve the origin and isolation headers, allow WebSocket upgrades at `/api/sync/events` and disable caching for `/api/`. Keep the preview private. No hosting or external service is configured here.

### What to expect

- **Save first.** Local saves commit before network delivery. On the first upgraded launch, previously kept dreams and recordings queue for sync. Drafts, including interrupted takes, stay on the original device. Live transcription has a separate one-take permission.
- **Look in Logbook.** New entries appear while both profiles are open. A recording’s notes and tags can arrive before playback. The other profile shows **Audio pending** until the server verifies the transfer. Reopening Somna, returning to the foreground or reconnecting checks for missed changes before submitting local edits.
- **Choose downloads on each device.** In **Settings → Sync**, Manual downloads on request. Last 7 days uses capture time. Everything downloads all eligible recordings. Changing the setting keeps existing copies. **Remove this copy** prevents automatic re-download until you request it again. The original recording device keeps its audio.
- **Resolve concurrent edits.** Independent changes to text and tags can merge. If both devices changed the same words, open **Settings → Sync** to compare versions, choose one or combine them. **Version history** on a saved dream reads server revisions while connected.
- **Check before clearing storage.** An expired session leaves local data accessible. Choose **Sign in** in Logbook or Settings to resume sync with the same account. Clearing site data can destroy drafts and queued changes. This preview has no backup.

## Try the journal

1. Create a local account while connected to the server. In **Settings → Offline access**, check that both the app files and journal storage are available.
2. Open **Capture** and choose **Type** or **Tags**. Select a feeling or add a custom tag, then choose **Keep dream**. Wait for **Saved on this device** before closing the app. A tag on its own is enough.
3. Use **Logbook** to reopen and edit a saved dream. Add a second dream with a shared tag and a new one. In **Patterns**, choose the shared tag to see its connections and both entries. The map shows up to 12 tags at once. The list includes every tag.
4. In **Settings**, choose pinned feelings and sleep hours. Automatic appearance uses Midnight during sleep hours and Daylight or Indigo at other times. Opening the home address during sleep hours takes you to Capture.

An expired server session leaves your local journal available. Signing out explicitly locks the journal across tabs in this browser profile. You need the Somna server and your password to sign back in. Unsaved text can be lost when a browser closes or discards the tab.

## Record, review and wipe

1. Select **Capture → Record voice**. Tap **Start recording** and allow microphone access. Add pinned feelings while speaking. This path records locally, even offline. Keep the page in front. Somna requests a screen wake lock where available and stops if the page becomes hidden. Check the draft if a call, storage error or interruption cuts a recording short. Only completed checkpoints can be recovered.
2. For a live preview, choose **Live transcription → Start live recording** instead. This grants permission for one take. The browser sends complete clips of roughly six seconds to the Somna server. **Turn off live text** stops sending and keeps the recording going. Loss of connectivity also stops sending. Missed speech and the final partial clip stay out of the preview. Check coverage in Review.
3. Tap **Stop**, listen, then **Keep recording**, leave a draft or discard. **Logbook → Awaiting review** lists both drafts and kept recordings. Keep starts automatic sync, independently of any voice analysis. Kept audio has no automatic expiry in this build. Discarding removes a kept recording across your account without creating a dream. It cannot undo earlier processing.
4. On a kept recording, choose **Transcribe** or **Detect tone** separately. Each action sends the whole saved audio to the Bun server with permission. You can remember each permission separately and forget it from Review. Offline requests wait while this review screen stays open. Cancel or leave to stop waiting. An interrupted transmission needs a fresh action.
5. Check the words. Auto mode detects English or Dutch and can switch languages at pauses. It can miss changes within a phrase. You can select one language and try again. Tone suggestions describe volume and pauses, can be withheld on unclear recordings, and need explicit confirmation after any edit.
6. **Review later** saves the review and queues it for sync. **Review & Wipe** shows the words, tags and approved suggestions that will remain. **Back to editing** retains the audio. **Save and wipe audio** commits the entry and removes local audio rows together. The app then removes and checks the recording key. If that step fails, retry key removal.

Keep Somna open and connected to send a confirmation or discard. On receipt, the server blocks playback, clears previous recording proposals and removes audio parts. Devices with offline copies can still play them until they reconnect and sync. If you keep and confirm while offline before any upload, only the approved entry and removal instruction need to sync. If an offline confirmation races a discard, the approved dream survives and the audio stays removed.

Approved suggestions expire locally after 7, 30 (default) or 90 days. Choose **Keep as journal text** after editing a transcript to keep those words with your own notes. Temporary suggestions have a separate 30-day deadline starting when analysis is first authorized. Expired fields are cleared when the relevant records are next read. Notes and tags stay.

## Where the data lives

- **Accounts** use Better Auth with email and password on a local Bun server. The server stores its Turso database and development session secret in `.somna/` by default. Override the directory with `SOMNA_DATA_DIR`. The development setup sends no email.
- **Journal entries** live in this browser’s origin-private storage. The database worker writes the entry, a save receipt and a pending operation together. Local journal text, tags and review notes lack application-level encryption. The server stores encrypted revision values, proposals and receipts in `dreams.db`. Account and entry identifiers, versions and transfer metadata remain visible to the server.
- **Recordings** are checkpointed as AES-GCM encrypted BLOBs in the browser’s Turso database. Each take uses its own non-exportable key in IndexedDB. This protects the audio separately from the journal. People with access to the open browser profile can still play recordings. Removing audio and its key does not establish forensic erasure of device storage.
- **Audio sync** uses encrypted BLOBs in a separate server `audio.db`. Uploads up to 96 MiB use 256 KiB parts and resume with missing pieces. Somna checks the complete SHA-256 digest on upload and download. Incomplete transfers expire after 24 hours. An eligible original can start again. No audio enters a WebSocket notice or the service worker cache.
- **Server keys** are managed by the server, which can read the synchronized content. A development server generates `.somna/sync.key` on first use or accepts a persistent 64-hex-character `SOMNA_SYNC_KEY`. This is separate from `BETTER_AUTH_SECRET`. Keep that key safe across restarts. Losing it makes encrypted server data unreadable. The default development key lives alongside the databases.
- **Voice processing** runs on the same origin. Analysis accepts up to ten minutes and 24 MiB. The server pipes input to FFmpeg and Whisper. MP4 decoding can use [temporary seek storage](https://ffmpeg.org/ffmpeg-protocols.html#cache). There is no external speech provider in this build.
- **Live history** stores timing, receipt status and recording identifiers locally, independently of audio. No sound or words are in those receipts. Old receipts are pruned on the next live attempt after 30 days. The Somna server holds a short-lived, ordered transcription grant. A missing end receipt is shown as unconfirmed. This is separate from verifying removal on a hosted service.
- **Offline assets** belong to the service worker. The private API bypasses the static cache. Let the initial setup finish online before trying to reopen offline.

The server filters expired suggestions from synced results and history. Old encrypted revision data and database logs may persist on disk. A successful wipe in the running app does not prove forensic erasure or removal from an unreachable device.

## Project layout

| Area | Responsibility |
| --- | --- |
| `apps/web` | Effect UI pages, routes, install assets, account-scoped sync and theme bootstrap |
| `packages/ui` | Moonlight controls, theme rules, illustrations and icons |
| `packages/domain` | Shared validation of journal entries and save intents |
| `packages/audio/browser` | Foreground microphone capture, checkpoints, live tags and interruption handling |
| `packages/ai` | Server audio decoding, multilingual Whisper transcription and acoustic analysis |
| `packages/database/browser` | Turso WASM worker, write ownership, operation receipts and pending changes |
| `apps/api` and `packages/auth` | Bun HTTP and WebSocket server, journal merge and history, recording transfers and email/password sessions |
| `packages/database/server` | Kysely dialect, migrations and embedded account database |
| `scripts` | Bun build, Turso worker assets and service worker generation |

## Scope of this build

This preview uses a single Bun process and a continuous server change history. Recovery from a rolled-back server snapshot, configurable audio expiry, backups, account recovery and removal receipts from every device remain future work. Sign-up uses the local account database without email verification. There is no hosted EU/EEA deployment. Installation, cross-device playback, microphone behavior, interruption recovery and storage durability still need checks on physical Android phones and iPhones.
