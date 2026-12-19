# Somna V1 coverage · 17 December 2026

**About 90% of the planned functionality is implemented in the local PWA.** Use this build with fictional data. It still needs an EU/EEA deployment review and supervised trials on Android and iPhone before anyone relies on it for a personal journal.

## Daytime reminders update

On 18 December 2026, the [background reminder path](../README.md#background-daytime-reminders) was exercised locally after the snapshot below. The original count remains dated to its original build.

- Two isolated Chrome Canary profiles shared a disposable account and kept independent schedules. The local Bun server used synthetic subscription keys and an intercepted provider request. The real service worker received simulated push events, including one with no Somna page open.
- Checks covered pause, skip, per-plan exclusions, offline opt-out and catch-up, repeated and late delivery, failure recovery, permission loss, subscription replacement, remote lock and sign-out. The closed-page reminder appeared once and reopening left no false missed cue.
- External delivery remains disabled by default. A synthetic notification click could not open a new window in Canary. A live provider, delivery metadata review, installed Android and iPhone trials and real notification taps remain open.

## How to read the estimate

This is an engineering estimate against the product capabilities in the revised PWA plan. I counted 52 of 57 outcomes with an integrated local path through commit `5d5b98d`. Each item separated by a bullet within a row counts once. The last column names the five outstanding outcomes. All seven exercises count individually because each has a different interaction and saved result.

The count gives each outcome the same weight. It says little about remaining effort or release risk. A single unresolved recovery issue can block release. The evidence below covers selected journeys. It does not certify every screen, walkthrough, supported phone or accessibility requirement. V2 interpretation, native development and integrated wake-up alarms are outside this count.

| Area | In place | Implemented outcomes | Still open |
| --- | ---: | --- | --- |
| [Installed app](../apps/web/src/install) | 4/5 | Installable shell • Offline readiness and repair • Adaptive opening and three themes • In-app and public help | Coordinated rollback across app, worker, data schema and queued edits |
| [Accounts](../apps/web/src/account) | 6/7 | Verified registration and sign-in • Password change • Forgotten password recovery • Device list, rename and remote lock • Offline access, sign-out and local clear • Permanent closure with device receipts | Delivery through a verified EU/EEA mail service |
| [Logbook](../apps/web/src/pages/LogbookPage.ts) | 5/5 | Keep a word or tag • Reopen and edit • Local search by word, tag or date • Create and pin tags • Rename, remove, restore and merge tags | — |
| [Capture and review](../apps/web/src/capture) | 6/6 | Tap, hold and hands-free modes • Live tagging • Dark foreground recording with wake lock where available • Interrupted local drafts • Deferred review and playback • Confirm and wipe or discard | — |
| [Voice assistance](../packages/ai) | 5/6 | Transcription in English and Dutch with switching at pauses • Optional live transcription • Confirmed acoustic observations • Separate permissions • Deferred requests and cancellation | Calibrated speech and acoustic quality for real speakers, including mixed speech within a phrase |
| [Connected journal](../apps/web/src/sync) | 5/5 | Encrypted local saves • Account-scoped sync and catch-up • Resumable audio transfer • Per-device downloads • Merge, conflict choice and history | — |
| [Retention and recovery](../apps/api/src/recovery) | 5/6 | Audio expiry with preview • Approved suggestion expiry and permanent personal edits • Trash, restore and purge • Encrypted journal backup with optional audio • Verified staged restoration with removal checks | Independent recovery after losing the host, with protected keys and current removal records |
| [Patterns](../apps/web/src/patterns) | 5/5 | Map and list • Tag combinations and exclusions • Timeline and period comparisons • Denominators and contributing entries • Practice comparisons within sleep sessions | — |
| [Interactive Trainer](../apps/web/src/trainer/Exercises.ts) | 7/7 | Dream Signs • Reality Testing • Prospective Memory • MILD • Wake Back to Bed • WILD • Dream Stabilisation | — |
| [Practice and timing](../apps/web/src/trainer) | 4/5 | Routines and optional questions • Continuous practice history • Automatic sleep grouping and manual corrections • Foreground cues, timers and Clock plans | Background daytime reminders with permission, delivery and revocation handling |

## What worked locally

The observations below come from hands-on walkthroughs with isolated Chrome Canary profiles on macOS, disposable accounts on a separate Bun server, synthetic speech and direct checks of temporary databases. The [local guide](../README.md) explains how to open the preview and read development verification codes.

| Journey | Observation |
| --- | --- |
| Verify and recover | Registration alone issued no session. Sign-in before verification was refused. Two simultaneous submissions of one code succeeded once, for both verification and reset. Password change kept the requesting session. Reset revoked all sessions. |
| Lock and clear | A remote lock stayed pending while a second profile was offline. The profile locked on reconnect. An interrupted local clear resumed on offline reload and removed the remaining key. A routine expired session still allowed a local edit that synced once after sign-in. |
| Delete an account | Across four installations, the initiating response was lost, one acknowledgement was held and a device was offline. The receipt showed three outstanding devices, then one, then completion. Old requests were refused. Registering the same address produced an empty journal. A pre-closure staged restore was rejected. |
| Merge and restore | Two offline edits to the same entry reached the merge editor. Both paragraphs and one shared title survived. History returned no revisions in trash. Restore from the other profile returned one entry and all nine revisions. Deleting the disposable account then left both local journal key stores empty. |
| Upgrade and recover | An unsent entry survived the schema 5 to 6 upgrade and synced once. A missing local journal key blocked reopening. Explicit local clear and sign-in recovered the five synced entries. A staged server restore retained independent practice and excluded purged answers. |
| Record and analyse | Releasing before microphone permission stopped the arriving stream. A queued request survived restart and sent once. Cancellation or a remote discard stopped it. Synthetic English and Dutch worked in both orders across a pause. Silence produced no suggestion. Confirming removed the recording key while preserving the journal key. |
| Patterns and practice | In the separate 25-dream example, Awe occurred in 6 of 10 dreams with Ocean and 3 of 15 without it. A practice at 04:15 counted once and qualified only the two later dreams. A session correction changed the comparison. All seven tools were exercised. An interrupted MILD rehearsal resumed in another profile. |
| Offline files and updates | The worker cached 32 static files and no API responses. Removing a cached database asset triggered repair. An update waited through recording. After the last window closed, the new shell reopened offline with the draft playable. |

## Conditions before wider use

1. **Protect older data.** Schema 6 encrypts current journal content. An old plaintext tag remained in unused database page space in a migrated sample. Use fresh profiles for trials. Resolve legacy storage handling and review recovery after interruption before migrating personal data. Key loss can destroy unsent work. Account deletion cannot confirm erasure on an unreachable device.
2. **Choose and verify the service environment.** Document EU/EEA processing, mail, voice jobs, logging, support access and retention. Exercise cancellation, expiry, provider failures and deletion with the actual services. Review access controls, rate limits and public privacy and support information.
3. **Prove recovery and upgrades.** Separate recovery records, keys and encrypted checkpoints from the live host. Rehearse host loss, rollback, migration failure and refusal of stale backups. Check queued edits and deletion receipts across supported versions.
4. **Run the phone trial.** On an installed Android PWA and iPhone Home Screen app, check recording interruptions, offline restarts, storage pressure, account switching, replacement devices and delayed cleanup. Measure bilingual accuracy, speed, battery use and memory. Check keyboard navigation, large text, screen readers and reduced motion.
5. **Record the results.** Reconcile remaining screens and flows with the planned journeys, including adverse cases. Log device, build, observed outcome and follow-up for each blocker. Revisit the primary PWA decision after those observations. Continue to use the phone Clock for wake-ups.
