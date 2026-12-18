import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, Notice, TagGroup, TextArea } from "../../../../packages/ui/src/index.ts"
import {
  ApprovalDecision,
  DownloadPolicy,
  SyncStatus,
  type DownloadPolicy as DownloadPolicyName,
  type SyncRecord,
  type SyncValue
} from "../../../../packages/domain/src/sync.ts"
import { DREAM_LIMITS, normalizeTags } from "../../../../packages/domain/src/dream.ts"
import { AppRoute } from "../routes.ts"
import {
  countConflicts,
  DecideApproval,
  DownloadMedia,
  EvictMedia,
  describeDetail,
  describeMedia,
  describePhase,
  formatBytes,
  formatWhen,
  kindOf,
  syncCommandLayers,
  syncStates,
  tagsOf,
  textOf,
  valueOf,
  ResolveSync,
  RetrySync,
  SetDownloadPolicy,
  withoutResurrecting
} from "./Shared.ts"

// The commands need only their arguments here; naming them keeps each update short.
const Retry = (ownerId: string) => RetrySync.make({ ownerId })
const Policy = (ownerId: string, policy: DownloadPolicyName) => SetDownloadPolicy.make({ ownerId, policy })
const Download = (ownerId: string, id: string) => DownloadMedia.make({ ownerId, id })
const Evict = (ownerId: string, id: string) => EvictMedia.make({ ownerId, id })
const Resolve = (ownerId: string, record: SyncRecord, version: number, value: SyncValue) =>
  ResolveSync.make({ ownerId, id: record.id, version, value })

const Combined = Schema.Struct({
  id: Schema.String,
  version: Schema.Number,
  /** What was compared when the editor opened. A change to either side invalidates the draft. */
  mark: Schema.String,
  text: Schema.String,
  tags: Schema.Array(Schema.String)
})

/** The versions a choice is made against, as one comparable value. */
const markOf = (record: SyncRecord): string => JSON.stringify([record.version, ...[record, ...record.conflicts].map(v => [textOf(v), [...tagsOf(v)].sort()])])

const SyncPanelModel = Schema.Struct({
  status: Schema.NullOr(SyncStatus),
  combined: Schema.NullOr(Combined)
})

export const SyncPanelMessage = UiSchema.TaggedEnum({
  Changed: { state: SyncStatus },
  DecidedApproval: { shown: ApprovalDecision, useCurrent: Schema.Boolean },
  ClickedRetry: {},
  PickedPolicy: { policy: DownloadPolicy },
  ClickedDownload: { id: Schema.String },
  ClickedRemoveCopy: { id: Schema.String },
  ClickedKeepCurrent: { id: Schema.String },
  ClickedUseAlternative: { id: Schema.String, index: Schema.Number },
  ClickedCombine: { id: Schema.String },
  UpdatedCombinedText: { text: Schema.String },
  ToggledCombinedTags: { value: Schema.Array(Schema.String) },
  ClickedSaveCombined: {},
  CancelledCombine: {}
})

const policyItems: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "manual", label: "Manual" },
  { value: "recent", label: "Last 7 days" },
  { value: "all", label: "Everything" }
]

const isWaiting = (status: SyncStatus | null, record: SyncRecord) =>
  record.version !== 0 && !!status?.pendingIds?.includes(record.id)

const conflictIn = (status: SyncStatus | null, id: string): SyncRecord | null =>
  status === null ? null : (status.conflicts.find((record) => record.id === id) ?? null)

/** Every tag seen in a conflict, so a combined version can keep any of them. */
const unionTags = (record: SyncRecord): ReadonlyArray<string> =>
  normalizeTags([record, ...record.conflicts].flatMap((value) => [...tagsOf(value)]))

/** Bring the conflicting words into the editor together. Avoid repeating a
 * shared opening, while retaining repeated paragraphs within a single draft.
 * Suggestions keep their own approval and expiry, outside the notes. */
const combinedText = (record: SyncRecord) => {
  const versions = [...new Set([record, ...record.conflicts].map(v => textOf(v).trim()).filter(Boolean))]
  const first = versions[0] ?? ""
  const opening = first.split("\n\n")[0]
  return [first, ...versions.slice(1).map(text =>
    text.startsWith(opening + "\n\n") ? text.slice(opening.length).trim() : text
  )].filter(Boolean).join("\n\n")
}

/** The combined version, written onto the current value. A wipe is preserved; a recording never returns after one. */
const combinedValue = (record: SyncRecord, text: string, tags: ReadonlyArray<string>): SyncValue => {
  const base = valueOf(record)
  if (record.dream !== null) return { ...base, dream: { ...record.dream, text, tags: [...tags] } }
  if (record.recording !== null) return { ...base, recording: { ...record.recording, notes: text, tags: [...tags] } }
  return base
}

const combineError = (combined: typeof Combined.Type, record: SyncRecord) => {
  if (combined.version !== record.version || combined.mark !== markOf(record)) {
    return "This entry changed while you were combining. Copy any words you want to keep, then cancel and compare again."
  }
  if (combined.tags.length > DREAM_LIMITS.maxTags) return `Choose up to ${DREAM_LIMITS.maxTags} tags.`
  if (combined.text.length > DREAM_LIMITS.textMaxLength) return `Shorten the text to ${DREAM_LIMITS.textMaxLength} characters.`
  if (!combined.text.trim() && !combined.tags.length) return "Write something or choose a tag before saving."
  return null
}

/** Differences can be in the last paragraph or only in the tone approval. */
const side = (h: Html.H<typeof SyncPanelMessage.Type>, title: string, value: SyncValue) => {
  const text = textOf(value)
  const tags = tagsOf(value)
  const voice = value.dream?.voice ?? value.recording
  return h.div.class("sy-side").children(
    h.h4.class("sy-side-title").children(title),
    h.p.class("sy-side-text").children(text.trim() || "No personal notes in this version."),
    !!voice?.transcript && h.p.class("sy-side-text").children("Transcript · ", voice.transcript),
    !!voice?.tone && h.p.class("settings-help").children(
      value.recording && !value.recording.toneApproved ? "Suggested tone · " : "Approved tone · ", voice.tone),
    tags.length > 0 && h.div.class("sy-side-tags").children(tags.map((tag) => h.span.class("mn-tag").children(tag)))
  )
}

const backupText = {
  none: "No active backup.",
  pending: "Replacement pending. Prior backup blocked.",
  blocked: "Backup status unavailable.",
  excluded: "Audio absent from the current backup.",
  included: "Audio still listed in the active backup. Check backup settings."
}
const jobText = {
  reserved: "Reserved. Dispatch pending.",
  not_sent: "Not sent to the processor.",
  dispatched: "Sent. Work may still be running.",
  uncertain: "Possibly sent. Completion unconfirmed.",
  completed: "Processing completed. No separate deletion receipt."
}

const receiptTime = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

// The title and receipt survive removal of the underlying recording. Never
// infer that an offline device caught up from a successful server response.
function removalHistory(h: Html.H<typeof SyncPanelMessage.Type>, state: SyncStatus) {
  const reports = new Map(state.reports.map(r => [r.id, r]))
  return h.div.children(
    h.h3.class("sy-heading").children("Audio removal receipts"),
    h.p.class("settings-help").children("Each device reports for itself. Unconfirmed devices may still have a copy."),
    state.wipes.map(w => {
      const report = reports.get(w.id)
      const jobs = report?.jobs ?? []
      return h.details.key(w.id).class("sy-version").children(
        h.summary.class("sy-version-summary").children(
          h.span.class("sy-version-time").children(w.recordedAt ? receiptTime(w.recordedAt) : "Recording", " · ", w.id.slice(0, 8)),
          h.span.class("sy-version-title").children(w.local ? "Removed here" : "Local removal unconfirmed")
        ),
        h.div.class("sy-version-body").children(
          h.p.class("settings-help").children(w.local ? "This device confirmed the audio and its key are gone."
            : "This device has not verified removal of both the audio and its key."),
          !report && h.p.class("settings-help").children(w.pending
            ? "Waiting for delivery confirmation. Server playback and other copies are unconfirmed."
            : "Server, devices, processors and backup status unavailable. Check again after sync."),
          report && h.div.children(
            h.p.class("settings-help").children("Checked ", receiptTime(report.checkedAt), " · Server received the wipe. Playback blocked. ",
              report.server === "removed" ? "Server audio removal confirmed."
                : report.server === "failed" ? "Server audio cleanup failed. Only remaining audio will retry on sync."
                : "Server storage removal unconfirmed."),
            report.devices.length === 0 && h.p.class("settings-help").children("No registered device receipts."),
            report.devices.map(d => h.p.class("settings-help").children(d.label, d.current ? " (this device)" : d.active ? "" : " (revoked)",
              " · ", d.confirmedAt ? "Removal confirmed " + receiptTime(d.confirmedAt) : "Removal unconfirmed")),
            h.p.class("settings-help").children("Backup · ", backupText[report.backup]),
            jobs.length === 0 && h.p.class("settings-help").children(report.requested
              ? "Processing · Requested. Outcome evidence expired or unavailable."
              : "Processing · No request registered for this recording."),
            jobs.map(j => h.p.class("settings-help").children(
              j.purpose === "tone" ? "Vocal tone" : "Transcription", " · ", j.recipient, " · ", j.withdrawn_at ? "Withdrawal requested. " : "", jobText[j.phase],
              " Evidence expires ", receiptTime(j.expires_at), "."))
          )
        )
      )
    })
  )
}

/**
 * Sync for one account on this phone, as a Settings block: where it stands,
 * what is waiting, which recordings this phone keeps, and the changes that
 * need a decision. It claims only what the runtime reports.
 */
export const SyncPanel = Html.component({
  name: "SyncPanel",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: SyncPanelModel,
  message: SyncPanelMessage,
  restore: false
}).make({
  init: () => ({ status: null, combined: null }),
  update: {
    DecidedApproval: ($, { shown, useCurrent }) => $.run(DecideApproval.make({ owner: $.props.ownerId, shown, useCurrent })),
    Changed: ($, { state }) => $.evolve({ status: state }),
    ClickedRetry: ($) => $.run(Retry($.props.ownerId)),
    PickedPolicy: ($, { policy }) => $.run(Policy($.props.ownerId, policy)),
    ClickedDownload: ($, { id }) => $.run(Download($.props.ownerId, id)),
    ClickedRemoveCopy: ($, { id }) => $.run(Evict($.props.ownerId, id)),
    ClickedKeepCurrent: ($, { id }) => {
      const record = conflictIn($.model.status, id)
      return record === null || isWaiting($.model.status, record) ? $.model : $.evolve({ combined: null }).run(Resolve($.props.ownerId, record, record.version, valueOf(record)))
    },
    ClickedUseAlternative: ($, { id, index }) => {
      const record = conflictIn($.model.status, id)
      const alternative = record?.conflicts[index]
      if (record === null || isWaiting($.model.status, record) || alternative === undefined) return $.model
      return $.evolve({ combined: null }).run(
        Resolve($.props.ownerId, record, record.version, withoutResurrecting(alternative, record.wiped || alternative.wiped))
      )
    },
    ClickedCombine: ($, { id }) => {
      const record = conflictIn($.model.status, id)
      return record === null || isWaiting($.model.status, record)
        ? $.model
        : $.set({ ...$.model, combined: { id, version: record.version, mark: markOf(record), text: combinedText(record), tags: [...unionTags(record)] } })
    },
    UpdatedCombinedText: ($, { text }) =>
      $.model.combined === null ? $.model : { ...$.model, combined: { ...$.model.combined, text } },
    ToggledCombinedTags: ($, { value }) =>
      $.model.combined === null ? $.model : { ...$.model, combined: { ...$.model.combined, tags: value } },
    ClickedSaveCombined: ($) => {
      const combined = $.model.combined
      const record = conflictIn($.model.status, combined?.id ?? "")
      if (combined === null || record === null || isWaiting($.model.status, record) || combineError(combined, record)) return $.model
      return $.set({ ...$.model, combined: null }).run(
        Resolve($.props.ownerId, record, record.version, combinedValue(record, combined.text.trim(), normalizeTags(combined.tags)))
      )
    },
    CancelledCombine: ($) => ({ ...$.model, combined: null })
  },
  subscriptions: ({ props }) => [syncStates(props.ownerId, (state) => {
    const now = Date.now()
    const reports = state.reports.map(report => ({
      ...report, jobs: report.jobs.filter(job => job.expires_at > now)
    }))
    return SyncPanelMessage.Changed({ state: { ...state, reports } })
  })],
  view: (h, model) => {
    const status = model.status
    const phase = status === null ? { tone: "wait" as const, text: "Checking sync…" } : describePhase(status)
    const conflicts = status?.conflicts ?? []
    const media = status?.media ?? []
    const combined = model.combined
    return h.section.class("settings-group", "sy-panel").attr("aria-live", "polite").children(
      h.h2.class("settings-title").children("Sync"),
      h.p.class("status-row", phase.tone !== "ok" && "is-offline").children(h.span.class("dot"), phase.text),
      status !== null && h.p.class("settings-help").children(describeDetail(status)),
      status?.phase === "auth" && h.a.class("mn-btn mn-btn-tonal mn-btn-md").attr("href", AppRoute.SignIn.href()).children("Sign in"),
      status !== null && status.phase !== "current" && status.phase !== "auth" && h.div.class("settings-row").children(
        Button(h, {
          variant: "tonal",
          size: "sm",
          disabled: status.phase === "checking",
          onPress: SyncPanelMessage.ClickedRetry()
        }).children("Retry")
      ),
      status && status.wipes.length > 0 && removalHistory(h, status),
      h.h3.class("sy-heading").children("Offline recordings"),
      h.p.class("settings-help").children(
        "Choose what downloads to this device. Recent covers the last seven days. Removing a download keeps the original."
      ),
      ChoiceGroup(h, {
        key: "policy",
        value: status?.policy ?? "manual",
        items: policyItems,
        label: "Automatic download",
        onPicked: (value) => SyncPanelMessage.PickedPolicy({ policy: value as DownloadPolicyName })
      }),
      media.length > 0 && h.ul.class("sy-media").attr("aria-label", "Recordings").children(
        media.map((item) => {
          const view = describeMedia(item, status?.transferring ?? "")
          return h.li.key(item.id).class("sy-media-row").children(
            h.div.class("sy-media-text").children(
              h.span.class("sy-media-time").children(formatWhen(item.createdAt)),
              h.span.class("sy-media-size").children(formatBytes(item.bytes)),
              h.span.class("sy-media-state").children(view.text)
            ),
            (view.canDownload || view.canRemove) && h.div.class("sy-media-actions").children(
              view.canDownload && Button(h, { variant: "tonal", size: "sm", onPress: SyncPanelMessage.ClickedDownload({ id: item.id }) }).children(item.received === undefined ? "Download" : "Resume download"),
              view.canRemove && Button(h, { variant: "quiet", size: "sm", onPress: SyncPanelMessage.ClickedRemoveCopy({ id: item.id }) }).children("Remove this copy")
            )
          )
        })
      ),
      status?.decisions?.map(shown => {
        const describe = (days: number, scope: string) => {
          const until = new Date(shown.approvedAt + days * 86_400_000).toLocaleString("en-GB")
          return days + " days · " + (scope === "all" ? "everywhere" : "cloud only") + " · " + until
        }
        return h.article.class("sy-conflict").key("policy-" + shown.id).children(
          h.h3.class("sy-heading").children("Choose how long to keep this approval"),
          h.p.class("settings-help").children("Dream from ", new Date(shown.createdAt).toLocaleString("en-GB"),
            ". Your defaults changed while this approval was offline. The entry stays here until you choose. Audio removal syncs separately."),
          h.p.class("settings-help").children("At approval · ", describe(shown.days, shown.scope)),
          h.p.class("settings-help").children("With new defaults · ", describe(shown.nextDays, shown.nextScope)),
          h.p.class("settings-help").children("The original approval date stays fixed. A deadline that has passed takes effect immediately."),
          Button(h, { variant: "tonal", onPress: SyncPanelMessage.DecidedApproval({ shown, useCurrent: true }) }).children("Use new defaults"),
          Button(h, { variant: "ghost", onPress: SyncPanelMessage.DecidedApproval({ shown, useCurrent: false }) }).children("Keep this entry’s earlier rule")
        )
      }) ?? [],
      conflicts.length > 0 && h.h3.class("sy-heading").children(countConflicts(conflicts.length)),
      conflicts.some(record => record.version > 0) && h.p.class("settings-help").children(
        "Two devices changed the same entry. Choose which words to keep, or combine them."
      ),
      status?.phase === "failed" && status.message.startsWith("This item changed") && h.p.class("settings-help").attr("role", "status").children(
        "Nothing was overwritten. Your latest edit is still on this phone. Retry to compare the newest version before choosing."
      ),
      conflicts.map((record) => {
        if (record.version === 0) return h.article.key(record.id).class("sy-conflict").children(
          side(h, "Only on this phone", valueOf(record)),
          h.p.class("settings-help").children(
            "This item was absent from the restored journal. It stays here until you choose to sync it.",
            record.recording ? " Syncing also sends any local recording." : ""
          ),
          Button(h, { variant: "tonal", size: "sm", onPress: SyncPanelMessage.ClickedKeepCurrent({ id: record.id }) })
            .children("Sync this version")
        )
        const waiting = isWaiting(status, record)
        const open = combined !== null && combined.id === record.id
        const issue = open ? combineError(combined, record) : null
        const kind = kindOf(valueOf(record))
        return h.article.key(record.id).class("sy-conflict").children(
          h.p.class("sy-conflict-kind").children(kind === "dream" ? "Dream" : "Recording notes"),
          waiting && h.p.class("settings-help").attr("role", "status").children(
            "A newer edit is saved on this device. Sync it first, then compare the updated versions before choosing."
          ),
          side(h, waiting ? "Last synced" : "Current", valueOf(record)),
          record.conflicts.map((alternative, index) => side(h, waiting && index === 0 ? "Waiting to sync" : `Alternative ${index + 1}`, alternative)),
          h.div.class("sy-media-actions").children(
            Button(h, { variant: "tonal", size: "sm", disabled: open || waiting, onPress: SyncPanelMessage.ClickedKeepCurrent({ id: record.id }) }).children("Keep current"),
            record.conflicts.map((_, index) =>
              Button(h, {
                variant: "ghost",
                size: "sm",
                disabled: open || waiting,
                onPress: SyncPanelMessage.ClickedUseAlternative({ id: record.id, index })
              }).children(index === 0 ? "Use alternative" : `Use alternative ${index + 1}`)
            ),
            Button(h, { variant: "quiet", size: "sm", disabled: open || waiting, onPress: SyncPanelMessage.ClickedCombine({ id: record.id }) }).children("Combine")
          ),
          open && h.div.class("sy-combine").children(
            h.p.class("settings-help").children("The editor includes words and tags from both sides. Remove repeated or unwanted details before saving."),
            [record, ...record.conflicts].some((v) => v.dream?.voice || v.recording?.tone || v.recording?.transcript) && h.p.class("settings-help").children(
              "Combining changes only your words and tags. The current transcript and tone choice stay as shown."
            ),
            TextArea(h, {
              key: "combined",
              label: kind === "dream" ? "Combined dream" : "Combined notes",
              value: combined.text,
              error: null,
              rows: 6,
              onUpdate: (text) => SyncPanelMessage.UpdatedCombinedText({ text })
            }),
            TagGroup(h, {
              key: "combined-tags",
              value: combined.tags,
              items: unionTags(record),
              label: "Tags for the combined version",
              onToggle: (value) => SyncPanelMessage.ToggledCombinedTags({ value })
            }),
            issue !== null && Notice(h, {
              tone: "error",
              alert: true,
              children: [issue]
            }),
            h.div.class("sy-media-actions").children(
              Button(h, { variant: "ghost", size: "sm", onPress: SyncPanelMessage.CancelledCombine() }).children("Cancel"),
              Button(h, {
                variant: "primary",
                size: "sm",
                disabled: waiting || issue !== null,
                onPress: SyncPanelMessage.ClickedSaveCombined()
              }).children("Save combined")
            )
          )
        )
      })
    )
  }
}).pipe(Component.provide(syncCommandLayers))
