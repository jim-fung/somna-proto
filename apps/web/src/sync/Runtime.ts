import { eligibleEvent, privateSignal, suspendedEvent } from "../account/Privacy.ts"
import { Schema } from "effect"
import { JournalError } from "../../../../packages/database/browser/errors.ts"
import { replica } from "../../../../packages/database/browser/replica.ts"
import {
  type ApprovalDecision, DownloadPolicy, type MediaState, type ReplicaState, type SyncStatus, type SyncValue
} from "../../../../packages/domain/src/sync.ts"
import { bindingKey, lockKey } from "../account/Binding.ts"
import { SyncFailure, transport } from "./Transport.ts"
import { receiveTraining, trainingState } from "../trainer/Storage.ts"
import { releaseProven } from "../install/Release.ts"
import { cancelRequests, dispatchNext } from "../review/Deferred.ts"

const policyKey = (owner: string) => "somna.sync.download.v1:" + owner
const initial = (owner: string): SyncStatus => {
  let policy: DownloadPolicy = "manual"
  try {
    const saved = localStorage.getItem(policyKey(owner))
    if (Schema.is(DownloadPolicy)(saved)) policy = saved
  } catch { /* Local defaults remain usable when preferences cannot be saved. */ }
  return { phase: navigator.onLine ? "checking" : "offline", pending: 0, lastChecked: 0, media: [],
    conflicts: [], wipes: [], reports: [], policy, message: "", transferring: "" }
}

type Observer = { owner: string; show: (state: SyncStatus) => void }
type Change = { owner: string; refresh: (ids: ReadonlyArray<string>) => void }
const observers = new Set<Observer>()
const changes = new Set<Change>()
let current: Coordinator | undefined

export function watch(owner: string, show: Observer["show"]) {
  const listener = { owner, show }
  observers.add(listener)
  show(current?.owner === owner ? current.status : initial(owner))
  return () => { observers.delete(listener) }
}

export function changed(owner: string, refresh: Change["refresh"]) {
  const listener = { owner, refresh }
  changes.add(listener)
  return () => { changes.delete(listener) }
}

// One application-level writer per open account. The worker's transaction,
// not a websocket event or this in-memory queue, determines what remains due.
class Coordinator {
  status: SyncStatus
  private readonly scope = new AbortController()
  private readonly requested = new Set<string>()
  private readonly lowSpace = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private expiry?: ReturnType<typeof setTimeout>
  private socket: WebSocket | null = null
  private work: AbortController | null = null
  private analysis: AbortController | null = null
  private localRevision = 0
  private again = false
  private failures = 0
  private readonly lastReceiptCheck = new Map<string, number>()

  constructor(readonly owner: string) {
    this.status = initial(owner)
    const { signal } = this.scope
    window.addEventListener("online", this.wake, { signal })
    window.addEventListener("offline", this.pause, { signal })
    window.addEventListener(eligibleEvent, this.wake, { signal })
    window.addEventListener(suspendedEvent, this.pause, { signal })
    window.addEventListener("storage", (e) => {
      if (e.key === bindingKey || e.key === lockKey || e.key === null) this.pause()
    }, { signal })
    this.schedule(0)
  }

  private show(patch: Partial<SyncStatus>) {
    if (this.scope.signal.aborted) return
    this.status = { ...this.status, ...patch }
    for (const listener of observers) if (listener.owner === this.owner) listener.show(this.status)
  }

  private refresh(ids: ReadonlyArray<string>) {
    if (!ids.length || this.scope.signal.aborted) return
    for (const item of changes) if (item.owner === this.owner) item.refresh(ids)
  }

  private pause = () => {
    this.work?.abort()
    this.analysis?.abort()
    this.socket?.close()
    this.socket = null
    clearTimeout(this.timer)
    if (!navigator.onLine) this.show({ phase: "offline", transferring: "", message: "" })
  }

  stop() {
    this.scope.abort()
    clearTimeout(this.expiry)
    this.pause()
    this.requested.clear()
  }

  private schedule(ms: number) {
    clearTimeout(this.timer)
    if (!this.scope.signal.aborted && !privateSignal().aborted && !document.hidden) this.timer = setTimeout(() => void this.run(), ms)
  }

  wake = () => {
    if (this.work) this.again = true
    else this.schedule(30)
  }

  touch(id?: string) {
    if (id) {
      this.localRevision++
      this.show({ pendingIds: [...new Set([...(this.status.pendingIds ?? []), id])] })
    }
    if (id && id === this.status.transferring) this.work?.abort()
    this.wake()
  }

  invalidate(id: string) {
    this.refresh([id])
    this.touch(id)
  }

  private connect() {
    if (this.socket || this.scope.signal.aborted || privateSignal().aborted || document.hidden) return
    const url = new URL("/api/sync/events", location.origin)
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
    const socket = this.socket = new WebSocket(url)
    socket.onmessage = ({ data }) => { if (data === "changed") this.wake() }
    socket.onclose = () => {
      if (socket !== this.socket) return
      this.socket = null
      if (!this.work) this.schedule(3000 + Math.random() * 2000)
    }
  }

  private async snapshot() {
    const revision = this.localRevision
    const state: ReplicaState = await replica.state(this.owner)
    if (!this.scope.signal.aborted) {
      clearTimeout(this.expiry)
      if (state.nextExpiry) {
        // Browser timers have a signed 32-bit delay. Re-read long windows
        // periodically and always check again when the page becomes visible.
        const delay = Math.min(86_400_000, Math.max(50, state.nextExpiry - Date.now()))
        this.expiry = setTimeout(this.wake, delay)
      }
      this.refresh(state.expiredIds)
    }
    const training = await trainingState(this.owner)
    const media = state.media.map(item => this.lowSpace.has(item.id) ? { ...item, lowSpace: true } : item)
    this.show({
      clockUncertain: state.clockUncertain, pending: new Set([...state.pending, ...state.decisions].map(row => row.id)).size + training.pending.length,
      // A save may have committed between the two asynchronous reads.
      ...(revision === this.localRevision ? { pendingIds: [...state.pending, ...state.decisions].map(op => op.id) } : {}),
      media, decisions: state.decisions, conflicts: state.conflicts, wipes: state.wipes
    })
    return state
  }

  private wanted(item: MediaState) {
    if (item.expired || !item.ready || item.local || item.original) return false
    if (this.requested.has(item.id)) return true
    if (item.excluded || this.lowSpace.has(item.id)) return false
    return this.status.policy === "all" ||
      (this.status.policy === "recent" && item.createdAt >= Date.now() - 7 * 86_400_000)
  }

  private async run() {
    if (this.work || document.hidden || this.scope.signal.aborted || privateSignal().aborted) return
    const job = this.work = new AbortController()
    const { signal } = job
    const wire = transport(this.owner, signal)
    let delay = 30_000
    let failed = false
    const tolerate = (error: unknown) => {
      if (signal.aborted || error instanceof SyncFailure && [401, 403].includes(error.status)) throw error
      failed = true
    }
    const pull = async (after: number) => {
      const page = await wire.changes(after)
      const replacement = page.baseline !== undefined
      const policyChanged = page.settings && page.settings.revision !== (await replica.settings(this.owner)).revision
      if (page.serverNow !== undefined || page.records.length || page.cursor !== after || replacement || policyChanged) {
        wire.guard()
        await replica.receive(this.owner, page)
        this.refresh([...page.records.map(record => record.id), ...(replacement ? ["training", "policy"] : policyChanged ? ["policy"] : [])])
      }
      if (replacement && page.epoch) {
        // Old processing permissions must never resume behind a restored
        // account. Local drafts and the user's ordinary edits stay intact.
        if (wire.epoch() !== page.epoch) cancelRequests(this.owner)
        this.lastReceiptCheck.clear()
        this.show({ reports: [] })
        wire.acknowledgeBaseline(page.epoch)
      }
    }
    try {
      const first = await this.snapshot()
      if (!navigator.onLine) {
        this.show({ phase: "offline", message: "" })
        return
      }
      if (!this.status.lastChecked || this.status.pending) this.show({ phase: "checking", message: "" })
      await pull(first.cursor)
      wire.guard()
      this.connect()
      const latest = await this.snapshot()
      if (latest.clockUncertain) throw new SyncFailure(409)
      // Wipes go first. If one item fails, unrelated changes still make progress.
      const writes = [...latest.pending].sort((a, b) => Number(!!b.action || b.value.wiped) - Number(!!a.action || a.value.wiped))
      for (const op of writes) {
        try {
          const result = await wire.apply(op)
          if (result.id !== op.id) throw new SyncFailure(409)
          await replica.ack(this.owner, op, result)
          this.refresh([op.id])
        } catch (error) { tolerate(error) }
      }
      const state = writes.length ? await this.snapshot() : latest
      // A linked question may be queued alongside the dream that owns it.
      // Publish the journal first, then reconcile independent practice.
      try {
        const { records } = await wire.training()
        if (await receiveTraining(this.owner, records)) this.refresh(["training"])
        for (const edit of (await trainingState(this.owner)).pending) {
          if ([...state.pending, ...state.conflicts].some(op => op.id === edit.item.dreamId)) continue
          try {
            const result = await wire.practice(edit)
            if (result.item.id !== edit.item.id) throw new SyncFailure(409)
            if (await receiveTraining(this.owner, [result], edit.operationId)) this.refresh(["training"])
          } catch (error) { tolerate(error) }
        }
      } catch (error) { tolerate(error) }
      let transferred = false
      for (const item of state.media) {
        const upload = !item.expired && item.original && item.local && !item.ready
        if (!upload && !this.wanted(item)) continue
        if ([...state.pending, ...state.conflicts].some(op => op.id === item.id)) continue
        this.show({ phase: "checking", transferring: item.id })
        try {
          wire.guard()
          if (upload) {
            await wire.upload(item.id)
            transferred = true
          } else {
            await wire.download(item.id, item.bytes, step => replica.download(this.owner, item.id, step))
            this.lowSpace.delete(item.id)
            this.requested.delete(item.id)
            this.refresh([item.id])
          }
        } catch (error) {
          if (!upload && (error instanceof SyncFailure && error.status === 507 ||
              error instanceof JournalError && error.code === "quota")) {
            this.requested.delete(item.id)
            this.lowSpace.add(item.id)
          } else tolerate(error)
        }
      }
      if (transferred || writes.length) await pull(state.cursor)
      wire.guard()
      const final = await this.snapshot()
      // Acknowledge only after local SQL and key removal. Missing devices
      // remain unconfirmed. Keep sync available if a report cannot be read.
      const reports = new Map(this.status.reports.map(r => [r.id, r]))
      const last = (id: string) => this.lastReceiptCheck.get(id) ?? -Infinity
      const due = final.wipes.filter(w => last(w.id) < performance.now() - 60_000)
        .sort((a, b) => last(a.id) - last(b.id)).slice(0, 24)
      if (due.length) {
        try {
          const fresh = await wire.wipes(due.map(({ id, local }) => ({ id, local })))
          for (const check of due) {
            this.lastReceiptCheck.set(check.id, performance.now())
            reports.delete(check.id)
          }
          for (const report of fresh) reports.set(report.id, report)
          this.show({ reports: [...reports.values()] })
        } catch (error) {
          if (signal.aborted || error instanceof SyncFailure && [401, 403].includes(error.status)) throw error
        }
      }
      for (const id of this.requested) if (!final.media.some((m) => m.id === id)) this.requested.delete(id)
      if (failed) throw new SyncFailure(503)
      // Both authenticated feeds and the reopened local queues must work.
      // Keep the previous shell if the server refuses an older operation.
      wire.guard()
      if (!final.pending.length && !final.decisions.length && this.status.pending === 0) releaseProven()
      this.failures = 0
      this.show({ phase: "current", lastChecked: Date.now(), message: "", transferring: "" })
      if (!this.analysis && !signal.aborted) {
        const job = this.analysis = new AbortController()
        const blocked = new Set([...final.pending, ...final.conflicts].map(row => row.id))
        void dispatchNext(this.owner, job.signal, blocked, id => this.invalidate(id))
          .catch(() => undefined).finally(() => { this.analysis = null })
      }
    } catch (error) {
      if (signal.aborted) return
      const auth = error instanceof SyncFailure && [401, 403].includes(error.status)
      if (auth) this.analysis?.abort()
      this.show({
        phase: !navigator.onLine ? "offline" : auth ? "auth" : "failed",
        message: auth ? "Sign in again to sync. Your local journal stays available." :
          "Sync couldn't finish. Check local storage and your connection before retrying.", transferring: ""
      })
      delay = auth ? 60_000 : Math.min(60_000, 1500 * 2 ** Math.min(this.failures++, 6)) + Math.random() * 1200
    } finally {
      this.work = null
      if (this.again) this.schedule(80)
      else if (navigator.onLine && !signal.aborted) this.schedule(delay)
      this.again = false
    }
  }

  policy(value: DownloadPolicy) {
    try {
      localStorage.setItem(policyKey(this.owner), value)
      this.show({ policy: value })
      this.wake()
    } catch { this.show({ phase: "failed", message: "Couldn't save the download preference." }) }
  }
  request(id: string) {
    this.requested.add(id)
    this.wake()
  }
  async edit(id: string, task: () => Promise<void>) {
    try {
      if (this.status.transferring === id) this.work?.abort()
      this.requested.delete(id)
      this.lowSpace.delete(id)
      await task()
      await this.snapshot()
      this.refresh([id])
      this.wake()
    } catch {
      this.show({ phase: "failed", message: "This item changed. Refresh and check its current version." })
    }
  }
  history(id: string) { return transport(this.owner, this.scope.signal).history(id) }
}

export function activate(owner: string) {
  current?.stop()
  const session = current = new Coordinator(owner)
  return () => {
    session.stop()
    if (session === current) current = undefined
  }
}
const forOwner = (owner: string) => current?.owner === owner ? current : undefined
export function retry(owner: string) { forOwner(owner)?.wake() }
export function localChange(owner: string, id: string) { forOwner(owner)?.touch(id) }
export function changedLocally(owner: string, id: string) { forOwner(owner)?.invalidate(id) }
export function setPolicy(owner: string, policy: DownloadPolicy) { forOwner(owner)?.policy(policy) }
export function download(owner: string, id: string) { forOwner(owner)?.request(id) }
export function evict(owner: string, id: string) {
  void forOwner(owner)?.edit(id, () => replica.evict(owner, id))
}
export function history(owner: string, id: string) {
  return forOwner(owner)?.history(id) ?? Promise.reject(new SyncFailure(401))
}
export function decideApproval(owner: string, shown: ApprovalDecision, useCurrent: boolean) {
  void forOwner(owner)?.edit(shown.id, () => replica.decideApproval(owner, shown, useCurrent))
}
export function resolve(owner: string, id: string, version: number, value: SyncValue) {
  void forOwner(owner)?.edit(id, () => replica.resolve(owner, id, version, value))
}
