import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Button, ChoiceGroup, Notice, Spinner } from "../../../../packages/ui/src/index.ts"
import {
  BackupStatus,
  defaultPolicy,
  PolicyChange as Policy,
  PolicyPreview,
  PolicyState,
  type BackupStatus as BackupState,
  type Policy as PolicySettings,
  type PolicyPreview as Preview
} from "../../../../packages/domain/src/retention.ts"
import { AppRoute } from "../routes.ts"
import { onReplicaChange } from "../sync/Session.ts"
import {
  aiRule,
  applyPolicy,
  audioRule,
  countOf,
  createBackup,
  loadBackup,
  loadSettings,
  localStamp,
  requestPreview,
  samePolicy,
  scopeName,
  verifyBackup
} from "./Shared.ts"

const Load = UiSchema.TaggedEnum({
  Loading: {},
  Failed: {},
  Ready: { settings: PolicyState, backup: Schema.NullOr(BackupStatus) }
})

const RetentionModel = Schema.Struct({
  load: Load,
  draft: Policy,
  preview: Schema.NullOr(PolicyPreview),
  busy: Schema.Boolean,
  failed: Schema.NullOr(Schema.Literals(["preview", "apply", "backup"])),
  applied: Schema.Boolean,
  /** The journal changed since the last preview: it must be made again before anything is applied. */
  stale: Schema.Boolean,
  attempt: Schema.Number
})

export const RetentionMessage = UiSchema.TaggedEnum({
  Loaded: { settings: PolicyState, backup: Schema.NullOr(BackupStatus) },
  LoadFailed: {},
  Refreshed: {},
  ClickedRetryLoad: {},
  PickedAudioDays: { value: Schema.Number },
  PickedAiDays: { value: Schema.Number },
  PickedAiScope: { value: Schema.String },
  PickedExisting: { value: Schema.Boolean },
  PickedBackupAudio: { value: Schema.Boolean },
  ClickedDiscardChanges: {},
  ClickedPreview: {},
  Previewed: { preview: PolicyPreview },
  PreviewFailed: {},
  ClickedApply: {},
  Applied: { settings: PolicyState },
  ApplyFailed: {},
  ClickedBackupNow: {},
  ClickedVerifyBackup: {},
  BackedUp: { backup: BackupStatus },
  BackupFailed: {}
})

/** Asks what a policy would change before anything is saved. */
class PreviewPolicy extends Command.Service<PreviewPolicy>()("somna/privacy/Preview", {
  args: { ownerId: Schema.String, policy: Policy },
  success: RetentionMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, policy }) =>
      requestPreview(ownerId, policy).pipe(
        Effect.match({
          onSuccess: (preview) => RetentionMessage.Previewed({ preview }),
          onFailure: () => RetentionMessage.PreviewFailed()
        })
      )
  }))
}

/** Saves exactly the previewed policy. A stale preview is refused and must be made again. */
class ApplyPolicy extends Command.Service<ApplyPolicy>()("somna/privacy/Apply", {
  args: { ownerId: Schema.String, preview: PolicyPreview },
  success: RetentionMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, preview }) =>
      applyPolicy(ownerId, preview).pipe(
        Effect.match({
          onSuccess: (settings) => RetentionMessage.Applied({ settings }),
          onFailure: () => RetentionMessage.ApplyFailed()
        })
      )
  }))
}

class RunBackup extends Command.Service<RunBackup>()("somna/privacy/Backup", {
  args: { ownerId: Schema.String, mode: Schema.Literals(["create", "verify"]) },
  success: RetentionMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, mode }) =>
      (mode === "create" ? createBackup(ownerId) : verifyBackup(ownerId)).pipe(
        Effect.match({
          onSuccess: (backup) => RetentionMessage.BackedUp({ backup }),
          onFailure: () => RetentionMessage.BackupFailed()
        })
      )
  }))
}

const audioOptions: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "0", label: "Until review" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" }
]
const aiOptions: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" }
]
const scopeOptions: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "cloud", label: "Cloud only" },
  { value: "all", label: "Everywhere" }
]
const backupOptions: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "off", label: "Off" },
  { value: "on", label: "Include audio" }
]

const describeBackup = (backup: BackupState): string => {
  switch (backup.state) {
    case "none":
      return "No backup yet. A backup is an encrypted snapshot of your journal."
    case "pending":
      return "Backup pending. No verified copy is available yet."
    case "blocked":
      return "Backup unavailable. The server could not verify the recovery data."
    default:
      return `${backup.verified ? "Verified backup" : "Backup"} from ${localStamp(backup.savedAt)} · ${countOf(backup.dreams, "dream", "dreams")}${backup.recordings > 0 ? ` · ${countOf(backup.recordings, "recording", "recordings")}` : ""}`
  }
}

type H = Html.H<typeof RetentionMessage.Type>

const row = (h: H, label: string, rule: string, counts: string, nextAt: number) =>
  h.div.class("pv-rule").children(
    h.div.class("pv-row").children(h.span.children(label), h.span.class("pv-row-value").children(rule)),
    h.div.class("pv-row").children(
      h.span.children(counts),
      nextAt > 0 && h.span.class("pv-row-value").children(`Next expiry ${localStamp(nextAt)}`)
    )
  )

const previewView = (h: H, preview: Preview) =>
  h.div.class("pv-preview").children(
    h.h4.class("pv-preview-title").children("What this changes"),
    h.p.class("settings-help").children(preview.policy.applyExisting
      ? "The new duration and scope will also apply to the existing approvals listed below, measured from first approval."
      : "Only future approvals use the new AI settings. Existing approvals keep their deadlines and scope."),
    row(
      h,
      "Cloud audio",
      audioRule(preview.policy.audioDays),
      `${countOf(preview.audioCount, "recording", "recordings")} in scope · ${countOf(preview.audioDue, "recording", "recordings")} past the new limit`,
      preview.nextAudioAt
    ),
    row(
      h,
      "AI defaults",
      `${aiRule(preview.policy.aiDays)}, ${scopeName(preview.policy.aiScope).toLowerCase()}`,
      `${countOf(preview.aiCount, "entry", "entries")} in scope · ${countOf(preview.aiDue, "entry", "entries")} past the new limit`,
      preview.nextAiAt
    ),
    h.div.class("pv-row").children(
      h.span.children("Audio in backups"),
      h.span.class("pv-row-value").children(preview.policy.backupAudio ? "Included" : "Not included")
    ),
    preview.impactCount > 0 && h.h4.class("pv-preview-title").children(
      preview.impactCount > preview.impacts.length ? `First ${preview.impacts.length} of ${preview.impactCount} deadlines` : "Affected entries"
    ),
    preview.impacts.map(item => h.div.class("pv-rule").children(
      h.p.class("settings-help").children(localStamp(item.createdAt), " · ",
        item.kind === "audio" ? "Cloud audio" : item.kind === "cloud" ? "AI · Cloud only" : "AI · Everywhere"),
      h.p.class("pv-meta").children(item.due ? "Removed on apply" : "Expires " + localStamp(item.expiresAt)),
      item.lastField && h.p.class("settings-help").children(item.kind === "cloud"
        ? "Only devices that already have a copy will keep these words."
        : "No personal words or tags will remain. Only the date will be listed."),
      item.id && item.kind !== "audio" && h.a.class("quiet-link").attr("href", AppRoute.Dream.href({ params: { id: item.id } })).children("Open this dream to keep edited wording or add a note before applying")
    )),
    preview.audioDue > 0 && h.p.class("settings-help").children(
      "Check the original device first. If it’s lost, you could lose the last playable copy."
    ),
    preview.lastFieldsDue > 0 && h.p.class("settings-help").children(
      countOf(preview.lastFieldsDue, "dream will lose its last synced content.", "dreams will lose their last synced content.")
    ),
    (preview.audioDue > 0 || preview.aiDue > 0) &&
      Notice(h, {
        tone: "error",
        alert: true,
        children: [
          "Applying this change immediately removes the copies past the new limits. This cannot be undone."
        ]
      })
  )

/**
 * Retention and backups for the whole account, as a Settings block. Nothing
 * is saved without a preview of what it changes, and then an explicit apply.
 */
export const Retention = Html.component({
  name: "Retention",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: RetentionModel,
  message: RetentionMessage,
  restore: false
}).make({
  init: () => ({ load: Load.Loading(), draft: defaultPolicy, preview: null, busy: false, failed: null, applied: false, stale: false, attempt: 0 }),
  update: {
    // A draft the person is still changing survives a refresh; otherwise it follows the account.
    Loaded: ($, { settings, backup }) => {
      const editing = $.model.load._tag === "Ready" && !$.model.applied &&
        !samePolicy($.model.draft, $.model.load.settings.policy)
      return { ...$.model, load: Load.Ready({ settings, backup }), draft: editing ? $.model.draft : settings.policy }
    },
    LoadFailed: ($) => ({ ...$.model, load: Load.Failed() }),
    // Another phone may have shortened the policy: read it again before offering anything.
    // The journal changing here or elsewhere also undoes a preview: its counts and deadlines
    // may no longer hold, so nothing is applied from it.
    Refreshed: ($) =>
      $.model.preview === null
        ? $.evolve({ attempt: (attempt) => attempt + 1 })
        : $.evolve({ attempt: (attempt) => attempt + 1, preview: null, stale: true }),
    ClickedRetryLoad: ($) => ({ ...$.model, load: Load.Loading(), attempt: $.model.attempt + 1 }),
    PickedAudioDays: ($, { value }) => ({
      ...$.model,
      draft: { ...$.model.draft, audioDays: value as PolicySettings["audioDays"] },
      preview: null,
      failed: null,
      applied: false,
      stale: false
    }),
    PickedAiDays: ($, { value }) => ({
      ...$.model,
      draft: { ...$.model.draft, aiDays: value as PolicySettings["aiDays"] },
      preview: null,
      failed: null,
      applied: false,
      stale: false
    }),
    PickedAiScope: ($, { value }) => ({
      ...$.model,
      draft: { ...$.model.draft, aiScope: value as PolicySettings["aiScope"] },
      preview: null,
      failed: null,
      applied: false,
      stale: false
    }),
    PickedExisting: ($, { value }) => ({ ...$.model, draft: { ...$.model.draft, applyExisting: value }, preview: null, failed: null, applied: false }),
    PickedBackupAudio: ($, { value }) => ({
      ...$.model,
      draft: { ...$.model.draft, backupAudio: value },
      preview: null,
      failed: null,
      applied: false,
      stale: false
    }),
    ClickedDiscardChanges: ($) =>
      $.model.load._tag !== "Ready"
        ? $.model
        : { ...$.model, draft: $.model.load.settings.policy, preview: null, failed: null, applied: false, stale: false },
    ClickedPreview: ($) =>
      $.model.load._tag !== "Ready" || $.model.busy
        ? $.model
        : $.evolve({ busy: true, failed: null }).run(PreviewPolicy.make({ ownerId: $.props.ownerId, policy: $.model.draft })),
    Previewed: ($, { preview }) => $.evolve({ preview, busy: false, stale: false }),
    PreviewFailed: ($) => $.evolve({ busy: false, failed: "preview", preview: null, stale: false }),
    // Only the exact previewed policy can be applied.
    ClickedApply: ($) => {
      const preview = $.model.preview
      if (preview === null || $.model.busy || !samePolicy(preview.policy, $.model.draft)) return $.model
      return $.evolve({ busy: true, failed: null }).run(ApplyPolicy.make({ ownerId: $.props.ownerId, preview }))
    },
    Applied: ($, { settings }) =>
      $.model.load._tag === "Ready"
        ? {
            ...$.model,
            load: Load.Ready({ settings, backup: $.model.load.backup }),
            draft: settings.policy,
            preview: null,
            busy: false,
            failed: null,
            applied: true,
            stale: false,
            // Audio may have joined or left the backup: read its state again.
            attempt: $.model.attempt + 1
          }
        : { ...$.model, draft: settings.policy, preview: null, busy: false, failed: null, applied: true, stale: false },
    // Stale or refused: nothing was saved, and the change must be previewed again.
    ApplyFailed: ($) => $.evolve({ busy: false, failed: "apply", preview: null, stale: false }),
    ClickedBackupNow: ($) =>
      $.model.busy || $.model.load._tag !== "Ready"
        ? $.model
        : $.evolve({ busy: true, failed: null }).run(RunBackup.make({ ownerId: $.props.ownerId, mode: "create" })),
    ClickedVerifyBackup: ($) =>
      $.model.busy || $.model.load._tag !== "Ready"
        ? $.model
        : $.evolve({ busy: true, failed: null }).run(RunBackup.make({ ownerId: $.props.ownerId, mode: "verify" })),
    BackedUp: ($, { backup }) =>
      $.model.load._tag === "Ready"
        ? { ...$.model, load: Load.Ready({ settings: $.model.load.settings, backup }), busy: false, failed: null }
        : { ...$.model, busy: false },
    BackupFailed: ($) => $.evolve({ busy: false, failed: "backup" })
  },
  subscriptions: ({ props, model }) => [
    // Read on arrival and again whenever asked: after an apply, or a change from another phone.
    Subscription.make("privacy-load", [props.ownerId, model.attempt] as const, ([owner]) =>
      Stream.fromEffect(
        Effect.all([loadSettings(owner), loadBackup(owner)], { concurrency: 2 }).pipe(
          Effect.match({
            onFailure: () => RetentionMessage.LoadFailed(),
            onSuccess: ([settings, backup]) => RetentionMessage.Loaded({ settings, backup })
          })
        )
      )),
    HtmlSubscription.onConnectivity(() => RetentionMessage.Refreshed()),
    onReplicaChange(props.ownerId, null, RetentionMessage.Refreshed())
  ],
  view: (h, model) => {
    const load = model.load
    const draft = model.draft
    const ready = load._tag === "Ready"
    const dirty = ready && !samePolicy(draft, load.settings.policy)
    const preview = model.preview !== null && samePolicy(model.preview.policy, draft) ? model.preview : null
    const due = preview !== null && (preview.audioDue > 0 || preview.aiDue > 0)
    return h.section.class("settings-group", "pv-retention").attr("aria-live", "polite").children(
      h.h2.class("settings-title").children("Retention & backups"),
      load._tag === "Loading" && h.p.class("settings-help").attr("role", "status").children(Spinner(h), "Reading your settings…"),
      load._tag === "Failed" && h.div.class("pv-actions").children(
        Notice(h, {
          tone: "error",
          children: ["Couldn't read your retention settings. Connect to the internet and try again. Your current policy still applies."]
        }),
        Button(h, { variant: "tonal", size: "sm", onPress: RetentionMessage.ClickedRetryLoad() }).children("Try again")
      ),
      ready && h.div.class("pv-body").children(
        h.p.class("settings-help").children(load.backup === null
          ? "Showing the last available settings. Reconnect to check backups and apply changes."
          : "These settings apply across your account. Preview changes before saving."),
        h.h3.class("pv-heading").children("Cloud audio"),
        h.p.class("settings-help").children(
          "The timer starts when the full recording first syncs. After expiry, other devices remove downloads when they sync. The original stays on the recording device until you confirm or discard."
        ),
        ChoiceGroup(h, {
          key: "audio-days",
          value: String(draft.audioDays),
          items: audioOptions,
          label: "Keep cloud audio for",
          onPicked: (value) => RetentionMessage.PickedAudioDays({ value: Number(value) })
        }),
        h.h3.class("pv-heading").children("Approved AI text"),
        h.p.class("settings-help").children(
          "Editing keeps the original approval date. Choose whether to change existing approvals too. Expired suggestions cannot be recovered."
        ),
        ChoiceGroup(h, {
          key: "ai-days",
          value: String(draft.aiDays),
          items: aiOptions,
          label: "Keep approved AI text for",
          onPicked: (value) => RetentionMessage.PickedAiDays({ value: Number(value) })
        }),
        ChoiceGroup(h, {
          key: "ai-scope",
          value: draft.aiScope,
          items: scopeOptions,
          label: "Where approved AI text expires",
          onPicked: (value) => RetentionMessage.PickedAiScope({ value })
        }),
        h.p.class("settings-help").children(draft.aiScope === "cloud"
          ? "Cloud only keeps existing device copies private after expiry. They won’t sync again."
          : "Everywhere removes suggestions from the server and each device. Personal notes and tags stay."),
        ChoiceGroup(h, {
          key: "ai-existing", label: "Apply AI settings to",
          items: [{ value: "future", label: "New approvals only" }, { value: "all", label: "Include existing approvals" }],
          value: draft.applyExisting ? "all" : "future",
          onPicked: value => RetentionMessage.PickedExisting({ value: value === "all" })
        }),
        h.h3.class("pv-heading").children("Audio in backups"),
        h.p.class("settings-help").children(
          "Somna automatically backs up your synced journal. Including unreviewed audio is optional. Turning it off revokes access to backed-up audio and leaves your live recordings alone."
        ),
        ChoiceGroup(h, {
          key: "backup-audio",
          value: draft.backupAudio ? "on" : "off",
          items: backupOptions,
          label: "Audio in backups",
          onPicked: (value) => RetentionMessage.PickedBackupAudio({ value: value === "on" })
        }),
        model.stale && dirty && Notice(h, {
          tone: "info",
          children: ["The journal changed since the last preview. Preview the changes again before applying them."]
        }),
        dirty && preview === null && h.div.class("pv-actions").children(
          Button(h, { variant: "primary", size: "sm", disabled: model.busy || load.backup === null, onPress: RetentionMessage.ClickedPreview() }).children("Preview changes"),
          Button(h, { variant: "ghost", size: "sm", disabled: model.busy, onPress: RetentionMessage.ClickedDiscardChanges() }).children("Discard changes")
        ),
        preview !== null && previewView(h, preview),
        preview !== null && h.div.class("pv-actions").children(
          Button(h, {
            variant: due ? "danger" : "primary",
            size: "sm",
            disabled: model.busy || load.backup === null,
            onPress: RetentionMessage.ClickedApply()
          }).children(due ? "Apply and remove expired copies" : "Apply"),
          Button(h, { variant: "ghost", size: "sm", disabled: model.busy, onPress: RetentionMessage.ClickedDiscardChanges() }).children("Cancel")
        ),
        model.applied && !dirty && h.p.class("status-row").attr("role", "status").children(h.span.class("dot"), "Policy saved."),
        model.failed === "preview" && Notice(h, {
          tone: "error",
          children: ["Couldn't preview these changes. Connect to the internet and try again."]
        }),
        model.failed === "apply" && Notice(h, {
          tone: "error",
          children: ["Couldn’t confirm the change. Check the current settings and preview again."]
        }),
        model.failed === "backup" && Notice(h, {
          tone: "error",
          children: ["The backup couldn't be made or verified. Connect to the internet and try again."]
        }),
        h.h3.class("pv-heading").children("Encrypted journal backup"),
        h.p.class("settings-help").children("Only synced data is included. Restoring this backup needs a server operator. For individual dreams, use Recently Deleted."),
        load.backup !== null && h.p.class("settings-help").children(describeBackup(load.backup)),
        load.backup === null
          ? Button(h, { variant: "tonal", size: "sm", onPress: RetentionMessage.Refreshed() }).children("Refresh backup status")
          : h.div.class("pv-actions").children(
          Button(h, { variant: "tonal", size: "sm", disabled: model.busy, onPress: RetentionMessage.ClickedBackupNow() }).children("Back up now"),
          Button(h, { variant: "ghost", size: "sm", disabled: model.busy, onPress: RetentionMessage.ClickedVerifyBackup() }).children("Verify backup")
        )
      )
    )
  }
}).pipe(Component.provide(Layer.mergeAll(PreviewPolicy.layer, ApplyPolicy.layer, RunBackup.layer)))
