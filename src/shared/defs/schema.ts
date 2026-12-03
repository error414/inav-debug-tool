/** Field of a payload as described in INAV's `msp_messages.json` (see docs/development/msp/format.md). */
export interface FieldDef {
  name?: string
  ctype?: string
  desc?: string
  units?: string
  enum?: string
  array?: boolean
  array_size?: number
  array_size_define?: string
  bitmask?: boolean
  value?: number
  optional?: boolean
  polymorph?: boolean
  /** Nested group: `payload` is repeated `repeating` times. */
  repeating?: string | number
  payload?: FieldDef[]
}

export interface PartDef {
  payload: FieldDef[]
  /** The whole payload is repeated this many times (number, #define name or free text). */
  repeating?: string | number
}

export interface VariantDef {
  key: string
  description: string
  request: PartDef | null
  reply: PartDef | null
}

export interface MsgDef {
  name: string
  code: number
  mspv: number
  description: string
  notes: string
  request: PartDef | null
  reply: PartDef | null
  variants: VariantDef[]
  variableLen: boolean
  notImplemented: boolean
  replacedBy: string[] | null
}

export interface Definitions {
  version: string
  messages: MsgDef[]
  byCode: Map<number, MsgDef>
  byName: Map<string, MsgDef>
}

export type PartKind = 'request' | 'reply'

function normPart(raw: unknown, where: string): PartDef | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object') throw new Error(`${where}: expected an object or null`)
  const part = raw as { payload?: unknown; repeating?: unknown }
  if (part.payload === null || part.payload === undefined) return null
  if (!Array.isArray(part.payload)) throw new Error(`${where}: "payload" must be an array`)
  const repeating = typeof part.repeating === 'string' || typeof part.repeating === 'number' ? part.repeating : undefined
  return { payload: part.payload as FieldDef[], repeating }
}

/** Validates and indexes a parsed `msp_messages.json`. Throws an Error with a readable message. */
export function loadDefinitions(json: unknown): Definitions {
  if (!json || typeof json !== 'object') throw new Error('The file is not a JSON object')
  const root = json as { version?: { major?: number; minor?: number; patch?: number }; messages?: unknown }
  if (!root.messages || typeof root.messages !== 'object' || Array.isArray(root.messages)) {
    throw new Error('Missing "messages" dictionary - this does not look like msp_messages.json')
  }
  const messages: MsgDef[] = []
  const byCode = new Map<number, MsgDef>()
  const byName = new Map<string, MsgDef>()

  for (const [name, rawMsg] of Object.entries(root.messages as Record<string, unknown>)) {
    if (!rawMsg || typeof rawMsg !== 'object') throw new Error(`${name}: expected an object`)
    const m = rawMsg as Record<string, unknown>
    if (typeof m.code !== 'number' || !Number.isInteger(m.code) || m.code < 0 || m.code > 0xffff) {
      throw new Error(`${name}: "code" must be an integer 0-65535`)
    }
    const variants: VariantDef[] = []
    if (m.variants && typeof m.variants === 'object') {
      for (const [key, rawVariant] of Object.entries(m.variants as Record<string, Record<string, unknown>>)) {
        variants.push({
          key,
          description: typeof rawVariant?.description === 'string' ? rawVariant.description : key,
          request: normPart(rawVariant?.request, `${name} [${key}] request`),
          reply: normPart(rawVariant?.reply, `${name} [${key}] reply`)
        })
      }
    }
    const msg: MsgDef = {
      name,
      code: m.code,
      mspv: typeof m.mspv === 'number' ? m.mspv : m.code > 254 ? 2 : 1,
      description: typeof m.description === 'string' ? m.description : '',
      notes: typeof m.notes === 'string' ? m.notes : '',
      request: normPart(m.request, `${name} request`),
      reply: normPart(m.reply, `${name} reply`),
      variants,
      variableLen: !!m.variable_len,
      notImplemented: !!m.not_implemented,
      replacedBy: Array.isArray(m.replaced_by) ? (m.replaced_by as string[]) : null
    }
    messages.push(msg)
    byName.set(name, msg)
    if (!byCode.has(msg.code)) byCode.set(msg.code, msg)
  }
  if (messages.length === 0) throw new Error('The file does not define any messages')
  messages.sort((a, b) => a.code - b.code)

  const v = root.version
  return { version: v ? `${v.major ?? 0}.${v.minor ?? 0}.${v.patch ?? 0}` : 'unknown', messages, byCode, byName }
}

export function partOf(holder: { request: PartDef | null; reply: PartDef | null }, kind: PartKind): PartDef | null {
  return kind === 'request' ? holder.request : holder.reply
}

export interface CTypeInfo {
  size: number
  signed: boolean
  float?: boolean
  big?: boolean
}

export const CTYPES: Record<string, CTypeInfo> = {
  uint8_t: { size: 1, signed: false },
  int8_t: { size: 1, signed: true },
  char: { size: 1, signed: false },
  bool: { size: 1, signed: false },
  uint16_t: { size: 2, signed: false },
  int16_t: { size: 2, signed: true },
  uint32_t: { size: 4, signed: false },
  int32_t: { size: 4, signed: true },
  uint64_t: { size: 8, signed: false, big: true },
  int64_t: { size: 8, signed: true, big: true },
  float: { size: 4, signed: true, float: true },
  double: { size: 8, signed: true, float: true }
}

export function ctypeInfo(field: FieldDef): CTypeInfo | null {
  if (field.polymorph || !field.ctype) return null
  return CTYPES[field.ctype] ?? null
}

/**
 * Number of bytes a field always occupies, or null when it depends on the data
 * (variable arrays, nested groups, structs of unknown layout).
 */
export function fixedSize(field: FieldDef): number | null {
  if (field.payload) return null
  const info = ctypeInfo(field)
  if (!info) return null
  if (field.array) return field.array_size && field.array_size > 0 ? info.size * field.array_size : null
  return info.size
}

/** Bytes that the given fields need at minimum; optional and variable fields count as zero. */
export function minTailSize(fields: FieldDef[], from: number): number {
  let total = 0
  for (let i = from; i < fields.length; i++) {
    if (fields[i].optional) break
    total += fixedSize(fields[i]) ?? 0
  }
  return total
}

export function fieldLabel(field: FieldDef, index: number): string {
  return field.name ?? (field.payload ? 'items' : `field${index}`)
}
