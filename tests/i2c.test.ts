import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BridgeClient,
  BridgeParser,
  Cmd,
  crc16,
  decodeStats,
  encodeDeviceAdd,
  encodeFrame,
  encodeMemRead,
  encodeTiming,
  I2cKind,
  MemSpace,
  NO_DELAYS,
  Status,
  TraceDecoder,
  type BridgeFrame
} from '@shared/i2cBridge'
import { buildResetImage, buildWriteMask, I2C_DEVICE_TYPES, newI2cDevice, nonDefaultRuns, SSD1306_MEM_SIZE, SSD1306_STATE_OFFSET, validateDevices, type I2cDeviceType } from '@shared/i2cDevices'
import { decodeSsd1306State, renderSsd1306, SSD1306_HEIGHT, SSD1306_WIDTH } from '@shared/ssd1306'

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0))

describe('bridge framing', () => {
  it('uses CRC-16/CCITT-FALSE (check value 0x29B1 for "123456789")', () => {
    expect(crc16(ascii('123456789'))).toBe(0x29b1)
  })

  it('lays a frame out as sync, cmd, seq, length, payload, CRC', () => {
    const frame = encodeFrame(Cmd.DEV_ONLINE, 7, Uint8Array.of(0x3c, 1))
    expect(Array.from(frame.subarray(0, 8))).toEqual([0xa5, 0x5a, 0x13, 7, 2, 0, 0x3c, 1])
    const crc = crc16(frame.subarray(2, 8))
    expect(Array.from(frame.subarray(8))).toEqual([crc & 0xff, crc >> 8])
  })

  it('finds frames in a stream cut at arbitrary places, between boot messages and corrupted frames', () => {
    const a = encodeFrame(0x81, 1, Uint8Array.of(0, 1, 2, 3))
    const b = encodeFrame(Cmd.EVT_TRACE, 2, new Uint8Array(300).fill(0xa5))
    const broken = encodeFrame(0x82, 3, Uint8Array.of(9, 9))
    broken[7] ^= 0xff
    const c = encodeFrame(0x84, 4)
    const stream = Uint8Array.from([...ascii('ets Jun  8 2016 00:22:57\r\n\xa5'), ...a, ...b, ...broken, 0xa5, ...c])
    for (const step of [1, 7, 64, stream.length]) {
      const parser = new BridgeParser()
      const frames: BridgeFrame[] = []
      for (let at = 0; at < stream.length; at += step) frames.push(...parser.feed(stream.subarray(at, at + step)))
      expect(frames.map((f) => [f.cmd, f.seq, f.payload.length])).toEqual([
        [0x81, 1, 4],
        [Cmd.EVT_TRACE, 2, 300],
        [0x84, 4, 0]
      ])
    }
  })

  it('encodes the device description the firmware expects', () => {
    const timing = { addrStretchUs: 1, writeStretchUs: 2, readStretchUs: 3, busyAfterWriteUs: 5000, powerOnUs: 70000, sdaDelayNs: 300 }
    const p = encodeDeviceAdd({ address: 0x50, kind: I2cKind.REGMAP, regAddrBytes: 2, autoIncrement: true, memSize: 4096, timing })
    expect(Array.from(p.subarray(0, 6))).toEqual([0x50, 0, 2, 1, 0x00, 0x10])
    expect(Array.from(p.subarray(6))).toEqual(Array.from(encodeTiming(timing)))
    expect(Array.from(encodeTiming(timing).subarray(12, 24))).toEqual([0x88, 0x13, 0, 0, 0x70, 0x11, 0x01, 0, 0x2c, 0x01, 0, 0])
    expect(Array.from(encodeMemRead(0x3c, MemSpace.MEMORY, 0x0102, 0x0420, 6))).toEqual([0x3c, 0, 2, 1, 0x20, 4, 6, 0, 0, 0])
  })

  it('decodes bus statistics', () => {
    const data = new Uint8Array(22 + 22)
    const v = new DataView(data.buffer)
    v.setUint32(0, 1234, true)
    v.setUint32(8, 2, true)
    data[20] = 1
    data[21] = 1
    data[22] = 0x3c
    data[23] = 1
    v.setUint32(24, 0x01000002, true)
    v.setUint32(32, 77, true)
    const stats = decodeStats(data)
    expect(stats).toMatchObject({ starts: 1234, timeouts: 2, traceOn: true })
    expect(stats.devices).toEqual([{ address: 0x3c, online: true, seq: 0x01000002, transactions: 0, bytesWritten: 77, bytesRead: 0, busyNacks: 0 }])
  })
})

describe('bus trace', () => {
  const entry = (type: number, ack: boolean, data: number): number => ((type << 24) | ((ack ? 1 : 0) << 16) | data) >>> 0
  const payload = (entries: number[]): Uint8Array => {
    const out = new Uint8Array(4 + entries.length * 4)
    const v = new DataView(out.buffer)
    entries.forEach((e, i) => v.setUint32(4 + i * 4, e, true))
    return out
  }

  it('groups entries into addressed records, also when a frame ends in the middle of one', () => {
    const decoder = new TraceDecoder(240)
    // write pointer 0x05 to 0x50, repeated START, read one byte; then an address nobody answers
    const first = decoder.feed(payload([entry(1, true, 0xa0), 937500, entry(2, true, 0x05), entry(1, true, 0xa1)]))
    expect(first).toEqual([{ id: 1, timeUs: 1_000_000, address: 0x50, read: false, acked: true, bytes: [5], lastNacked: false, end: 'restart' }])
    const rest = decoder.feed(payload([937600, entry(3, false, 0x77), entry(4, false, 0), entry(1, false, 0x44), 940000, entry(5, false, 0)]))
    expect(rest.map((r) => [r.address, r.read, r.acked, r.bytes, r.lastNacked, r.end])).toEqual([
      [0x50, true, true, [0x77], true, 'stop'],
      [0x22, false, false, [], false, 'timeout']
    ])
    expect(Math.round(rest[0].timeUs - first[0].timeUs)).toBe(107)
  })

  it('keeps time running when the 32-bit counter of the bridge wraps', () => {
    const decoder = new TraceDecoder(256)
    const a = decoder.feed(payload([entry(1, true, 0x78), 0xfffffff0, entry(4, false, 0)]))
    const b = decoder.feed(payload([entry(1, true, 0x78), 0x10, entry(4, false, 0)]))
    expect(b[0].timeUs - a[0].timeUs).toBe(0x20)
  })
})

describe('device definitions', () => {
  const eeprom: I2cDeviceType = {
    id: 'test',
    name: 'Test sensor',
    description: '',
    icon: 'memory',
    kind: I2cKind.REGMAP,
    addresses: [0x68, 0x69],
    memSize: 128,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: [
      { name: 'WHO_AM_I', offset: 0x75, size: 1, access: 'ro', reset: [0x68] },
      { name: 'PWR_MGMT', offset: 0x6b, size: 2, access: 'rw', reset: [0x40] },
      { name: 'CONFIG', offset: 0x1a, size: 1, access: 0x3f }
    ],
    timing: { ...NO_DELAYS }
  }

  it('turns the register list into a write mask and a reset image', () => {
    const mask = buildWriteMask(eeprom)
    expect([mask[0x75], mask[0x6b], mask[0x6c], mask[0x1a], mask[0x00]]).toEqual([0x00, 0xff, 0xff, 0x3f, 0x00])
    const image = buildResetImage(eeprom)
    expect([image[0x75], image[0x6b], image[0x6c]]).toEqual([0x68, 0x40, 0x00])
    expect(() => buildWriteMask({ ...eeprom, registers: [{ name: 'X', offset: 127, size: 2, access: 'rw' }] })).toThrow(/outside/)
  })

  it('sends only the parts of an image that differ from what the bridge starts with', () => {
    const runs = nonDefaultRuns(buildWriteMask(eeprom), 0x00, 64)
    expect(runs.map((r) => [r.offset, Array.from(r.bytes)])).toEqual([
      [0x1a, [0x3f]],
      [0x6b, [0xff, 0xff]]
    ])
    const big = new Uint8Array(200).fill(1)
    const parts = nonDefaultRuns(big, 0, 64)
    expect(parts.map((r) => [r.offset, r.bytes.length])).toEqual([
      [0, 64],
      [64, 64],
      [128, 64],
      [192, 8]
    ])
    // a short gap is bridged, a long one is not
    const gaps = new Uint8Array(40)
    gaps[0] = gaps[5] = gaps[30] = 9
    expect(nonDefaultRuns(gaps, 0, 64).map((r) => [r.offset, r.bytes.length])).toEqual([
      [0, 6],
      [30, 1]
    ])
  })

  it('gives a new device a free address and rejects impossible buses', () => {
    const type = I2C_DEVICE_TYPES[0]
    const a = newI2cDevice(type, [])
    const b = newI2cDevice(type, [a.address])
    expect([a.address, b.address]).toEqual([0x3c, 0x3d])
    expect(validateDevices([a, b])).toBeNull()
    expect(validateDevices([a, { ...b, address: 0x3c }])).toMatch(/share/)
    expect(validateDevices([{ ...a, address: 0x03 }])).toMatch(/not a usable/)
  })
})

describe('SSD1306 picture', () => {
  const blank = (): Uint8Array => {
    const mem = new Uint8Array(SSD1306_MEM_SIZE)
    const s = mem.subarray(SSD1306_STATE_OFFSET)
    s[0] = 1 // display on
    s[14] = 63 // multiplex
    return mem
  }
  const lit = (px: Uint8Array): [number, number][] => {
    const out: [number, number][] = []
    px.forEach((v, i) => v && out.push([i % SSD1306_WIDTH, Math.floor(i / SSD1306_WIDTH)]))
    return out
  }

  it('shows nothing while the display sleeps', () => {
    const mem = blank()
    mem.fill(0xff, 0, 1024)
    mem[SSD1306_STATE_OFFSET] = 0
    expect(lit(renderSsd1306(mem))).toEqual([])
  })

  it('is upright with segment re-map and COM scan decrement, the way display modules are initialised', () => {
    const mem = blank()
    const s = mem.subarray(SSD1306_STATE_OFFSET)
    s[12] = 1
    s[13] = 1
    // The bridge stores column c at segment 127 - c while re-map is on. Column 2, page 1, bit 3 = pixel (2, 11).
    mem[1 * 128 + (127 - 2)] = 0x08
    expect(lit(renderSsd1306(mem))).toEqual([[2, 11]])
    // Without COM scan decrement the picture is upside down, start line scrolls it up.
    s[13] = 0
    expect(lit(renderSsd1306(mem))).toEqual([[2, 63 - 11]])
    s[13] = 1
    s[11] = 8
    expect(lit(renderSsd1306(mem))).toEqual([[2, 3]])
  })

  it('applies inversion, "entire display on" and the multiplex ratio', () => {
    const mem = blank()
    const s = mem.subarray(SSD1306_STATE_OFFSET)
    s[13] = 1
    s[2] = 1
    expect(lit(renderSsd1306(mem)).length).toBe(128 * 64)
    s[2] = 0
    s[3] = 1
    s[14] = 31
    const px = lit(renderSsd1306(mem))
    expect(px.length).toBe(128 * 32)
    expect(decodeSsd1306State(mem)).toMatchObject({ displayOn: true, entireOn: true, multiplex: 31, comScanDec: true })
  })
})

// ---------------------------------------------------------------------------------------------------------------
// The app's client against the real firmware code, built for the PC with a simulated bus and flight controller:
//   cd firmware && pio run -e sim
// ---------------------------------------------------------------------------------------------------------------

const simExe = resolve('firmware/.pio/build/sim', process.platform === 'win32' ? 'program.exe' : 'program')

describe.skipIf(!existsSync(simExe))('bridge firmware (PC build)', () => {
  let sim: ChildProcessWithoutNullStreams
  let client: BridgeClient
  const ssd = I2C_DEVICE_TYPES.find((t) => t.id === 'ssd1306')!

  beforeAll(() => {
    sim = spawn(simExe, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    client = new BridgeClient((bytes) => sim.stdin.write(bytes))
    sim.stdout.on('data', (d: Buffer) => client.feed(d))
  })
  afterAll(() => {
    sim.stdin.end()
    sim.kill()
  })

  it('answers HELLO', async () => {
    const info = await client.hello(2000)
    expect(info).toMatchObject({ protocol: 1, chip: 0, maxAtomicWrite: 64, maxMemory: 4096 })
    expect(info.kinds).toBeGreaterThan(I2cKind.SSD1306)
  })

  it('simulates an SSD1306 the flight controller draws on, and hands over whole frames', async () => {
    await client.request(Cmd.RESET)
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x3c, kind: ssd.kind, regAddrBytes: 0, autoIncrement: false, memSize: ssd.memSize, timing: ssd.timing }))
    const before = await client.readMemory(0x3c, 0, ssd.memSize)
    expect(decodeSsd1306State(before!.data)).toMatchObject({ displayOn: false, contrast: 0x7f, commandCount: 0 })
    expect(await client.readMemory(0x3c, 0, ssd.memSize, before!.seq)).toBeNull()

    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x3c, 1))
    // The simulated flight controller probes the bus every 200 ms, initialises the display and redraws at 10 Hz.
    let seen = 0
    let lastSeq = before!.seq
    const deadline = Date.now() + 8000
    while (seen < 40 && Date.now() < deadline) {
      const mem = await client.readMemory(0x3c, 0, ssd.memSize, lastSeq)
      if (!mem) continue
      lastSeq = mem.seq
      const state = decodeSsd1306State(mem.data)
      if (!state.displayOn || state.dataCount < 1024) continue
      seen++
      const px = renderSsd1306(mem.data, state)
      const at = (x: number, y: number): number => px[y * SSD1306_WIDTH + x]
      // The frame around the picture is complete in every snapshot taken between two page writes ...
      for (let x = 0; x < SSD1306_WIDTH; x++) expect(at(x, 0) + at(x, SSD1306_HEIGHT - 1)).toBe(2)
      for (let y = 0; y < SSD1306_HEIGHT; y++) expect(at(0, y) + at(127, y)).toBe(2)
      // ... the letter "I" of the title is where the flight controller drew it, not mirrored or flipped ...
      expect([at(9, 8), at(10, 8), at(11, 8), at(10, 11), at(8, 11), at(12, 11)]).toEqual([1, 1, 1, 1, 0, 0])
      // ... and the part of the bouncing box inside one display page is never torn: a page is one transaction.
      let boxColumns = 0
      for (let x = 1; x < 127; x++) {
        const column = [50, 51, 52, 53, 54, 55].map((y) => at(x, y))
        expect(new Set(column).size).toBe(1)
        boxColumns += column[0]
      }
      expect(boxColumns).toBe(12)
    }
    expect(seen).toBe(40)

    const stats = await client.stats()
    expect(stats.devices).toHaveLength(1)
    expect(stats.devices[0]).toMatchObject({ address: 0x3c, online: true, busyNacks: 0 })
    expect(stats.devices[0].bytesWritten).toBeGreaterThan(1024)
    expect(stats.timeouts).toBe(0)
  }, 15000)

  it('lets the app change device memory in pieces the bridge applies atomically', async () => {
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x50, kind: I2cKind.REGMAP, regAddrBytes: 1, autoIncrement: true, memSize: 256, timing: NO_DELAYS }))
    const image = Uint8Array.from({ length: 256 }, (_, i) => i ^ 0x5a)
    await client.writeMemory(0x50, 0, image, info.maxAtomicWrite)
    await client.writeMemory(0x50, 0x10, new Uint8Array(16), info.maxAtomicWrite, MemSpace.WRITE_MASK)
    expect(Array.from((await client.readMemory(0x50, 0, 256))!.data)).toEqual(Array.from(image))
    const mask = await client.readMemory(0x50, 0x0f, 18, undefined, MemSpace.WRITE_MASK)
    expect(Array.from(mask!.data)).toEqual([0xff, ...new Array<number>(16).fill(0), 0xff])

    expect((await client.raw(Cmd.MEM_WRITE, Uint8Array.of(0x50, 0, 0xff, 0, 1, 2))).status).toBe(Status.RANGE)
    expect((await client.raw(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x50, kind: 0, regAddrBytes: 1, autoIncrement: true, memSize: 16, timing: NO_DELAYS }))).status).toBe(Status.EXISTS)
    await expect(client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x51))).rejects.toThrow(/no such device/)
  })

  it('streams the bus trace', async () => {
    const info = await client.hello()
    const decoder = new TraceDecoder(info.ticksPerUs)
    const records: ReturnType<TraceDecoder['feed']> = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) records.push(...decoder.feed(frame.payload))
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    const deadline = Date.now() + 5000
    while (records.length < 40 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    await client.request(Cmd.TRACE, Uint8Array.of(0))
    expect(records.length).toBeGreaterThanOrEqual(40)
    // Everything the simulated flight controller sends goes to the display: commands one by one, pixels a page at a time.
    for (const r of records) expect(r).toMatchObject({ address: 0x3c, read: false, acked: true, end: 'stop' })
    const sizes = new Set(records.map((r) => r.bytes.length))
    expect([...sizes].sort((a, b) => a - b)).toEqual([2, 129])
    expect(records.find((r) => r.bytes.length === 129)!.bytes[0]).toBe(0x40)
    for (let i = 1; i < records.length; i++) expect(records[i].timeUs).toBeGreaterThan(records[i - 1].timeUs)
  }, 10000)
})
