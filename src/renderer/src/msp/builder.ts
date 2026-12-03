import { encodeMsp, parseHex, toHex } from '@shared/msp'
import type { MspType } from '@shared/types'
import type { LogEntry } from '../store/logStore'
import type { MspContext } from './context'
import { defaultForm, encodeForm, formFromDecoded, type EncodedSegment, type EncodeError, type PartForm } from '@shared/defs/encode'
import { partOf, type MsgDef, type PartDef, type PartKind, type VariantDef } from '@shared/defs/schema'

export type BuilderKind = 'request' | 'reply' | 'error'
export type BuilderProto = 'v1' | 'v2' | 'v2overv1'

export interface BuilderState {
  code: number | null
  kind: BuilderKind
  variantKey: string | null
  proto: BuilderProto
  /** MSPv2 flags byte as typed by the user. */
  flags: string
  mode: 'form' | 'raw'
  rawHex: string
  form: PartForm | null
  target: 'fc' | 'cfg'
  /** Keep the FC's reply to an injected request away from the configurator. */
  swallow: boolean
}

export const initialBuilderState: BuilderState = {
  code: null,
  kind: 'request',
  variantKey: null,
  proto: 'v1',
  flags: '0',
  mode: 'form',
  rawHex: '',
  form: null,
  target: 'fc',
  swallow: true
}

export interface ResolvedPart {
  msg: MsgDef | undefined
  variant: VariantDef | undefined
  part: PartDef | null
}

export function resolvePart(ctx: MspContext, state: Pick<BuilderState, 'code' | 'kind' | 'variantKey'>): ResolvedPart {
  const msg = state.code === null ? undefined : ctx.defs.byCode.get(state.code)
  if (!msg || state.kind === 'error') return { msg, variant: undefined, part: null }
  const kind: PartKind = state.kind
  if (msg.variants.length === 0) return { msg, variant: undefined, part: partOf(msg, kind) }
  const variant = msg.variants.find((v) => v.key === state.variantKey) ?? msg.variants.find((v) => partOf(v, kind)) ?? msg.variants[0]
  return { msg, variant, part: partOf(variant, kind) }
}

/** Rebuilds the form (and variant) after the message, kind or variant changed. */
export function withFreshForm(ctx: MspContext, state: BuilderState): BuilderState {
  const { variant, part } = resolvePart(ctx, state)
  return { ...state, variantKey: variant?.key ?? null, form: part ? defaultForm(part, ctx.enums) : null }
}

export function selectMessage(ctx: MspContext, state: BuilderState, code: number): BuilderState {
  const msg = ctx.defs.byCode.get(code)
  const proto: BuilderProto = code > 254 ? (state.proto === 'v1' ? 'v2' : state.proto) : msg ? (msg.mspv === 2 ? 'v2' : 'v1') : state.proto
  return withFreshForm(ctx, { ...state, code, proto, variantKey: null, mode: msg ? 'form' : 'raw' })
}

export function selectKind(ctx: MspContext, state: BuilderState, kind: BuilderKind): BuilderState {
  return withFreshForm(ctx, { ...state, kind, variantKey: null, target: kind === 'request' ? 'fc' : 'cfg' })
}

export interface BuiltFrame {
  frame: Uint8Array | null
  payload: Uint8Array
  errors: EncodeError[]
  segments: EncodedSegment[]
  /** Problem that prevents sending (independent of per-field errors). */
  fatal: string | null
}

const MSP_TYPE: Record<BuilderKind, MspType> = { request: 'request', reply: 'response', error: 'error' }

export function buildFrame(ctx: MspContext, state: BuilderState): BuiltFrame {
  const empty = new Uint8Array(0)
  if (state.code === null) return { frame: null, payload: empty, errors: [], segments: [], fatal: 'Select a message' }

  let payload: Uint8Array = empty
  let errors: EncodeError[] = []
  let segments: EncodedSegment[] = []
  let fatal: string | null = null

  if (state.mode === 'raw') {
    const bytes = parseHex(state.rawHex)
    if (bytes) payload = bytes
    else fatal = 'Payload is not valid hex'
  } else {
    const { part } = resolvePart(ctx, state)
    const res = encodeForm(part, state.form)
    payload = res.bytes
    errors = res.errors
    segments = res.segments
    if (errors.length) fatal = `${errors.length} field${errors.length === 1 ? ' has' : 's have'} an invalid value`
  }

  const flags = Number(state.flags.trim() === '' ? 0 : state.flags)
  if (state.proto !== 'v1' && (!Number.isInteger(flags) || flags < 0 || flags > 255)) fatal = fatal ?? 'Flags must be 0-255'

  let frame: Uint8Array | null = null
  try {
    frame = encodeMsp({ proto: state.proto, type: MSP_TYPE[state.kind], code: state.code, flags: Number.isInteger(flags) ? flags & 0xff : 0, payload })
  } catch (e) {
    fatal = fatal ?? (e instanceof Error ? e.message : String(e))
  }
  return { frame, payload, errors, segments, fatal }
}

/** Builder state that reproduces a captured frame. */
export function stateFromEntry(ctx: MspContext, entry: LogEntry, base: BuilderState): BuilderState | null {
  if (entry.kind !== 'msp' || entry.code === undefined) return null
  const kind: BuilderKind = entry.type === 'request' ? 'request' : entry.type === 'error' ? 'error' : 'reply'
  const payload = entry.payload ?? new Uint8Array(0)
  const decoded = ctx.decode(entry)
  const form = decoded ? formFromDecoded(decoded, ctx.enums) : null
  const { part } = resolvePart(ctx, { code: entry.code, kind, variantKey: decoded?.variant?.key ?? null })
  // Without a clean decode the exact bytes are kept in raw mode.
  const useForm = !!form || (!part && payload.length === 0 && !!ctx.message(entry.code))
  return {
    ...base,
    code: entry.code,
    kind,
    variantKey: decoded?.variant?.key ?? null,
    proto: entry.proto === 'v2' ? 'v2' : entry.proto === 'v2overv1' ? 'v2overv1' : 'v1',
    flags: String(entry.flags ?? 0),
    mode: useForm ? 'form' : 'raw',
    rawHex: toHex(payload),
    form,
    target: entry.dir === 'toFc' ? 'fc' : 'cfg'
  }
}
