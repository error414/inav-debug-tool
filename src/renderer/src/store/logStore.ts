import { useSyncExternalStore } from 'react'
import type { Direction, WireEntry } from '@shared/types'

export interface LogEntry extends WireEntry {
  /** Id of the matching request / response. */
  pairId?: number
  /** Responses only: milliseconds since the matching request. */
  rtt?: number
}

export interface CodeStats {
  code: number
  requests: number
  responses: number
  errors: number
  bytes: number
  rttSum: number
  rttCount: number
  rttMax: number
  lastTs: number
}

export interface Totals {
  frames: number
  rawBytes: number
  bytes: number
  crcErrors: number
  firstTs: number
  lastTs: number
}

/** Firmware log lines pushed by the FC (`MSP_DEBUGMSG`), see INAV docs: serial_printf_debugging.md. */
export const MSP_DEBUGMSG = 253

export interface DebugLine {
  /** Sequence number, unique per line. */
  n: number
  /** Id of the log entry (MSP frame) the line arrived in. */
  entryId: number
  ts: number
  text: string
}

const MAX_ENTRIES = 200_000
const MAX_DEBUG_LINES = 50_000
const TRIM_COUNT = 20_000
const MAX_PENDING_PER_KEY = 32
const STALE_REQUEST_MS = 3000

const emptyTotals = (): Totals => ({ frames: 0, rawBytes: 0, bytes: 0, crcErrors: 0, firstTs: 0, lastTs: 0 })

/** Holds the captured traffic outside of React so tens of thousands of entries stay cheap. */
export class LogStore {
  entries: LogEntry[] = []
  /** Entries passing the current filter. */
  view: LogEntry[] = []
  stats = new Map<number, CodeStats>()
  totals: Totals = emptyTotals()
  /** Text of all MSP_DEBUGMSG frames, kept apart from `entries` so it survives log filtering and trimming. */
  debug: DebugLine[] = []
  paused = false

  private version = 0
  private listeners = new Set<() => void>()
  private predicate: (e: LogEntry) => boolean = () => true
  private byId = new Map<number, LogEntry>()
  private pending = new Map<string, LogEntry[]>()
  private debugSeq = 0

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  getVersion = (): number => this.version

  private emit(): void {
    this.version++
    for (const cb of this.listeners) cb()
  }

  get(id: number | null | undefined): LogEntry | undefined {
    return id == null ? undefined : this.byId.get(id)
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    this.emit()
  }

  setPredicate(predicate: (e: LogEntry) => boolean): void {
    this.predicate = predicate
    this.view = this.entries.filter(predicate)
    this.emit()
  }

  clear(): void {
    this.entries = []
    this.view = []
    this.stats = new Map()
    this.totals = emptyTotals()
    this.byId.clear()
    this.pending.clear()
    this.emit()
  }

  clearDebug(): void {
    this.debug = []
    this.emit()
  }

  private addDebug(entry: LogEntry): void {
    let text = ''
    for (const b of entry.payload ?? []) text += String.fromCharCode(b)
    // One frame normally carries one line, but be ready for several.
    for (const line of text.replace(/\0+$/, '').split(/\r?\n/)) {
      const clean = line.replace(/[\0\r]+/g, '').trimEnd()
      if (clean) this.debug.push({ n: ++this.debugSeq, entryId: entry.id, ts: entry.ts, text: clean })
    }
    if (this.debug.length > MAX_DEBUG_LINES) this.debug.splice(0, this.debug.length - MAX_DEBUG_LINES)
  }

  append(batch: WireEntry[]): void {
    if (this.paused || batch.length === 0) return
    for (const wire of batch) {
      const entry: LogEntry = wire
      this.track(entry)
      if (entry.kind === 'msp' && entry.code === MSP_DEBUGMSG && entry.type === 'response' && entry.dir === 'toCfg') this.addDebug(entry)
      this.entries.push(entry)
      this.byId.set(entry.id, entry)
      if (this.predicate(entry)) this.view.push(entry)
    }
    if (this.entries.length > MAX_ENTRIES) {
      for (const old of this.entries.splice(0, TRIM_COUNT)) this.byId.delete(old.id)
      this.view = this.entries.filter(this.predicate)
    }
    this.emit()
  }

  private track(entry: LogEntry): void {
    const t = this.totals
    if (!t.firstTs) t.firstTs = entry.ts
    t.lastTs = entry.ts
    t.bytes += entry.raw.length
    if (entry.kind !== 'msp' || entry.code === undefined) {
      t.rawBytes += entry.raw.length
      return
    }
    t.frames++
    if (entry.crcOk === false) t.crcErrors++

    let s = this.stats.get(entry.code)
    if (!s) {
      s = { code: entry.code, requests: 0, responses: 0, errors: 0, bytes: 0, rttSum: 0, rttCount: 0, rttMax: 0, lastTs: 0 }
      this.stats.set(entry.code, s)
    }
    s.bytes += entry.raw.length
    s.lastTs = entry.ts

    if (entry.type === 'request') {
      s.requests++
      const key = `${entry.dir}:${entry.code}`
      const queue = this.pending.get(key) ?? []
      if (queue.length >= MAX_PENDING_PER_KEY) queue.shift()
      queue.push(entry)
      this.pending.set(key, queue)
      return
    }

    if (entry.type === 'error') s.errors++
    else s.responses++
    const opposite: Direction = entry.dir === 'toFc' ? 'toCfg' : 'toFc'
    const queue = this.pending.get(`${opposite}:${entry.code}`)
    let request: LogEntry | undefined
    if (queue) {
      // Requests that never got an answer must not shift the pairing of later ones.
      while (queue.length && entry.ts - queue[0].ts > STALE_REQUEST_MS) queue.shift()
      request = queue.shift()
    }
    if (request) {
      entry.pairId = request.id
      request.pairId = entry.id
      entry.rtt = entry.ts - request.ts
      s.rttSum += entry.rtt
      s.rttCount++
      if (entry.rtt > s.rttMax) s.rttMax = entry.rtt
    }
  }
}

/** Traffic of the MSP pass-through session. */
export const logStore = new LogStore()
/** Traffic of the stand-alone debug log screen (its own flight controller connection). */
export const debugStore = new LogStore()

/** Re-renders the calling component whenever the given log changes. */
export function useLogVersion(store: LogStore = logStore): number {
  return useSyncExternalStore(store.subscribe, store.getVersion)
}
