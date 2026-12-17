# Somna

An installable dream journal for the web. This local V1 preview supports voice, text and tags. Use a disposable email, a unique sample password and fictional material, including for recordings.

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
- `bun run start` serves an existing build on loopback. Restart after a server change. Rebuild for client changes and close all open Somna windows before reopening to let a waiting service worker activate.

## Try the journal

1. Create a local account while connected to the server. In **Settings → Offline access**, check that both the app files and journal storage are available.
2. Open **Capture** and choose **Type** or **Tags**. Select a feeling or add a custom tag, then choose **Keep dream**. Wait for **Saved on this device** before closing the app. A tag on its own is enough.
3. Use **Logbook** to reopen and edit a saved dream. Add a second dream with a shared tag and a new one. In **Patterns**, choose the shared tag to see its connections and both entries. The map shows up to 12 tags at once. The list includes every tag.
4. In **Settings**, choose pinned feelings and sleep hours. Automatic appearance uses Midnight during sleep hours and Daylight or Indigo at other times. Opening the home address during sleep hours takes you to Capture.

An expired server session leaves your local journal available. Signing out explicitly locks the journal across tabs in this browser profile. You need the local server and your password to sign back in. Unsaved text can be lost when a browser closes or discards the tab.

## Record, review and wipe

1. Select **Capture → Record voice**. Tap **Start recording** and allow microphone access. Add pinned feelings while speaking. This path records locally, even offline. Keep the page in front. Somna requests a screen wake lock where available and stops if the page becomes hidden. Check the draft if a call, storage error or interruption cuts a recording short. Only completed checkpoints can be recovered.
2. For a live preview, choose **Live transcription → Start live recording** instead. This grants permission for one take. The browser sends complete clips of roughly six seconds to the local server. **Turn off live text** stops sending and keeps the recording going. Loss of connectivity also stops sending. Missed speech and the final partial clip stay out of the preview. Check coverage in Review.
3. Tap **Stop**, listen, then **Keep recording**, leave a draft or discard. **Logbook → Awaiting review** lists both drafts and kept recordings. They have no automatic audio expiry in this build. Discarding removes local audio without creating a dream. It cannot undo earlier processing.
4. On a kept recording, choose **Transcribe** or **Detect tone** separately. Each action sends the whole saved audio to the local Bun server with permission. You can remember each permission separately and forget it from Review. Offline requests wait while this review screen stays open. Cancel or leave to stop waiting. An interrupted transmission needs a fresh action.
5. Check the words. Auto mode detects English or Dutch and can switch languages at pauses. It can miss changes within a phrase. You can select one language and try again. Tone suggestions describe volume and pauses, can be withheld on unclear recordings, and need explicit confirmation after any edit.
6. **Review later** saves the current review on this device. **Review & Wipe** shows the exact words, tags and approved suggestions that will remain. **Back to editing** retains the audio. **Save and wipe audio** commits the entry and removes the audio rows together. The app then removes and checks the recording key. If that step fails, retry key removal.

Approved suggestions expire locally after 7, 30 (default) or 90 days. Choose **Keep as journal text** after editing a transcript to keep those words with your own notes. Temporary suggestions have a separate 30-day deadline starting when analysis is first authorized. Expired fields are cleared when the relevant records are next read. Notes and tags stay.

## Where the data lives

- **Accounts** use Better Auth with email and password on a local Bun server. The server stores its Turso database and development session secret in `.somna/` by default. Override the directory with `SOMNA_DATA_DIR`. The development setup sends no email.
- **Journal entries** live in this browser’s origin-private storage. The database worker writes the entry, a save receipt and a pending operation together. An operation waiting to sync is still local. A different browser or device cannot retrieve it.
- **Recordings** are checkpointed as AES-GCM encrypted BLOBs in the browser’s Turso database. Each take uses its own non-exportable key in IndexedDB. This protects the audio separately from the journal. People with access to the open browser profile can still play recordings. Removing audio and its key does not establish forensic erasure of device storage.
- **Voice processing** runs on the same origin, bound to loopback. Full recordings are limited to ten minutes and 24 MiB. The server pipes input to FFmpeg and Whisper without creating a recording library. MP4 decoding can use [temporary seek storage](https://ffmpeg.org/ffmpeg-protocols.html#cache). There is no external speech provider in this build.
- **Live history** stores timing, receipt status and recording identifiers locally, independently of audio. No sound or words are in those receipts. Old receipts are pruned on the next live attempt after 30 days. The local server holds a short-lived, ordered transcription grant. A missing end receipt is shown as unconfirmed. This is separate from verifying removal on a hosted service.
- **Offline assets** belong to the service worker. The private API bypasses the static cache. Let the initial setup finish online before trying to reopen offline.

Clearing site data can permanently remove local entries. Losing the local server database can also make old entries inaccessible. This is a development build. Keep it on loopback and use fictional material until data protection, recovery and device support have been verified.

## Project layout

| Area | Responsibility |
| --- | --- |
| `apps/web` | Effect UI pages, routes, local install assets and theme bootstrap |
| `packages/ui` | Moonlight controls, theme rules, illustrations and icons |
| `packages/domain` | Shared validation of journal entries and save intents |
| `packages/audio/browser` | Foreground microphone capture, checkpoints, live tags and interruption handling |
| `packages/ai` | Server audio decoding, multilingual Whisper transcription and acoustic analysis |
| `packages/database/browser` | Turso WASM worker, write ownership, operation receipts and pending changes |
| `apps/api` and `packages/auth` | Local Bun HTTP server, access checks and email/password sessions |
| `packages/database/server` | Kysely dialect, migrations and embedded account database |
| `scripts` | Bun build, Turso worker assets and service worker generation |

## Scope of this build

Journal text, tags and suggestions lack application-level encryption. Cross-device sync, backup, account recovery, hosted EU/EEA processing, verified remote deletion and the Lucid Dreaming Trainer remain future work. Sign-up uses the local account database without email verification. Installation, microphone behavior, interruption recovery and storage durability still need checks on physical Android phones and iPhones.
