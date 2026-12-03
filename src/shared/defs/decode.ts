import { toHex } from '@shared/msp'
import { flagEntries, type EnumTable } from './enums'
import {
  ctypeInfo,
  fieldLabel,
  fixedSize,
  minTailSize,
  partOf,
  type CTypeInfo,
  type FieldDef,
  type MsgDef,
  type PartDef,
  type PartKind,
  type VariantDef
} from './schema'

export type NodeValue = number | bigint | string | (number | bigint)[] | Uint8Array

export interface DecodedNode {
  name: string
  field?: FieldDef
  /** `item` is one repetition of a repeating group / repeating payload. */
  kind: 'scalar' | 'string' | 'array' | 'bytes' | 'group' | 'item'
  offset: number
  length: number
  value?: NodeValue
  display: string
  /** Enum member name or decoded bit flags. */
  detail?: string
  children?: DecodedNode[]
  /** Optional trailing field that is not present in this payload. */
  missing?: boolean
  error?: string
}

export interface DecodeResult {
  part: PartDef | null
  variant?: VariantDef
  /** Aligned with `part.payload`, or a list of `item` nodes when the whole payload repeats. */
  nodes: DecodedNode[]
  repeating: boolean
  consumed: number
  leftover: number
  error?: string
}

interface Ctx {
  bytes: Uint8Array
  view: DataView
  enums: EnumTable
}

function readScalar(view: DataView, off: number, info: CTypeInfo): number | bigint {
  if (info.float) return info.size === 4 ? view.getFloat32(off, true) : view.getFloat64(off, true)
  switch (info.size) {
    case 1: return info.signed ? view.getInt8(off) : view.getUint8(off)
    case 2: return info.signed ? view.getInt16(off, true) : view.getUint16(off, true)
    case 4: return info.signed ? view.getInt32(off, true) : view.getUint32(off, true)
    default: return info.signed ? view.getBigInt64(off, true) : view.getBigUint64(off, true)
  }
}

function hexOf(value: number | bigint, size: number): string {
  const v = typeof value === 'bigint' ? BigInt.asUintN(size * 8, value) : value < 0 ? value + 2 ** (size * 8) : value
  return '0x' + v.toString(16).toUpperCase().padStart(size * 2, '0')
}

function setBits(value: number | bigint): number[] {
  const bits: number[] = []
  let v = BigInt.asUintN(64, BigInt(value))
  for (let i = 0; v > 0n; i++, v >>= 1n) if (v & 1n) bits.push(i)
  return bits
}

function quote(s: string): string {
  // eslint-disable-next-line no-control-regex
  return '"' + s.replace(/[\x00-\x1f\x7f"\\]/g, (c) => (c === '"' || c === '\\' ? '\\' + c : `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)) + '"'
}

function scalarNode(ctx: Ctx, field: FieldDef, name: string, off: number, info: CTypeInfo): DecodedNode {
  const value = readScalar(ctx.view, off, info)
  const node: DecodedNode = { name, field, kind: 'scalar', offset: off, length: info.size, value, display: String(value) }
  if (info.float) {
    node.display = String(Number((value as number).toPrecision(7)))
    return node
  }
  const enumDef = field.enum ? ctx.enums.get(field.enum) : undefined
  if (field.bitmask) {
    node.display = hexOf(value, info.size)
    const bits = setBits(value)
    if (enumDef?.isFlags) {
      const flags = flagEntries(enumDef)
      const names = bits.map((b) => flags.find((f) => f.value === 2 ** b)?.name ?? `bit${b}`)
      node.detail = names.length ? names.join(' | ') : 'none'
    } else if (enumDef && enumDef.byValue.has(Number(value))) {
      node.detail = enumDef.byValue.get(Number(value))
    } else {
      node.detail = bits.length ? `bits ${bits.join(', ')}` : 'no bits set'
    }
  } else if (enumDef) {
    node.detail = enumDef.byValue.get(Number(value)) ?? 'unknown enum value'
  }
  if (field.value !== undefined && Number(value) !== field.value) {
    node.detail = `${node.detail ? node.detail + ', ' : ''}expected ${field.value}`
  }
  return node
}

function bytesNode(ctx: Ctx, field: FieldDef, name: string, off: number, len: number): DecodedNode {
  const value = ctx.bytes.slice(off, off + len)
  const node: DecodedNode = { name, field, kind: 'bytes', offset: off, length: len, value, display: len ? toHex(value) : '(empty)' }
  if (field.bitmask && len > 0 && len <= 8) {
    let v = 0n
    for (let i = len - 1; i >= 0; i--) v = (v << 8n) | BigInt(value[i])
    const bits = setBits(v)
    node.detail = bits.length ? `bits ${bits.join(', ')}` : 'no bits set'
  }
  return node
}

interface FieldsResult {
  nodes: DecodedNode[]
  off: number
  error?: string
}

function decodeFields(ctx: Ctx, fields: FieldDef[], start: number, end: number, outer: Map<string, number>): FieldsResult {
  const nodes: DecodedNode[] = []
  const scope = new Map(outer)
  let off = start

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]
    const name = fieldLabel(field, i)
    const isLast = i === fields.length - 1
    /** Bytes this field may use at most, leaving room for the fixed-size fields behind it. */
    const avail = Math.max(0, end - off - minTailSize(fields, i + 1))

    if (field.payload) {
      const group: DecodedNode = { name, field, kind: 'group', offset: off, length: 0, display: '', children: [] }
      const known =
        typeof field.repeating === 'number' ? field.repeating : typeof field.repeating === 'string' ? scope.get(field.repeating) : undefined
      const limit = off + avail
      let error: string | undefined
      for (let n = 0; known !== undefined ? n < known : off < limit; n++) {
        const res = decodeFields(ctx, field.payload, off, known !== undefined ? end : limit, scope)
        if (res.error && known === undefined && res.off === off) break
        group.children!.push({
          name: `[${n}]`,
          kind: 'item',
          offset: off,
          length: res.off - off,
          display: '',
          children: res.nodes
        })
        if (res.off === off) break
        off = res.off
        if (res.error) {
          error = res.error
          break
        }
      }
      group.length = off - group.offset
      group.display = `${group.children!.length} item${group.children!.length === 1 ? '' : 's'}`
      nodes.push(group)
      if (error) return { nodes, off, error }
      continue
    }

    if (off >= end && field.optional) {
      for (let k = i; k < fields.length; k++) {
        nodes.push({ name: fieldLabel(fields[k], k), field: fields[k], kind: 'scalar', offset: off, length: 0, display: '(not present)', missing: true })
      }
      return { nodes, off }
    }

    const info = ctypeInfo(field)
    const fail = (need: number): FieldsResult => {
      const error = `Payload too short: "${name}" needs ${need} byte${need === 1 ? '' : 's'} at offset ${off}, only ${end - off} left`
      nodes.push({ name, field, kind: 'bytes', offset: off, length: Math.max(0, end - off), display: '(truncated)', error })
      return { nodes, off: end, error }
    }

    if (!info) {
      // Struct of unknown layout, polymorphic value, bit array...: take what is left for this field.
      nodes.push(bytesNode(ctx, field, name, off, avail))
      off += avail
      continue
    }

    if (field.array) {
      let count: number
      if (field.array_size && field.array_size > 0) {
        count = field.array_size
      } else if (field.ctype === 'char' && !isLast) {
        // Variable string followed by more fields: NUL terminated.
        let z = off
        while (z < off + avail && ctx.bytes[z] !== 0) z++
        count = Math.min(z - off + 1, avail)
      } else {
        count = Math.floor(avail / info.size)
      }
      const len = count * info.size
      if (off + len > end) return fail(len)
      if (field.ctype === 'char') {
        let s = ''
        for (let k = 0; k < len; k++) s += String.fromCharCode(ctx.bytes[off + k])
        const value = s.replace(/\0+$/, '')
        nodes.push({ name, field, kind: 'string', offset: off, length: len, value, display: quote(value) })
      } else {
        const values: (number | bigint)[] = []
        for (let k = 0; k < count; k++) values.push(readScalar(ctx.view, off + k * info.size, info))
        nodes.push({ name, field, kind: 'array', offset: off, length: len, value: values, display: `[${values.join(', ')}]` })
      }
      off += len
      continue
    }

    if (off + info.size > end) {
      if (field.optional) {
        i--
        end = off
        continue
      }
      return fail(info.size)
    }
    const node = scalarNode(ctx, field, name, off, info)
    if (typeof node.value === 'number' && field.name) scope.set(field.name, node.value)
    nodes.push(node)
    off += info.size
  }
  return { nodes, off }
}

function decodePart(ctx: Ctx, part: PartDef | null): DecodeResult {
  const total = ctx.bytes.length
  if (!part) return { part, nodes: [], repeating: false, consumed: 0, leftover: total }

  if (part.repeating === undefined) {
    const res = decodeFields(ctx, part.payload, 0, total, new Map())
    return { part, nodes: res.nodes, repeating: false, consumed: res.off, leftover: total - res.off, error: res.error }
  }

  const nodes: DecodedNode[] = []
  let off = 0
  let error: string | undefined
  const record = part.payload.reduce<number | null>((sum, f) => {
    const s = fixedSize(f)
    return sum === null || s === null ? null : sum + s
  }, 0)
  while (off < total) {
    if (record !== null && record > 0 && total - off < record) break
    const res = decodeFields(ctx, part.payload, off, total, new Map())
    if (res.off === off) break
    nodes.push({ name: `[${nodes.length}]`, kind: 'item', offset: off, length: res.off - off, display: '', children: res.nodes })
    off = res.off
    if (res.error) {
      error = res.error
      break
    }
  }
  return { part, nodes, repeating: true, consumed: off, leftover: total - off, error }
}

function conditionMatches(key: string, size: number): boolean | null {
  const m = /^(?:dataSize|payloadSize)\s*(==|>=|<=|>|<)\s*(\d+)\s*$/.exec(key)
  if (!m) return null
  const n = Number(m[2])
  switch (m[1]) {
    case '==': return size === n
    case '>=': return size >= n
    case '<=': return size <= n
    case '>': return size > n
    default: return size < n
  }
}

function countMissing(nodes: DecodedNode[]): number {
  return nodes.reduce((n, node) => n + (node.missing ? 1 : 0) + (node.children ? countMissing(node.children) : 0), 0)
}

/**
 * Decodes a payload using the message definition. For messages with variants the best fitting
 * variant is chosen unless `variantKey` forces one.
 */
export function decodePayload(msg: MsgDef, kind: PartKind, payload: Uint8Array, enums: EnumTable, variantKey?: string): DecodeResult {
  const ctx: Ctx = { bytes: payload, view: new DataView(payload.buffer, payload.byteOffset, payload.byteLength), enums }
  if (msg.variants.length === 0) return decodePart(ctx, partOf(msg, kind))

  let best: { score: number; result: DecodeResult } | null = null
  for (const variant of msg.variants) {
    if (variantKey !== undefined && variant.key !== variantKey) continue
    const result = { ...decodePart(ctx, partOf(variant, kind)), variant }
    let score = result.error ? 5000 + result.leftover : result.leftover * 10 + countMissing(result.nodes)
    if (kind === 'request') {
      const cond = conditionMatches(variant.key, payload.length)
      if (cond === true) score -= 0.5
      else if (cond === false) score += 100
    }
    if (!best || score < best.score) best = { score, result }
  }
  return best ? best.result : decodePart(ctx, null)
}

function summarizeNodes(nodes: DecodedNode[], limit: number): string {
  const parts: string[] = []
  let length = 0
  for (const node of nodes) {
    if (node.missing) continue
    let text: string
    if (node.kind === 'group') text = `${node.name}[${node.children?.length ?? 0}]`
    else if (node.kind === 'item') text = `{${summarizeNodes(node.children ?? [], 60)}}`
    else text = `${node.name}=${node.display}${node.detail && node.field?.enum && !node.field.bitmask ? ` ${node.detail}` : ''}`
    parts.push(text)
    length += text.length + 2
    if (length > limit) break
  }
  return parts.join(', ')
}

/** One-line description of a decoded payload for the log table. */
export function summarize(result: DecodeResult, payload: Uint8Array, limit = 220): string {
  if (!result.part) return payload.length ? toHex(payload.subarray(0, 48)) + (payload.length > 48 ? ' ...' : '') : ''
  let text = result.repeating ? `${result.nodes.length}x ` : ''
  text += summarizeNodes(result.nodes, limit)
  if (result.error) text += ' (decode error)'
  else if (result.leftover > 0) text += ` (+${result.leftover} undecoded)`
  return text
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

function nodeToJson(node: DecodedNode): JsonValue {
  if (node.kind === 'group') return (node.children ?? []).map((item) => nodesToObject(item.children ?? []))
  if (node.kind === 'item') return nodesToObject(node.children ?? [])
  let value: JsonValue
  if (typeof node.value === 'bigint') value = node.value.toString()
  else if (node.value instanceof Uint8Array) value = toHex(node.value)
  else if (Array.isArray(node.value)) value = node.value.map((v) => (typeof v === 'bigint' ? v.toString() : v))
  else value = node.value ?? null
  // Enum names and decoded flags travel with the raw value.
  return node.detail ? { value, meaning: node.detail } : value
}

function nodesToObject(nodes: DecodedNode[]): { [key: string]: JsonValue } {
  const out: { [key: string]: JsonValue } = {}
  for (const node of nodes) if (!node.missing) out[node.name] = nodeToJson(node)
  return out
}

/** Plain JSON view of a decoded payload: an object keyed by field name, or an array of them for repeating payloads. */
export function decodedToJson(result: DecodeResult): JsonValue {
  return result.repeating ? result.nodes.map(nodeToJson) : nodesToObject(result.nodes)
}
