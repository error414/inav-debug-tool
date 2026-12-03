import type { MspProto, MspType } from './types'

const DOLLAR = 0x24
const CH_M = 0x4d
const CH_X = 0x58
const V1_JUMBO_SIZE = 255
const V1_V2_FRAME_ID = 255

export interface MspFrame {
  proto: MspProto
  type: MspType
  code: number
  flags: number
  payload: Uint8Array
  crcOk: boolean
  raw: Uint8Array
}

export type Segment = { kind: 'msp'; frame: MspFrame } | { kind: 'raw'; bytes: Uint8Array }

export function crc8DvbS2(crc: number, byte: number): number {
  crc ^= byte
  for (let i = 0; i < 8; i++) {
    crc = crc & 0x80 ? ((crc << 1) ^ 0xd5) & 0xff : (crc << 1) & 0xff
  }
  return crc
}

function crc8Range(buf: Uint8Array, from: number, to: number): number {
  let crc = 0
  for (let i = from; i < to; i++) crc = crc8DvbS2(crc, buf[i])
  return crc
}

function xorRange(buf: Uint8Array, from: number, to: number): number {
  let x = 0
  for (let i = from; i < to; i++) x ^= buf[i]
  return x
}

const TYPE_CHARS: Record<MspType, number> = { request: 0x3c, response: 0x3e, error: 0x21 }

function typeFromChar(c: number): MspType | null {
  if (c === 0x3c) return 'request'
  if (c === 0x3e) return 'response'
  if (c === 0x21) return 'error'
  return null
}

export interface EncodeOptions {
  proto: 'v1' | 'v2' | 'v2overv1'
  type: MspType
  code: number
  flags?: number
  payload: Uint8Array
}

function v2Body(code: number, flags: number, payload: Uint8Array): Uint8Array {
  if (payload.length > 0xffff) throw new Error('MSPv2 payload is limited to 65535 bytes')
  const body = new Uint8Array(6 + payload.length)
  body[0] = flags & 0xff
  body[1] = code & 0xff
  body[2] = (code >> 8) & 0xff
  body[3] = payload.length & 0xff
  body[4] = (payload.length >> 8) & 0xff
  body.set(payload, 5)
  body[body.length - 1] = crc8Range(body, 0, body.length - 1)
  return body
}

/** Encodes one MSP frame. MSPv1 payloads of 255+ bytes automatically use the jumbo format. */
export function encodeMsp(opts: EncodeOptions): Uint8Array {
  const { proto, type, code, payload } = opts
  const flags = opts.flags ?? 0
  if (!Number.isInteger(code) || code < 0 || code > 0xffff) throw new Error('MSP code must be 0-65535')
  const typeChar = TYPE_CHARS[type]

  if (proto === 'v2') {
    const body = v2Body(code, flags, payload)
    const out = new Uint8Array(3 + body.length)
    out[0] = DOLLAR
    out[1] = CH_X
    out[2] = typeChar
    out.set(body, 3)
    return out
  }

  let v1Code = code
  let v1Payload = payload
  if (proto === 'v2overv1') {
    v1Code = V1_V2_FRAME_ID
    v1Payload = v2Body(code, flags, payload)
  } else if (code > 254) {
    throw new Error('MSPv1 can only carry codes 0-254, use MSPv2')
  }

  const jumbo = v1Payload.length >= V1_JUMBO_SIZE
  if (v1Payload.length > 0xffff) throw new Error('Payload is too long')
  const out = new Uint8Array((jumbo ? 8 : 6) + v1Payload.length)
  out[0] = DOLLAR
  out[1] = CH_M
  out[2] = typeChar
  out[3] = jumbo ? V1_JUMBO_SIZE : v1Payload.length
  out[4] = v1Code
  let p = 5
  if (jumbo) {
    out[p++] = v1Payload.length & 0xff
    out[p++] = (v1Payload.length >> 8) & 0xff
  }
  out.set(v1Payload, p)
  out[out.length - 1] = xorRange(out, 3, out.length - 1)
  return out
}

type TryResult = { status: 'frame'; frame: MspFrame; length: number } | { status: 'incomplete' } | { status: 'invalid' }

function tryParse(buf: Uint8Array): TryResult {
  // buf[0] is '$'
  if (buf.length < 2) return { status: 'incomplete' }
  const kind = buf[1]
  if (kind !== CH_M && kind !== CH_X) return { status: 'invalid' }
  if (buf.length < 3) return { status: 'incomplete' }
  const type = typeFromChar(buf[2])
  if (!type) return { status: 'invalid' }

  if (kind === CH_X) {
    if (buf.length < 8) return { status: 'incomplete' }
    const size = buf[6] | (buf[7] << 8)
    const total = 9 + size
    if (buf.length < total) return { status: 'incomplete' }
    const raw = buf.slice(0, total)
    return {
      status: 'frame',
      length: total,
      frame: {
        proto: 'v2',
        type,
        flags: raw[3],
        code: raw[4] | (raw[5] << 8),
        payload: raw.slice(8, 8 + size),
        crcOk: crc8Range(raw, 3, total - 1) === raw[total - 1],
        raw
      }
    }
  }

  if (buf.length < 5) return { status: 'incomplete' }
  let size = buf[3]
  const code = buf[4]
  let payloadAt = 5
  const jumbo = size === V1_JUMBO_SIZE
  if (jumbo) {
    if (buf.length < 7) return { status: 'incomplete' }
    size = buf[5] | (buf[6] << 8)
    payloadAt = 7
  }
  const total = payloadAt + size + 1
  if (buf.length < total) return { status: 'incomplete' }
  const raw = buf.slice(0, total)
  const v1Payload = raw.slice(payloadAt, payloadAt + size)
  const v1CrcOk = xorRange(raw, 3, total - 1) === raw[total - 1]

  if (code === V1_V2_FRAME_ID && v1Payload.length >= 6) {
    const innerSize = v1Payload[3] | (v1Payload[4] << 8)
    if (innerSize + 6 === v1Payload.length) {
      return {
        status: 'frame',
        length: total,
        frame: {
          proto: 'v2overv1',
          type,
          flags: v1Payload[0],
          code: v1Payload[1] | (v1Payload[2] << 8),
          payload: v1Payload.slice(5, 5 + innerSize),
          crcOk: v1CrcOk && crc8Range(v1Payload, 0, v1Payload.length - 1) === v1Payload[v1Payload.length - 1],
          raw
        }
      }
    }
  }

  return {
    status: 'frame',
    length: total,
    frame: { proto: jumbo ? 'v1jumbo' : 'v1', type, flags: 0, code, payload: v1Payload, crcOk: v1CrcOk, raw }
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/**
 * Splits a byte stream into MSP frames and non-MSP ("raw") runs without losing a single byte:
 * concatenating the bytes of all returned segments (plus `flush()`) reproduces the input exactly.
 */
export class MspStreamSplitter {
  private pending: Uint8Array = new Uint8Array(0)

  /** Bytes of a not yet completed frame that are being held back. */
  get pendingLength(): number {
    return this.pending.length
  }

  feed(chunk: Uint8Array): Segment[] {
    let buf = concat(this.pending, chunk)
    this.pending = new Uint8Array(0)
    const out: Segment[] = []
    let rawStart = 0
    let pos = 0

    const pushRaw = (end: number): void => {
      if (end > rawStart) out.push({ kind: 'raw', bytes: buf.slice(rawStart, end) })
    }

    while (pos < buf.length) {
      if (buf[pos] !== DOLLAR) {
        pos++
        continue
      }
      const res = tryParse(buf.subarray(pos))
      if (res.status === 'invalid') {
        pos++
        continue
      }
      pushRaw(pos)
      if (res.status === 'incomplete') {
        this.pending = buf.slice(pos)
        buf = buf.subarray(0, pos)
        rawStart = pos
        break
      }
      out.push({ kind: 'msp', frame: res.frame })
      pos += res.length
      rawStart = pos
    }
    pushRaw(buf.length)
    return out
  }

  /** Gives up on a partial frame (e.g. after a timeout) and returns its bytes as raw data. */
  flush(): Segment[] {
    if (this.pending.length === 0) return []
    const bytes = this.pending
    this.pending = new Uint8Array(0)
    // The first byte is a '$' that did not turn into a frame; anything after it may still hold one.
    const rest = this.feed(bytes.subarray(1))
    const head: Segment = { kind: 'raw', bytes: bytes.slice(0, 1) }
    if (rest.length && rest[0].kind === 'raw') {
      rest[0] = { kind: 'raw', bytes: concat(head.bytes, rest[0].bytes) }
      return rest
    }
    return [head, ...rest]
  }
}

export function toHex(bytes: Uint8Array, sep = ' '): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) {
    if (i && sep) s += sep
    s += bytes[i].toString(16).padStart(2, '0').toUpperCase()
  }
  return s
}

/** Parses "DE AD be ef", "0xDE,0xAD" or "deadbeef". Returns null when the text is not valid hex. */
export function parseHex(text: string): Uint8Array | null {
  const cleaned = text.replace(/0x/gi, '').replace(/[\s,;:_-]+/g, '')
  if (cleaned.length % 2 !== 0 || /[^0-9a-f]/i.test(cleaned)) return null
  const out = new Uint8Array(cleaned.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(cleaned.substr(i * 2, 2), 16)
  return out
}
