import { parseHex, toHex } from '@shared/msp'
import type { DecodedNode, DecodeResult } from './decode'
import type { EnumTable } from './enums'
import { ctypeInfo, fieldLabel, type CTypeInfo, type FieldDef, type PartDef } from './schema'

/** Editable value of one field in the builder form. */
export type FormValue =
  | { t: 'v'; text: string; on: boolean }
  /** Repeating group: one FormValue[] (aligned with the group's fields) per repetition. */
  | { t: 'g'; items: FormValue[][] }

/** Form for a whole payload. `items` has exactly one entry unless the payload itself repeats. */
export interface PartForm {
  items: FormValue[][]
}

export interface EncodeError {
  path: string
  message: string
}

export interface EncodedSegment {
  path: string
  name: string
  offset: number
  length: number
}

export interface EncodeResult {
  bytes: Uint8Array
  errors: EncodeError[]
  segments: EncodedSegment[]
}

export function defaultValue(field: FieldDef, enums: EnumTable): FormValue {
  if (field.payload) {
    const count = typeof field.repeating === 'number' ? field.repeating : 1
    return { t: 'g', items: Array.from({ length: count }, () => defaultFields(field.payload!, enums)) }
  }
  let text = ''
  const info = ctypeInfo(field)
  if (info && !field.array) {
    if (field.value !== undefined) text = String(field.value)
    else if (field.enum && !field.bitmask && !info.float) {
      const { min, max } = integerRange(info)
      const first = enums.get(field.enum)?.entries.find((e) => BigInt(e.value) >= min && BigInt(e.value) <= max)
      text = String(first?.value ?? 0)
    } else text = '0'
  }
  return { t: 'v', text, on: true }
}

export function defaultFields(fields: FieldDef[], enums: EnumTable): FormValue[] {
  return fields.map((f) => defaultValue(f, enums))
}

export function defaultForm(part: PartDef, enums: EnumTable): PartForm {
  return { items: [defaultFields(part.payload, enums)] }
}

/** Name of the sibling field that holds the repeat count of a group, if the schema links them. */
export function countFieldIndex(fields: FieldDef[], groupIndex: number): number {
  const rep = fields[groupIndex].repeating
  if (typeof rep !== 'string') return -1
  return fields.findIndex((f, i) => i < groupIndex && !f.payload && !f.array && f.name === rep)
}

export function integerRange(info: CTypeInfo): { min: bigint; max: bigint } {
  const bits = BigInt(info.size * 8)
  return info.signed ? { min: -(1n << (bits - 1n)), max: (1n << (bits - 1n)) - 1n } : { min: 0n, max: (1n << bits) - 1n }
}

/** Parses decimal, 0x hex or 0b binary integers (optionally negative). */
export function parseInteger(text: string): bigint | null {
  const t = text.trim().replace(/_/g, '')
  const m = /^([+-]?)(0x[0-9a-f]+|0b[01]+|\d+)$/i.exec(t)
  if (!m) return null
  const v = BigInt(m[2])
  return m[1] === '-' ? -v : v
}

function pushScalar(out: number[], text: string, info: CTypeInfo): string | null {
  if (info.float) {
    const v = Number(text.trim())
    if (text.trim() === '' || !Number.isFinite(v)) return 'Not a number'
    const buf = new DataView(new ArrayBuffer(info.size))
    if (info.size === 4) buf.setFloat32(0, v, true)
    else buf.setFloat64(0, v, true)
    for (let i = 0; i < info.size; i++) out.push(buf.getUint8(i))
    return null
  }
  const v = parseInteger(text)
  let error: string | null = null
  let value = v ?? 0n
  if (v === null) {
    error = 'Not an integer (use 12, -5, 0x1F or 0b101)'
  } else {
    const { min, max } = integerRange(info)
    if (v < min || v > max) {
      error = `Out of range ${min}..${max}`
      value = 0n
    }
  }
  const u = BigInt.asUintN(info.size * 8, value)
  for (let i = 0; i < info.size; i++) out.push(Number((u >> BigInt(8 * i)) & 0xffn))
  return error
}

interface EncodeCtx {
  out: number[]
  errors: EncodeError[]
  segments: EncodedSegment[]
}

/** Returns false when an omitted optional field ends the payload. */
function encodeFields(ctx: EncodeCtx, fields: FieldDef[], values: FormValue[], path: string): boolean {
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]
    const fv = values[i]
    const name = fieldLabel(field, i)
    const fieldPath = `${path}${i}`
    if (!fv) continue

    if (field.payload) {
      if (fv.t !== 'g') continue
      for (let n = 0; n < fv.items.length; n++) {
        if (!encodeFields(ctx, field.payload, fv.items[n], `${fieldPath}.${n}.`)) return false
      }
      continue
    }
    if (fv.t !== 'v') continue
    if (field.optional && !fv.on) return false

    const offset = ctx.out.length
    const fail = (message: string): void => void ctx.errors.push({ path: fieldPath, message: `${name}: ${message}` })
    const info = ctypeInfo(field)
    let text = fv.text

    // A count field linked to a repeating group always follows the number of rows.
    const linked = fields.findIndex((g, gi) => gi > i && !!g.payload && countFieldIndex(fields, gi) === i)
    if (linked >= 0) {
      const group = values[linked]
      if (group?.t === 'g') text = String(group.items.length)
    }

    if (!info) {
      const bytes = parseHex(text)
      if (!bytes) fail('Expected hex bytes, e.g. "0A 1B 2C"')
      else ctx.out.push(...bytes)
    } else if (field.array && field.ctype === 'char') {
      const bytes = Array.from(text, (c) => c.charCodeAt(0))
      if (bytes.some((b) => b > 255)) fail('Only 8-bit characters are allowed')
      const size = field.array_size ?? 0
      if (size > 0) {
        if (bytes.length > size) fail(`Longer than ${size} characters`)
        for (let k = 0; k < size; k++) ctx.out.push((bytes[k] ?? 0) & 0xff)
      } else {
        ctx.out.push(...bytes.map((b) => b & 0xff))
        // A variable string in the middle of a payload is NUL terminated.
        if (i < fields.length - 1) ctx.out.push(0)
      }
    } else if (field.array) {
      const parts = text.split(/[\s,;]+/).filter(Boolean)
      const size = field.array_size ?? 0
      if (size > 0 && parts.length > size) fail(`More than ${size} values`)
      const count = size > 0 ? size : parts.length
      for (let k = 0; k < count; k++) {
        const err = pushScalar(ctx.out, parts[k] ?? '0', info)
        if (err) fail(`[${k}] ${err}`)
      }
    } else {
      const err = pushScalar(ctx.out, text, info)
      if (err) fail(err)
    }
    ctx.segments.push({ path: fieldPath, name, offset, length: ctx.out.length - offset })
  }
  return true
}

export function encodeForm(part: PartDef | null, form: PartForm | null): EncodeResult {
  const ctx: EncodeCtx = { out: [], errors: [], segments: [] }
  if (part && form) {
    for (let n = 0; n < form.items.length; n++) {
      if (!encodeFields(ctx, part.payload, form.items[n], `${n}:`)) break
    }
  }
  return { bytes: Uint8Array.from(ctx.out), errors: ctx.errors, segments: ctx.segments }
}

function valueFromNode(node: DecodedNode | undefined, field: FieldDef, enums: EnumTable): FormValue {
  if (field.payload) {
    const items = (node?.children ?? []).map((item) => fieldsFromNodes(field.payload!, item.children ?? [], enums))
    return { t: 'g', items }
  }
  const fallback = defaultValue(field, enums) as { t: 'v'; text: string; on: boolean }
  if (!node || node.missing) return { ...fallback, on: !field.optional }
  let text: string
  switch (node.kind) {
    case 'string': text = node.value as string; break
    case 'array': text = (node.value as (number | bigint)[]).join(', '); break
    case 'bytes': text = toHex(node.value as Uint8Array); break
    default: text = field.bitmask ? node.display : String(node.value)
  }
  return { t: 'v', text, on: true }
}

function fieldsFromNodes(fields: FieldDef[], nodes: DecodedNode[], enums: EnumTable): FormValue[] {
  return fields.map((f, i) => valueFromNode(nodes[i], f, enums))
}

/** Turns a decoded payload back into builder form values. Null when the decode was not clean. */
export function formFromDecoded(result: DecodeResult, enums: EnumTable): PartForm | null {
  if (!result.part || result.error || result.leftover > 0) return null
  if (result.repeating) {
    return { items: result.nodes.map((item) => fieldsFromNodes(result.part!.payload, item.children ?? [], enums)) }
  }
  return { items: [fieldsFromNodes(result.part.payload, result.nodes, enums)] }
}

type Json = unknown

function jsonToText(field: FieldDef, value: Json, enums: EnumTable): string {
  // Accept the `{ value, meaning }` shape produced by decodedToJson.
  if (value && typeof value === 'object' && !Array.isArray(value) && 'value' in value) value = (value as { value: Json }).value
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (Array.isArray(value)) {
    return ctypeInfo(field) ? value.join(', ') : value.map((b) => Number(b).toString(16).padStart(2, '0')).join(' ')
  }
  if (typeof value === 'string' && field.enum && !field.array) {
    const member = enums.get(field.enum)?.entries.find((e) => e.name === value)
    if (member) return String(member.value)
  }
  return String(value)
}

function fieldsFromJson(fields: FieldDef[], json: Json, enums: EnumTable, where: string, problems: string[]): FormValue[] {
  const obj = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, Json>) : null
  if (!obj) {
    problems.push(`${where || 'fields'}: expected an object keyed by field name`)
    return defaultFields(fields, enums)
  }
  const known = new Set(fields.map((f, i) => fieldLabel(f, i)))
  for (const key of Object.keys(obj)) if (!known.has(key)) problems.push(`${where}${key}: no such field (known: ${[...known].join(', ')})`)

  return fields.map((field, i) => {
    const name = fieldLabel(field, i)
    const given = obj[name]
    if (field.payload) {
      if (given === undefined) return { t: 'g', items: [] }
      if (!Array.isArray(given)) {
        problems.push(`${where}${name}: expected an array of objects`)
        return { t: 'g', items: [] }
      }
      return { t: 'g', items: given.map((item, n) => fieldsFromJson(field.payload!, item, enums, `${where}${name}[${n}].`, problems)) }
    }
    const fallback = defaultValue(field, enums) as { t: 'v'; text: string; on: boolean }
    if (given === undefined || given === null) {
      const linked = fields.some((g, gi) => gi > i && !!g.payload && countFieldIndex(fields, gi) === i)
      if (!field.optional && field.value === undefined && !linked) problems.push(`${where}${name}: required field is missing`)
      return { ...fallback, on: !field.optional }
    }
    return { t: 'v', text: jsonToText(field, given, enums), on: true }
  })
}

/**
 * Builds form values from plain JSON (field name -> value; an array of such objects for repeating payloads).
 * Enum fields also accept the member name. Problems are returned instead of thrown.
 */
export function formFromJson(part: PartDef, json: Json, enums: EnumTable): { form: PartForm; problems: string[] } {
  const problems: string[] = []
  if (part.repeating !== undefined) {
    const list = Array.isArray(json) ? json : [json]
    return { form: { items: list.map((item, n) => fieldsFromJson(part.payload, item, enums, `[${n}].`, problems)) }, problems }
  }
  return { form: { items: [fieldsFromJson(part.payload, json, enums, '', problems)] }, problems }
}
