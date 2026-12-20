# Somna

An installable dream journal for the web. This V1 preview syncs kept dreams and unreviewed recordings across devices using the same account and Bun server. Use a disposable email, a unique sample password and fictional material, including for recordings.

See the [V1 coverage and release checklist](docs/v1-coverage.md) for the local walkthrough results, known limits and work left before wider use.

Open the [Android trial book](docs/android-phone-trial.html) locally in a browser to test V1 and V2 on one handset. It includes USB setup, a first session, separate browser and installed checks, and a findings log. Export the run as JSON to resume later. Keep results and device details outside the repository.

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
- **Settings → Offline access** checks the shell and the current account’s local journal. **Repair offline files** fetches missing files matching the installed build while online. If a newer build is waiting, finish active work, close every Somna tab and reopen. A prior client cannot read a newer journal schema.

## Account access and removal

Create the account with a disposable address and a unique password of 12–128 characters. The first sign-in needs a verified address. A new signup has no session until verification and sign-in finish.

**Local codes.** In another terminal, use the same data directory as the running server and request only the sample address you are using.

```sh
bun run mail dreamer@example.test
```

This operator-only command reads the private development inbox. Enter the newest six-digit code for the intended purpose. The code expires after ten minutes, is single-use and stops working after five wrong attempts. Wait 30 seconds between deliveries. A resend replaces the previous code. Avoid sharing the output or recording it in logs. No browser endpoint exposes the inbox.

**Email delivery.** Leaving both `SOMNA_MAIL_URL` and `SOMNA_MAIL_TOKEN` unset selects the local inbox under the data directory. Both variables are required for an HTTPS relay. Somna sends a bearer-authenticated JSON POST with `to`, `purpose` (verify or reset), `code` and `expiresAt` in epoch milliseconds. Redirects are rejected. Partial configuration blocks delivery. The status route reports only the mode. No hosted relay has been selected or exercised. Before using personal information, verify the EU/EEA boundary for the entire route including logs, queues and operator access.

| Action | What changes |
| --- | --- |
| Forgot password? | A reset code and new password end all sessions. The person signs in again. |
| Settings → Password | The current password is required. The current session continues and other sessions are revoked. |
| Settings → Devices | Rename an installation or request a lock on one or all other installations. Offline copies remain accessible until they receive the decision. |
| Sign out and lock | Closes the local journal across tabs. When online it ends the current server session. Unlocking requires explicit sign-in. Ordinary session expiry alone retains local access. |
| Clear this phone | Removes the current account’s local journal and recording keys, including unsent changes. Interrupted cleanup retries when Somna opens, including offline. Synced data stays on the server. |
| Delete account | Requires a current password and a second deliberate confirmation. Permanently revokes sessions and retires the synced journal, recordings, practice and backup access. There is no 30-day account trash. |

After deletion the signed-out screen shows an opaque receipt. Server completion and device acknowledgements are tracked separately. A device holding the status credential can learn only its own decision and acknowledge the matching revision. A deletion receipt cannot read a journal. Close and reopen Somna online to retry after an interrupted response. An unreachable installation or a lost status credential can leave the receipt pending indefinitely. Registering the address again creates a fresh identity.

## Sync and private network setup

For a local walkthrough, open [Somna](http://localhost:4173) in two independent browser profiles. Create a sample account in one and sign in to that account in the other. Two tabs in one profile share local storage.

For a private network trial, use an HTTPS address that the phone can reach and a certificate it trusts. Without USB forwarding, `localhost` points back to the phone. To run on a private network, substitute the server’s actual private interface, DNS name and PEM paths below. Keep certificate keys outside the repository. The origin must include any nonstandard port and omit the trailing slash.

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
- **Check before clearing storage.** An expired session leaves local data accessible. Choose **Sign in** in Logbook or Settings to resume sync with the same account. Clearing site data can destroy drafts, queued changes and private copies. Backups cover synced data only.

## Try the journal

1. Create a local account while connected to the server. In **Settings → Offline access**, check that both the app files and journal storage are available.
2. Open **Capture** and choose **Type** or **Tags**. Select a feeling or add a custom tag, then choose **Keep dream**. Wait for **Saved on this device** before closing the app. A tag on its own is enough.
3. Use **Logbook** to reopen and edit a saved dream. Add a second dream with a shared tag and a new one. In **Patterns**, choose the shared tag to see its connections and both entries. The map shows up to 12 tags at once. The list includes every tag.
4. In **Settings**, choose pinned feelings and sleep hours. Automatic appearance uses Midnight during sleep hours and Daylight or Indigo at other times. Opening the home address during sleep hours takes you to Capture.

An expired server session leaves your local journal available. Signing out explicitly locks the journal across tabs in this browser profile. You need the Somna server and your password to sign back in. Unsaved text can be lost when a browser closes or discards the tab.

## Patterns and practice

**Logbook → Find a dream** filters current entries using words, displayed tags and a date on this device. The query stays out of URLs and the server. In Settings, pin tags, rename one or preview a merge. The catalogue keeps existing associations and avoids double-counting a dream after a merge.

**Patterns** starts on a map. The list, combinations, trends, comparisons and contributing entries use the selected collection. The 25 fictional examples are separate from personal data. Group sizes are displayed so a small sample can be recognised. Associations do not demonstrate causation.

**Trainer** includes Dream Signs, Reality Testing, Prospective Memory, MILD, Wake Back to Bed, WILD and Dream Stabilisation. Choose a routine and the frequency of optional questions. A skipped question is distinct from a negative answer. Use History to revisit practices and Sleep to adjust a suggested session. A practice only contributes to later dreams in its session. Practice can also be recorded without a dream.

**Timing** keeps plans on this installation. Keep Somna visible for in-app cues and timers. Use your phone’s Clock to set or change wake-up alarms. A cue never records practice.

## Explore a saved dream

A saved dream’s page carries two optional sections under **Explore this dream**. Both write beside the dream, never the dream itself. The [motif art](packages/ui/src/MotifArt.ts) over each one is drawing, not data. In the Logbook, the same two section entries list the dreams on the current page and open the chosen dream with the section already open. The address carries only the opaque dream id and the section’s name.

**Self-reflection** is a place for your own words about one dream. Three personal prompts ask about waking feelings, day residue and your own associations. The Jungian lens is a second, optional layer of three open questions — shadow, archetypes, ancestry — and needs nothing from the personal layer. Nothing in Somna tells you what a dream means. Every prompt can be skipped, none offers sample wording, and a saved note can be removed again.

**World Mythologies** offers 12 readings under six image filters. Choose a story or compare two. The images are ways to browse. You decide whether either story connects to your dream. A content note lets you choose whether to open a sensitive passage. The readings and citations work offline. Tapping a source opens the publisher’s site in another tab with `rel="noopener noreferrer"` and sends no dream, note or account data.

The [catalogue](apps/web/src/myths/Catalogue.ts) keeps all 14 original IDs and adds one for *Prometheus and the Fire*. Three readings are [under review](docs/v2-coverage.md#library). Their retellings are unavailable in the reader, but **My notes** still opens existing connections and drafts for those stories and their pairs. If a pair is no longer offered in Compare, you can reopen its saved note or unfinished draft from **My notes**.

**My notes**. One note per prompt, per story and per pair, for one dream, read and written through the [notes](apps/web/src/notes) code. Waking feelings are a fixed set of four and belong to waking alone; every other answer is words only. Text is limited to 4000 characters. A note is stored beside the dream’s other linked data as an item of kind `tags` with a `note:` id, encrypted on the device, synced with the journal, counted before **Clear this phone**, and removed when the dream is permanently deleted. A note edited on two devices is never overwritten: both versions wait for your choice in the section, and the Logbook marks the dream.

**Unsaved drafts** stay encrypted on this device. Both sections restore them after an offline restart. Somna writes after a short pause in typing and tries again when you leave the page. A sudden close or a storage failure can lose recent edits. Save a note to sync it. **Clear this phone** counts local drafts separately from unsynced changes and removes both.

## Background daytime reminders

Open **Trainer → Timing**. Background delivery starts off on every installation. On an eligible device, choose **Enable background reminders** and respond to the browser prompt. On iPhone, launch the [installed Home Screen app](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) first. The separate foreground notification control can be used without enrolling in push.

- Clear **Include in background reminders** to keep an individual plan in the app. Timers, Wake Back to Bed and bedtime-relative suggestions never enter the push schedule.
- The panel shows the next booked time and when bookings end. Open Somna online before that date and after changing time zones. Each booking contains at most 512 distinct times over the next eight days, capped by the session expiry. A browser subscription may end sooner. Background delivery is best effort.
- Pause, skip and removal take effect on this device while offline. Reconnect to update the server and book new times. **Turn off background reminders** removes the subscription and schedule. Sign-out, remote lock and account closure also stop delivery. Devices must reconnect to receive a remote lock.
- The server stores the encrypted subscription and times against the installation. It also indexes the next due time and expiry. The browser push service sees delivery metadata, including the endpoint and send time. An encrypted trigger contains a random channel and a timestamp. The service worker checks these against the current local schedule, rejects repeats and drops triggers 90 seconds old or older. The displayed text is **Somna · Time for a pause.**

### Server setup and release checks

The Bun API runs the scheduler. **Leave external delivery disabled until the EU/EEA review covers the whole provider route, including delivery metadata, logs, retention and operator access.** An origin allowlist enforces the operator’s selection. It cannot establish where a provider processes data.

| Server setting | Use |
| --- | --- |
| `SOMNA_PUSH_EEA_ORIGINS` | Leave unset for the default configuration. After review, supply a comma-separated list of exact HTTPS origins without trailing slashes. The [transport](apps/api/src/reminders/push.ts) also checks the provider and endpoint. Wildcards are rejected. |
| `SOMNA_PUSH_PRIVATE_KEY` | Keep one stable VAPID P-256 private key in server secret storage, encoded as 43 unpadded base64url characters. The API derives the public key. Rotation requires new browser enrollment. |
| `SOMNA_PUSH_SUBJECT` | Use a monitored `mailto:` contact for the application operator. |

Rebuild the client and restart the API after setup. An invalid configured key, contact or origin blocks startup. Use disposable accounts on an approved HTTPS deployment. On installed Android and iPhone, check the permission prompt, a reminder with the app closed, tapping the notification, expiry, offline opt-out and revoking a second installation. Check the [verification note](docs/v1-coverage.md#daytime-reminders-update) for what was exercised locally.

## Record, review and wipe

1. Select **Capture → Record voice**. Tap **Start recording** and allow microphone access. Add pinned feelings while speaking. This path records locally, even offline. Keep the page in front. Somna requests a screen wake lock where available and stops if the page becomes hidden. Check the draft if a call, storage error or interruption cuts a recording short. Only completed checkpoints can be recovered. The optional **Hold to record** preference keeps and syncs a complete take on release. Slide up for hands-free recording and use Stop to review a local draft. Tap recording remains available.
2. For a live preview, choose **Live transcription → Start live recording** instead. This grants permission for one take. The browser sends complete clips of roughly six seconds to the Somna server. **Turn off live text** stops sending and keeps the recording going. Loss of connectivity also stops sending. Missed speech and the final partial clip stay out of the preview. Check coverage in Review.
3. Tap **Stop**, listen, then **Keep recording**, leave a draft or discard. **Logbook → Awaiting review** lists both drafts and kept recordings. Keep starts automatic sync independently of voice analysis. Cloud audio stays until confirmation or discard by default. Discard removes the recording across your account when synced and skips Recently Deleted.
4. On a kept recording, choose **Transcribe** or **Detect tone** separately. Each action sends the whole saved audio to the Bun server with permission. You can remember each permission separately and forget it from Review. Offline requests wait while Review stays open. For a first suggestion with no unsaved edits, choose **Queue and leave** to keep a one-use request on this device across restarts. The Logbook shows pending requests and cancellation. The next foreground sync checks the account, recording revision, availability and deadline. An interrupted transmission needs a fresh action. Existing words are never overwritten by the queue.
5. Check the words. Auto mode detects English or Dutch and can switch languages at pauses. It can miss changes within a phrase. You can select one language and try again. Tone suggestions describe volume and pauses, can be withheld on unclear recordings, and need explicit confirmation after any edit.
6. **Review later** saves the review and queues it for sync. **Review & Wipe** shows the words, tags and approved suggestions that will remain. **Back to editing** retains the audio. **Save and wipe audio** commits the entry and removes local audio rows together. The app then removes and checks the recording key. If that step fails, retry key removal.

Keep Somna open and connected to send a confirmation or discard. On receipt, the server blocks playback, clears previous recording proposals and removes audio parts. Devices with offline copies can still play them until they reconnect and sync. If you keep and confirm while offline before any upload, only the approved entry and removal instruction need to sync. If an offline confirmation races a discard, the approved dream survives and the audio stays removed.

Choose **Keep as journal text** after editing a transcript to keep those words with your own notes. Editing alone keeps the existing deadline. Temporary suggestions have a separate 30-day limit starting at first analysis authorization. Personal notes and independent tags stay.

## Retention and deletion

Open **Settings → Retention & backups**. The account policy is visible offline. Reconnect for a preview and confirmation. A changed policy or affected entry can invalidate a preview. The preview includes totals, the first 12 deadlines in local time and warnings about losing the last synced content. Lengthening a window cannot restore expired material.

| Data | Default | Other choices and timing |
| --- | --- | --- |
| Unreviewed synced audio | Until confirmation or discard | 7, 30 or 90 elapsed days from the first complete, verified upload. Older verified uploads without a date use first observation on upgrade. The original stays on the recording device. Secondary devices remove downloads when they sync. |
| Approved transcript and tone | 30 days, cloud only | Choose 7, 30 or 90 days and **Cloud only** or **Everywhere** at review. The clock starts at first approval. Settings changes apply to new approvals by default. Choose **Include existing approvals** to preview and apply changes to unexpired suggestions too. Cloud-only expiry leaves private copies on devices that already hold them. |
| Deleted dream | 30 days | Open a saved dream and choose **Move to Recently Deleted**. In **Settings → Recently Deleted**, choose **Restore** or confirm permanent deletion. Sync before the deadline. Restore and permanent deletion refer to the specific deletion event. |
| Audio in server backups | Off | **Include audio** adds eligible verified recordings. Disabling it revokes access to the prior backup and preserves live audio. The per-device download setting is independent. |

Moving a dream removes it from the Logbook and Patterns. The recovery window never pauses a suggestion deadline. Purging removes its words, tags and versions from the live journal and leaves an identifier marking it as deleted. An entry that loses its last suggestion keeps a dated marker outside the Patterns count. The server checks deadlines on reads and once a minute while running. Open devices check local deadlines and catch up on resume. Offline actions reach other devices through sync.

## Backups and operator recovery

The Bun API refreshes one encrypted checkpoint per account after journal changes, completed audio uploads, policy changes and expiry. **Back up now** requests a fresh checkpoint of already synced data. **Verify backup** authenticates the journal inventory and checks every included audio part. A pending or blocked backup is unavailable for recovery. A newly started server checks for missing or pending checkpoints. The server combines pending backup requests per account and yields between pages and audio parts to let removals proceed. An active transaction or filesystem operation can still delay a request.

The default data directory is `.somna/`. Set `SOMNA_DATA_DIR` consistently for the API and recovery commands. Same-host recovery requires the following material.

- Keep the original account database `journal.db` with its committed pages, `auth-secret` or configured `BETTER_AUTH_SECRET`, the original `sync.key` or configured `SOMNA_SYNC_KEY`, `sync.check` and any `active-store.seal`.
- Keep encrypted checkpoints in `SOMNA_BACKUP_DIR` (default `backups/` under the data directory). These contain account-scoped journal rows and only eligible audio parts. Exclude the live audio database, its logs and raw storage snapshots from ordinary backups.
- Protect the current removal history and key records in `SOMNA_RECOVERY_DIR` (default `recovery/` under the data directory). Never roll these records back with an archive. Only the current generation can be recovered. Keep the two directories separate. Both default to this machine, so loss of this machine can destroy the journal and its recovery material together.

For a full recovery, stop writers first. Run from the repository root with the original environment. The destination must be a new path in an existing private directory, outside the two backup locations.

```sh
bun run recover verify
bun run recover stage /private/path/somna-restored
```

Staging creates a separate pair of databases for all accounts. It checks the latest removal records, applies due deletions and expiries, excludes unavailable audio, then seals the database files and write-ahead logs together. Leave these files untouched. A failed stage may leave an isolated quarantine directory. Never serve a partial restore. If verification fails or the live state changes, keep the current service isolated, resolve the missing evidence and stage again.

To switch over, start the API with the original account directory and the newly staged store. Keep this store path on subsequent starts.

```sh
SOMNA_STORE_DIR=/private/path/somna-restored bun run start
```

First use checks the staged files and current recovery evidence again. Devices fetch a fresh baseline before writing. The previous store stays on disk for the operator to secure. A lost recording without an eligible backup may be republished by its original device if it still has the audio and the retention policy allows it. A wiped or expired recording remains ineligible.

### Recovery after losing the host

For a fresh deployment, provision three separate, private, pre-existing directories outside the data directory. Configure `SOMNA_BACKUP_DIR` for encrypted generations, `SOMNA_RECOVERY_DIR` for the chain and active keys, and an absolute `SOMNA_WITNESS_DIR` for independent authenticated sequence and digest records. Keep all three off the application host and prevent joint rollback. Enforce that separation through storage controls. Paths alone cannot guarantee it. Legacy checkpoints have no independent record or account identity. Attaching an empty witness to an existing history is rejected.

Witness mode includes only the verified email and journal owner ID needed for access recovery in each encrypted generation. Keep the 32-byte sync master under separate custody. Use a secret manager to inject `SOMNA_SYNC_KEY` as 64 hex digits or a private cold directory containing only `sync.key`. A missing or rolled-back witness, an incomplete generation or a missing key blocks recovery. Never repair this by copying an old cursor over the current one.

1. Stop all writers. Mount the three current directories. Point `SOMNA_DATA_DIR` to the separate cold key directory, or supply the sync master through the environment.
2. Run `bun run recover host /private/new-root`. This requires a new destination. A failure leaves any partial files in a private sibling quarantine directory. Keep those files isolated. Investigate before retrying into a different destination.
3. Retain the three mounts. Set `SOMNA_DATA_DIR=/private/new-root` and `SOMNA_STORE_DIR=/private/new-root/store`. Supply the original sync master again and a fresh `BETTER_AUTH_SECRET`. Start the service. First boot checks the account files before opening them and validates journal and audio files before adoption.
4. Configure and verify mail delivery. A fresh password reset code is required. Names reset to Somna. Old passwords, cookies, device sessions, codes and processing jobs are excluded. Check journal access, backup exclusions and removal receipts from a clean installation before reopening service.

If a journal was between checkpoints at the time of failure, `recover verify` reports its opaque identifier as quarantined and exits with an incomplete result. Review the list before staging. To create a separate host with only the verified accounts, run `SOMNA_ALLOW_QUARANTINE=1 bun run recover host /private/new-root`. This omits the pending identities and their journals. Preserve their recovery evidence for investigation. Same-host staging requires every active account because it keeps the original sign-ins. Missing or inconsistent witness evidence, a changed inventory or a damaged checkpoint blocks activation.

The recoverable point is the most recent authenticated checkpoint per active journal. Unsynced work, accounts without a journal checkpoint and excluded audio are outside the archive. A pending removal prevents use of the older copy. No acceptable production loss interval or recovery time has been agreed. Record checkpoint age, staging time, time to verified access and any exceptions during each rehearsal.

On 18 December 2026 a second local rehearsal began with two accounts, each with a verified one-dream checkpoint. One generation was invalidated before replacement. The other account recovered to 10:32:39 UTC. Partial staging took 23 ms at 10:36:59 UTC. By 10:37:35 UTC a new browser profile had reset the password and read the dream. The interrupted account received no reset code. The writer was stopped at about 10:32:50 UTC, so the roughly five minutes offline include operator work. Missing witness evidence blocked recovery even with quarantine enabled.

A separate local synthetic rehearsal with separate directories staged one account and one dream in 19 ms after the original host directory was taken out of service. That time excludes restart, mail and operator actions. An older archive and authority presented together failed against the current witness. A modified account file failed before startup. A new password reset restored the journal without the opted-out, wiped recording. This exercise cannot establish physical storage independence or production timing.

## Where the data lives

- **Accounts** use Better Auth with email and password on a local Bun server. The server stores its Turso database and development session secret in `.somna/` by default. Override the directory with `SOMNA_DATA_DIR`. The development setup sends no email.
- **Journal entries** live in this browser’s origin-private storage. The database worker writes the entry, a save receipt and a pending operation together. Schema 6 encrypts local text, tags, review material, practice notes and outcomes, conflicts and save payloads using a non-exportable AES-GCM key per account in IndexedDB. Ownership, relationships, time, sizes, device preferences and scheduling metadata remain visible. A missing key blocks the affected copy. Check another device before clearing, then sign in again to recover synced data. This cannot recover unsent work. The migration checkpoints the write-ahead log. A pre-upgrade tag was still found in unused page space in a disposable copy. Use fresh browser profiles for trials. The server stores encrypted revision values, proposals and receipts in `dreams.db`. Account and entry identifiers, versions and transfer metadata remain visible to the server.
- **Reflection notes and connections** are items of the trainer collection in the same origin-private journal database. The database worker seals each note’s words, feelings and conflict sides with the same non-exportable AES-GCM key per account in IndexedDB as journal entries. The note’s id, its dream link and its times remain visible. They travel through the same sync path and server table as Trainer practice, encrypted under the server key described below.
- **Recordings** are checkpointed as AES-GCM encrypted BLOBs in the browser’s Turso database. Each take uses its own non-exportable key in IndexedDB. This protects the audio separately from the journal. People with access to the open browser profile can still play recordings. Removing audio and its key does not establish forensic erasure of device storage.
- **Audio sync** uses encrypted BLOBs in a separate server `audio.db`. Uploads up to 96 MiB use 256 KiB parts and resume with missing pieces. Somna checks the complete SHA-256 digest on upload. Downloads verify each part against its server digest, then recheck the complete transfer identity before playback. Incomplete transfers expire after 24 hours. An eligible original can start again. No audio enters a WebSocket notice or the service worker cache.
- **Server keys** are managed by the server, which can read the synchronized content. A development server generates `.somna/sync.key` on first use or accepts a persistent 64-hex-character `SOMNA_SYNC_KEY`. This is separate from `BETTER_AUTH_SECRET`. Keep that key safe across restarts. Losing it makes encrypted server data unreadable. The default development key lives alongside the databases.
- **Voice processing** runs on the same origin. Analysis accepts up to ten minutes and 24 MiB. The server runs up to two concurrent private Bun workers. They pipe audio to FFmpeg and use Whisper for transcription. A disconnected request, ended live grant or revoked session interrupts processing. A crashed worker can be replaced once after a fresh permission check. MP4 decoding can use [temporary seek storage](https://ffmpeg.org/ffmpeg-protocols.html#cache). There is no external speech provider in this build.
- **Live history** stores timing, receipt status and recording identifiers locally, independently of audio. No sound or words are in those receipts. Old receipts are pruned on the next live attempt after 30 days. The Somna server holds a short-lived, ordered transcription grant. A missing end receipt is shown as unconfirmed. This is separate from verifying removal on a hosted service.
- **Offline assets** belong to the service worker. The private API bypasses the static cache. Let the initial setup finish online before trying to reopen offline.

The server removes expired suggestions from synced results, stored versions, proposals and receipts. Database logs and filesystem remnants may persist. A successful wipe in the app does not prove forensic erasure or removal from an unreachable device.

### Evidence needed before hosted trials

The local preview uses fictional data. Location, deletion and recovery claims still need evidence from the chosen deployment. For each release, record the build revision, operator, date, supplier, processing location and the observed result for each row. Keep evidence private and use synthetic accounts.

| Surface | Evidence to collect | Current limit |
| --- | --- | --- |
| App, API, DNS, edge and failover | Deployment regions, request route, access-log fields and lifetimes, failover exercise | No host selected |
| Verification, password reset and support | Mail relay and retry destinations, redacted ticket example, recipient access list and expiry | Local development inbox only |
| Voice and temporary storage | Worker region, FFmpeg temporary volume and swap, interrupted-job cleanup, provider retention | Same-origin worker locally. File erasure unverified |
| Databases, checkpoints and keys | Operator access, key custody, removal receipts and a restore with an older snapshot | Independent production storage unverified |
| Diagnostics | Inspect public files and response headers. Check edge and server logs for synthetic canaries after sign-in, processing and deletion | Release build omits linked source maps. No hosted observations |

For support, share only the build revision, browser family and version, operation name and a coarse result code. Omit URLs, headers, bodies, identifiers, full error dumps, audio and screenshots of private screens. The preview has no automatic support upload.

## Project layout

| Area | Responsibility |
| --- | --- |
| `apps/web` | Effect UI pages, routes, install assets, account-scoped sync and theme bootstrap |
| `apps/web/src/notes` | Dream-linked notes, the Self-reflection section and the Jungian lens |
| `apps/web/src/myths` | The World Mythologies catalogue and section |
| `packages/ui` | Moonlight controls, theme rules, illustrations and icons |
| `packages/domain` | Shared validation of journal entries, recording state, practice, retention and sync |
| `apps/worker` | Private request-scoped server analysis workers, separate from the browser workers |
| `packages/audio/browser` | Foreground microphone capture, checkpoints, live tags and interruption handling |
| `packages/ai` | Server audio decoding, multilingual Whisper transcription and acoustic analysis |
| `packages/database/browser` | Turso WASM worker, write ownership, operation receipts and pending changes |
| `apps/api` and `packages/auth` | Bun HTTP and WebSocket server, journal merge and history, recording transfers and email/password sessions |
| `packages/database/server` | Kysely dialect, migrations and embedded account database |
| `apps/api/src/recovery` and `scripts/recover.ts` | Encrypted checkpoints, removal history, integrity checks and isolated recovery |
| `scripts` | Bun build, Turso worker assets and service worker generation |

## Scope of this build

This preview runs on one Bun host. Browser expiry checks use the last observed clock, elapsed time and server reconciliation. A clock change during an entirely unobserved offline interval can remain undetectable. Off-host provisioning, independent rollback protection, production key custody and evidence from unreachable devices remain open. Host-loss recovery requires explicitly configured witness mode. The hosted EU/EEA environment and email relay remain undecided. Self-reflection and World Mythologies passed [local verification in two Chrome Canary profiles](docs/v2-coverage.md). The editorial revisions are in place. Cultural consultation and final publication decisions remain open. The Android trial covered installation and the V2 checklist. Installed iPhone testing and wider checks for microphone interruptions, background behavior, accessibility and storage durability remain open.
