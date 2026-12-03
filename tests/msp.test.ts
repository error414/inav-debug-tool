import { describe, expect, it } from 'vitest'
import { crc8DvbS2, encodeMsp, MspStreamSplitter, parseHex, toHex, type Segment } from '@shared/msp'

const bytesOf = (segs: Segment[]): number[] => segs.flatMap((s) => Array.from(s.kind === 'msp' ? s.frame.raw : s.bytes))

describe('encodeMsp', () => {
  it('encodes the well known MSPv1 MSP_API_VERSION request', () => {
    expect(toHex(encodeMsp({ proto: 'v1', type: 'request', code: 1, payload: new Uint8Array(0) }))).toBe('24 4D 3C 00 01 01')
  })

  it('encodes the MSPv2 example from the protocol documentation', () => {
    // "$X>" flag 0xA5, function 0x4242, size 0x0012, payload "Hello flying world", crc 0x82
    const payload = Uint8Array.from('Hello flying world', (c) => c.charCodeAt(0))
    const frame = encodeMsp({ proto: 'v2', type: 'response', code: 0x4242, flags: 0xa5, payload })
    expect(toHex(frame.subarray(0, 8))).toBe('24 58 3E A5 42 42 12 00')
    expect(frame[frame.length - 1]).toBe(0x82)
  })

  it('uses CRC-8/DVB-S2 (check value 0xBC for "123456789")', () => {
    let crc = 0
    for (const c of '123456789') crc = crc8DvbS2(crc, c.charCodeAt(0))
    expect(crc).toBe(0xbc)
  })

  it('refuses codes above 254 for MSPv1', () => {
    expect(() => encodeMsp({ proto: 'v1', type: 'request', code: 0x2000, payload: new Uint8Array(0) })).toThrow()
  })
})

describe('MspStreamSplitter', () => {
  const protos = ['v1', 'v2', 'v2overv1'] as const

  it.each(protos)('round-trips %s frames', (proto) => {
    const payload = Uint8Array.from([1, 2, 3, 0x24, 0x4d, 0x3c, 250])
    const frame = encodeMsp({ proto, type: 'response', code: 100, flags: proto === 'v1' ? 0 : 5, payload })
    const segs = new MspStreamSplitter().feed(frame)
    expect(segs).toHaveLength(1)
    const seg = segs[0]
    if (seg.kind !== 'msp') throw new Error('expected a frame')
    expect(seg.frame).toMatchObject({ proto, type: 'response', code: 100, crcOk: true, flags: proto === 'v1' ? 0 : 5 })
    expect(Array.from(seg.frame.payload)).toEqual(Array.from(payload))
  })

  it('handles jumbo MSPv1 frames', () => {
    const payload = new Uint8Array(700).map((_, i) => i & 0xff)
    const frame = encodeMsp({ proto: 'v1', type: 'response', code: 71, payload })
    const segs = new MspStreamSplitter().feed(frame)
    expect(segs[0]).toMatchObject({ kind: 'msp', frame: { proto: 'v1jumbo', code: 71, crcOk: true } })
    expect(segs[0].kind === 'msp' && segs[0].frame.payload.length).toBe(700)
  })

  it('reassembles frames fed byte by byte and keeps non-MSP bytes', () => {
    const a = encodeMsp({ proto: 'v1', type: 'request', code: 101, payload: new Uint8Array(0) })
    const b = encodeMsp({ proto: 'v2', type: 'response', code: 0x2000, payload: Uint8Array.from([9, 8, 7]) })
    const noise = Uint8Array.from('# status\r\n$ not msp $M?', (c) => c.charCodeAt(0))
    const stream = Uint8Array.from([...noise, ...a, ...noise, ...b, 0x24])
    const splitter = new MspStreamSplitter()
    const segs: Segment[] = []
    for (const byte of stream) segs.push(...splitter.feed(Uint8Array.of(byte)))
    expect(splitter.pendingLength).toBe(1)
    segs.push(...splitter.flush())
    expect(bytesOf(segs)).toEqual(Array.from(stream))
    const frames = segs.filter((s) => s.kind === 'msp')
    expect(frames.map((s) => s.kind === 'msp' && s.frame.code)).toEqual([101, 0x2000])
  })

  it('reports a bad checksum but still returns the frame bytes', () => {
    const frame = encodeMsp({ proto: 'v1', type: 'request', code: 1, payload: Uint8Array.of(1) })
    frame[frame.length - 1] ^= 0xff
    const segs = new MspStreamSplitter().feed(frame)
    expect(segs[0]).toMatchObject({ kind: 'msp', frame: { crcOk: false } })
  })

  it('recovers frames hidden behind a stalled partial frame on flush', () => {
    const good = encodeMsp({ proto: 'v1', type: 'request', code: 3, payload: new Uint8Array(0) })
    // "$M<" announcing 200 payload bytes that never arrive, then a real frame.
    const stream = Uint8Array.from([0x24, 0x4d, 0x3c, 200, 5, ...good])
    const splitter = new MspStreamSplitter()
    expect(splitter.feed(stream)).toEqual([])
    const segs = splitter.flush()
    expect(bytesOf(segs)).toEqual(Array.from(stream))
    expect(segs.some((s) => s.kind === 'msp' && s.frame.code === 3)).toBe(true)
  })
})

describe('parseHex', () => {
  it('accepts common notations', () => {
    expect(Array.from(parseHex('DE ad,0xBE:ef')!)).toEqual([0xde, 0xad, 0xbe, 0xef])
    expect(parseHex('abc')).toBeNull()
    expect(parseHex('zz')).toBeNull()
    expect(parseHex('')!.length).toBe(0)
  })
})
