import { createContext, useContext } from 'react'
import { toHex } from '@shared/msp'
import type { LogEntry } from '../store/logStore'
import { decodePayload, summarize, type DecodeResult } from '@shared/defs/decode'
import type { EnumTable } from '@shared/defs/enums'
import type { Definitions, MsgDef, PartKind } from '@shared/defs/schema'

/** Loaded message definitions plus per-entry decode caches (dropped when definitions change). */
export class MspContext {
  private decoded = new WeakMap<LogEntry, DecodeResult | null>()
  private summaries = new WeakMap<LogEntry, string>()

  constructor(
    readonly defs: Definitions,
    readonly enums: EnumTable,
    readonly source: { kind: 'bundled' | 'custom'; fileName: string }
  ) {}

  message(code: number | undefined): MsgDef | undefined {
    return code === undefined ? undefined : this.defs.byCode.get(code)
  }

  name(entry: LogEntry): string {
    if (entry.kind !== 'msp') return 'Non-MSP data'
    return this.message(entry.code)?.name ?? `Unknown (${entry.code})`
  }

  /** Decoded payload, or null when there is nothing to decode with (raw data, unknown code, error reply). */
  decode(entry: LogEntry): DecodeResult | null {
    const cached = this.decoded.get(entry)
    if (cached !== undefined) return cached
    let result: DecodeResult | null = null
    const msg = this.message(entry.code)
    if (entry.kind === 'msp' && msg && entry.payload && entry.type !== 'error') {
      const kind: PartKind = entry.type === 'request' ? 'request' : 'reply'
      try {
        result = decodePayload(msg, kind, entry.payload, this.enums)
      } catch (e) {
        result = { part: null, nodes: [], repeating: false, consumed: 0, leftover: entry.payload.length, error: String(e) }
      }
    }
    this.decoded.set(entry, result)
    return result
  }

  summary(entry: LogEntry): string {
    let s = this.summaries.get(entry)
    if (s !== undefined) return s
    if (entry.kind !== 'msp') {
      s = printable(entry.raw, 120)
    } else {
      const payload = entry.payload ?? new Uint8Array(0)
      const result = this.decode(entry)
      s = result ? summarize(result, payload) : payload.length ? toHex(payload.subarray(0, 48)) + (payload.length > 48 ? ' ...' : '') : ''
    }
    this.summaries.set(entry, s)
    return s
  }
}

/** Shows bytes as text when they look like text (CLI output), otherwise as hex. */
export function printable(bytes: Uint8Array, limit: number): string {
  const slice = bytes.subarray(0, limit)
  let textual = 0
  for (const b of slice) if ((b >= 0x20 && b < 0x7f) || b === 0x0a || b === 0x0d || b === 0x09) textual++
  if (slice.length > 0 && textual / slice.length > 0.85) {
    let s = ''
    for (const b of slice) s += b === 0x0a ? '⏎' : b === 0x0d ? '' : b === 0x09 ? ' ' : b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '·'
    return s + (bytes.length > limit ? ' ...' : '')
  }
  return toHex(bytes.subarray(0, 48)) + (bytes.length > 48 ? ' ...' : '')
}

export const MspCtx = createContext<MspContext | null>(null)

export function useMsp(): MspContext {
  const ctx = useContext(MspCtx)
  if (!ctx) throw new Error('MSP definitions are not loaded')
  return ctx
}

export const hexCode = (code: number): string => '0x' + code.toString(16).toUpperCase().padStart(code > 0xff ? 4 : 2, '0')

export function formatTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

export const PROTO_LABEL: Record<string, string> = { v1: 'V1', v1jumbo: 'V1 jumbo', v2: 'V2', v2overv1: 'V2 over V1' }
export const TYPE_LABEL: Record<string, string> = { request: 'REQ', response: 'RES', error: 'ERR' }
