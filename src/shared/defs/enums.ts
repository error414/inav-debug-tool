export interface EnumEntry {
  name: string
  value: number
}

export interface EnumDef {
  name: string
  entries: EnumEntry[]
  byValue: Map<number, string>
  /** True when every non-zero value is a single bit, i.e. the enum describes bit flags. */
  isFlags: boolean
}

export type EnumTable = Map<string, EnumDef>

/** Tiny integer expression evaluator for C enum initialisers such as `(1 << 3)`, `FOO + 1`, `BIT(4)`, `'D'`. */
function evalExpr(src: string, lookup: (id: string) => number | undefined): number | undefined {
  const tokens = src.match(/'(?:\\.|[^'])'|0x[0-9a-f]+|\d+|[A-Za-z_]\w*|<<|>>|[()+\-*/|&~^]/gi)
  // Reject expressions containing anything the tokenizer does not understand.
  if (!tokens || tokens.join('').length !== src.replace(/\s+/g, '').length) return undefined
  let pos = 0
  const peek = (): string | undefined => tokens[pos]
  const next = (): string | undefined => tokens[pos++]

  const primary = (): number | undefined => {
    const t = next()
    if (t === undefined) return undefined
    if (t === '(') {
      const v = expr(0)
      if (next() !== ')') return undefined
      return v
    }
    if (t === '-') {
      const v = primary()
      return v === undefined ? undefined : -v
    }
    if (t === '~') {
      const v = primary()
      return v === undefined ? undefined : ~v >>> 0
    }
    if (t === '+') return primary()
    if (t[0] === "'") return t.length === 3 ? t.charCodeAt(1) : undefined
    if (/^0x/i.test(t)) return parseInt(t, 16)
    if (/^\d/.test(t)) return parseInt(t, 10)
    if (/^[uUlL]+$/.test(t)) return undefined
    if (t === 'BIT' && peek() === '(') {
      next()
      const v = expr(0)
      if (next() !== ')' || v === undefined) return undefined
      return 2 ** v
    }
    return lookup(t)
  }

  const PREC: Record<string, number> = { '|': 1, '^': 2, '&': 3, '<<': 4, '>>': 4, '+': 5, '-': 5, '*': 6, '/': 6 }

  function expr(minPrec: number): number | undefined {
    let left = primary()
    for (;;) {
      // Skip integer suffixes such as the U in `1U << 31`.
      while (peek() !== undefined && /^[uUlL]+$/.test(peek() as string)) next()
      const op = peek()
      if (op === undefined || PREC[op] === undefined || PREC[op] < minPrec) return left
      next()
      const right = expr(PREC[op] + 1)
      if (left === undefined || right === undefined) return undefined
      switch (op) {
        case '|': left = Number(BigInt(left) | BigInt(right)); break
        case '^': left = Number(BigInt(left) ^ BigInt(right)); break
        case '&': left = Number(BigInt(left) & BigInt(right)); break
        case '<<': left = left * 2 ** right; break
        case '>>': left = Math.floor(left / 2 ** right); break
        case '+': left = left + right; break
        case '-': left = left - right; break
        case '*': left = left * right; break
        case '/': left = right === 0 ? undefined : Math.trunc(left / right); break
      }
    }
  }

  const v = expr(0)
  return pos === tokens.length ? v : undefined
}

function isPowerOfTwo(v: number): boolean {
  return v > 0 && Number.isInteger(Math.log2(v))
}

/**
 * Builds a lookup table from INAV's `inav_enums.json`
 * (`{ enums: { name: { MEMBER: "value" | ["value", "condition"] } } }`).
 */
export function loadEnums(json: unknown): EnumTable {
  const table: EnumTable = new Map()
  const root = (json as { enums?: Record<string, Record<string, unknown>> } | null)?.enums
  if (!root || typeof root !== 'object') return table

  for (const [enumName, members] of Object.entries(root)) {
    if (!members || typeof members !== 'object') continue
    const entries: EnumEntry[] = []
    const local = new Map<string, number>()
    let prev: number | undefined = -1
    for (const [member, rawValue] of Object.entries(members)) {
      if (member === '_source') continue
      const text = Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue ?? '')
      let value: number | undefined
      if (text.trim() === '') value = prev === undefined ? undefined : prev + 1
      else value = evalExpr(text.replace(/(\d)[uUlL]+\b/g, '$1'), (id) => local.get(id))
      prev = value
      if (value === undefined || !Number.isFinite(value)) continue
      local.set(member, value)
      entries.push({ name: member, value })
    }
    if (entries.length === 0) continue
    const byValue = new Map<number, string>()
    // The first name wins so aliases like FOO_MAX = FOO_LAST do not hide the real name.
    for (const e of entries) if (!byValue.has(e.value)) byValue.set(e.value, e.name)
    const nonZero = entries.filter((e) => e.value !== 0)
    const singleBits = nonZero.filter((e) => isPowerOfTwo(e.value))
    table.set(enumName, {
      name: enumName,
      entries,
      byValue,
      isFlags: singleBits.length >= 2 && singleBits.length >= nonZero.length * 0.6
    })
  }
  return table
}

/** Single-bit members of a flags enum, lowest bit first. */
export function flagEntries(def: EnumDef): EnumEntry[] {
  const seen = new Set<number>()
  return def.entries
    .filter((e) => isPowerOfTwo(e.value) && !seen.has(e.value) && !!seen.add(e.value))
    .sort((a, b) => a.value - b.value)
}
