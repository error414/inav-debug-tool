import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BridgeClient,
  BridgeParser,
  Cmd,
  crc16,
  decodeHold,
  decodeStats,
  encodeHold,
  HOLD_RELEASE,
  encodeDeviceAdd,
  encodeFault,
  encodeFrame,
  encodeMemRead,
  encodeTiming,
  I2cFault,
  I2cKind,
  MemSpace,
  NO_DELAYS,
  Status,
  TraceDecoder,
  encodeMeasure,
  encodePaging,
  encodeReadClear,
  encodeRegWidth,
  encodeWriteClear,
  type BridgeFrame
} from '@shared/i2cBridge'
import { buildResetImage, buildWriteMask, decodePcf8574, defaultGenerator, deviceFaults, deviceParamsAt, deviceType, hasGenerators, I2C_DEVICE_TYPES, PCF8574_INPUTS, newI2cDevice, nonDefaultRuns, oledMemSize, oledRamSize, SH1106_GEOMETRY, SH1107_GEOMETRY, SSD1306_GEOMETRY, SSD1306_MEM_SIZE, SSD1306_STATE_OFFSET, SSD1306_UNKNOWN_OFFSET, validateDevices, type I2cDeviceType } from '@shared/i2cDevices'
import { BMP280_NEXT, BMP280_REG, bmp280Behaviour, bmp280Compensate, bmp280MeasureUs, bmp280Raw, decodeBmp280 } from '@shared/bmp280'
import { decodeIst8310, IST8310_NEXT, IST8310_REG, ist8310Behaviour, ist8310Raw } from '@shared/ist8310'
import { decodeQmc5883l, QMC5883L_NEXT, QMC5883L_REG, qmc5883lBehaviour, qmc5883lPeriodUs, qmc5883lRaw } from '@shared/qmc5883l'
import { airspeedMs, decodeMs4525, ms4525Behaviour, ms4525PressureRaw, ms4525TemperatureRaw } from '@shared/ms4525'
import { decodeLm75, lm75Behaviour, lm75Raw, lm75Temperature } from '@shared/lm75'
import { decodeEvo, describeEvo, EVO_CMD, EVO_MEM_SIZE, evoAnswer, evoBehaviour, evoCrc8, evoDistanceRaw } from '@shared/terarangerEvo'
import { decodeOledState, decodeSsd1306State, renderOled, renderSsd1306, SSD1306_HEIGHT, SSD1306_WIDTH } from '@shared/ssd1306'
import { decodeVl53l0x, VL53L0X_NEXT, VL53L0X_REG, vl53l0xBehaviour, vl53l0xBudgetUs, vl53l0xRangeRaw, vl53l0xResult } from '@shared/vl53l0x'

import { I2cRemote } from '../src/main/i2cRemote'
import { I2cSimulator } from '../src/main/i2cSim'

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
    expect(stats).toMatchObject({ starts: 1234, timeouts: 2, traceOn: true, listenOnly: false })
    data[20] = 2
    expect(decodeStats(data)).toMatchObject({ traceOn: false, listenOnly: true })
    expect(stats.devices).toEqual([{ address: 0x3c, online: true, seq: 0x01000002, transactions: 0, bytesWritten: 77, bytesRead: 0, busyNacks: 0, faultNacks: 0 }])
  })

  it('decodes the longer device records of firmware 0.5 and describes a fault to it', () => {
    const data = new Uint8Array(22 + 2 * 26)
    const v = new DataView(data.buffer)
    data[21] = 2
    data[22] = 0x76
    v.setUint32(22 + 22, 9, true)
    data[22 + 26] = 0x0e
    v.setUint32(22 + 26 + 18, 3, true)
    expect(decodeStats(data).devices.map((d) => [d.address, d.busyNacks, d.faultNacks])).toEqual([
      [0x76, 0, 9],
      [0x0e, 3, 0]
    ])
    expect(Array.from(encodeFault(0x76, I2cFault.NO_ANSWER, 3, 1000))).toEqual([0x76, 0, 3, 0, 0xe8, 0x03])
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
    expect(first).toEqual([{ id: 1, timeUs: 1_000_000, address: 0x50, read: false, acked: true, foreign: false, bytes: [5], lastNacked: false, end: 'restart' }])
    const rest = decoder.feed(payload([937600, entry(3, false, 0x77), entry(4, false, 0), entry(1, false, 0x44), 940000, entry(5, false, 0)]))
    expect(rest.map((r) => [r.address, r.read, r.acked, r.bytes, r.lastNacked, r.end])).toEqual([
      [0x50, true, true, [0x77], true, 'stop'],
      [0x22, false, false, [], false, 'timeout']
    ])
    expect(Math.round(rest[0].timeUs - first[0].timeUs)).toBe(107)
  })

  it('tells apart what another device on the bus answered, and sees a byte it refused', () => {
    const decoder = new TraceDecoder(240)
    const other = (type: number, data: number): number => ((type << 24) | (3 << 16) | data) >>> 0
    // a real device at 0x1E: pointer write, read of two bytes; then a write whose second byte it does not take
    const records = decoder.feed(
      payload([other(1, 0x3c), 100, entry(2, true, 0x03), other(1, 0x3d), 200, entry(3, true, 0xde), entry(3, false, 0xad), entry(4, false, 0), other(1, 0x3c), 300, entry(2, true, 0x01), entry(2, false, 0x02), entry(4, false, 0)])
    )
    expect(records.map((r) => [r.address, r.read, r.acked, r.foreign, r.bytes, r.lastNacked, r.end])).toEqual([
      [0x1e, false, true, true, [0x03], false, 'restart'],
      [0x1e, true, true, true, [0xde, 0xad], true, 'stop'],
      [0x1e, false, true, true, [0x01, 0x02], true, 'stop']
    ])
  })

  it('reports where a line hold began and ended, between the transactions around it', () => {
    const decoder = new TraceDecoder(256)
    const records = decoder.feed(payload([entry(1, true, 0x1a), 1000, entry(4, false, 0), entry(6, true, 1), 2000, entry(6, false, 1), 7000, entry(1, false, 0x1a), 8000, entry(4, false, 0)]))
    expect(records.map((r) => [r.id, r.timeUs, r.hold ?? r.address])).toEqual([
      [1, 1000, 0x0d],
      [2, 2000, { lines: 'sda', begin: true }],
      [3, 7000, { lines: 'sda', begin: false, durationUs: 5000 }],
      [4, 8000, 0x0d]
    ])
    // The end alone (its begin was dropped from the trace) has no duration; both lines at once.
    expect(decoder.feed(payload([entry(6, false, 3), 9000]))[0].hold).toEqual({ lines: 'both', begin: false })
  })

  it('encodes a line hold and decodes its state', () => {
    expect([...encodeHold('scl', 250_000)]).toEqual([2, 0x90, 0xd0, 0x03, 0x00])
    expect([...encodeHold('both', 0, 0x0d)]).toEqual([3, 0, 0, 0, 0, 0x0d])
    expect([...HOLD_RELEASE]).toEqual([0])
    const data = new Uint8Array(19)
    const v = new DataView(data.buffer)
    data.set([3, 1, 2])
    v.setUint32(3, 4, true)
    v.setUint32(7, 12345, true)
    v.setUint32(11, 9, true)
    expect(decodeHold(data)).toEqual({ state: 'active', lines: 'sda', sdaHigh: false, sclHigh: true, count: 4, durationUs: 12345, sclPulses: 9, sdaFalls: 0 })
    data.set([1, 0, 0x80])
    expect(decodeHold(data)).toMatchObject({ state: 'waitingForBus', lines: null, sdaHigh: null, sclHigh: null })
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
    // A new device has no faults; one saved before faults existed, or with an impossible rate, has none either.
    expect(deviceFaults(a).noAnswer.count).toBe(0)
    expect(deviceFaults({ ...a, faults: undefined })).toEqual(deviceFaults(a))
    expect(deviceFaults({ ...a, faults: { noAnswer: { count: 5, of: 3 } } }).noAnswer.count).toBe(0)
    expect(deviceFaults({ ...a, faults: { noAnswer: { count: 1, of: 3 } } }).noAnswer).toEqual({ count: 1, of: 3 })
  })
})

describe('conditions that follow a function', () => {
  const bmp = deviceType('bmp280')!
  const device = { ...newI2cDevice(bmp, []), params: { temperatureC: 20, pressureHpa: 1000 } }

  it('keeps the set values without a function', () => {
    expect(hasGenerators(bmp, device)).toBe(false)
    expect(deviceParamsAt(bmp, device, 123456)).toEqual({ temperatureC: 20, pressureHpa: 1000 })
  })

  it('swings a sine between min and max once per period and leaves the other conditions alone', () => {
    const wave = { ...device, generators: { temperatureC: { fn: 'sine' as const, min: 10, max: 30, periodS: 2 } } }
    expect(hasGenerators(bmp, wave)).toBe(true)
    const at = (ms: number): number => deviceParamsAt(bmp, wave, ms).temperatureC
    expect([at(0), at(500), at(1000), at(1500), at(2000)].map((v) => Number(v.toFixed(6)))).toEqual([20, 30, 20, 10, 20])
    expect(at(250)).toBeCloseTo(20 + 10 * Math.SQRT1_2, 9)
    expect(deviceParamsAt(bmp, wave, 500).pressureHpa).toBe(1000)
    // The sensor follows: what its behaviour writes differs from one moment to the next.
    const mem = buildResetImage(bmp)
    expect(bmp280Behaviour(deviceParamsAt(bmp, wave, 500), mem)).not.toEqual(bmp280Behaviour(deviceParamsAt(bmp, wave, 1500), mem))
  })

  it('ignores a function that makes no sense and offers a wave around the current value', () => {
    const p = bmp.params![0]
    for (const g of [
      { fn: 'sine' as const, min: 30, max: 10, periodS: 2 },
      { fn: 'sine' as const, min: -100, max: 10, periodS: 2 },
      { fn: 'sine' as const, min: 10, max: 30, periodS: 0 },
      { fn: 'constant' as const, min: 10, max: 30, periodS: 2 }
    ]) {
      const odd = { ...device, generators: { temperatureC: g } }
      expect(hasGenerators(bmp, odd)).toBe(false)
      expect(deviceParamsAt(bmp, odd, 500).temperatureC).toBe(20)
    }
    expect(defaultGenerator(p, 20)).toEqual({ fn: 'sine', min: 7.5, max: 32.5, periodS: 2 })
    expect(defaultGenerator(p, 84)).toMatchObject({ min: 71.5, max: 85 })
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

  it('lists the command bytes the controller did not know, oldest first, when the bridge keeps them', () => {
    const mem = blank()
    const s = mem.subarray(SSD1306_STATE_OFFSET)
    expect(decodeSsd1306State(mem).unknownLog).toEqual([])
    s[22] = 2
    mem[SSD1306_UNKNOWN_OFFSET] = 2
    mem.set([0xff, 0xe4], SSD1306_UNKNOWN_OFFSET + 1)
    expect(decodeSsd1306State(mem).unknownLog).toEqual([0xff, 0xe4])
    // 35 so far: the ring went round, the next entry goes to index 3, where the oldest one kept is.
    s[22] = 35
    mem[SSD1306_UNKNOWN_OFFSET] = 3
    mem.fill(0xf0, SSD1306_UNKNOWN_OFFSET + 1, SSD1306_UNKNOWN_OFFSET + 33)
    mem[SSD1306_UNKNOWN_OFFSET + 1 + 2] = 0xe4
    mem[SSD1306_UNKNOWN_OFFSET + 1 + 3] = 0xa9
    const log = decodeSsd1306State(mem).unknownLog!
    expect([log.length, log[0], log[31]]).toEqual([32, 0xa9, 0xe4])
    // Bridge firmware before 0.6 has no such list.
    expect(decodeSsd1306State(mem.subarray(0, 1056))).toMatchObject({ unknownCommands: 35, unknownLog: null })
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

describe('SH1106 and SH1107 picture', () => {
  const blank = (g: typeof SH1106_GEOMETRY, multiplex: number): Uint8Array => {
    const mem = new Uint8Array(oledMemSize(g))
    const s = mem.subarray(oledRamSize(g))
    s[0] = 1 // display on
    s[12] = 1 // segment re-map
    s[13] = 1 // COM scan decrement
    s[14] = multiplex
    return mem
  }
  const lit = (px: Uint8Array): [number, number][] => {
    const out: [number, number][] = []
    px.forEach((v, i) => v && out.push([i % 128, Math.floor(i / 128)]))
    return out
  }

  it('describes the three controllers', () => {
    expect([SSD1306_GEOMETRY, SH1106_GEOMETRY, SH1107_GEOMETRY].map(oledMemSize)).toEqual([SSD1306_MEM_SIZE, 1121, 2113])
    for (const [id, kind, g] of [['ssd1306', I2cKind.SSD1306, SSD1306_GEOMETRY], ['sh1106', I2cKind.SH1106, SH1106_GEOMETRY], ['sh1107', I2cKind.SH1107, SH1107_GEOMETRY]] as const) {
      expect(deviceType(id)).toMatchObject({ kind, memSize: oledMemSize(g), oled: g, addresses: [0x3c, 0x3d] })
    }
  })

  it('shows the 128 columns in the middle of the 132 an SH1106 keeps', () => {
    const g = SH1106_GEOMETRY
    const mem = blank(g, 63)
    // INAV writes column c of the picture to RAM column c + 2, which re-map stores at segment 131 - (c + 2).
    mem[1 * 132 + (131 - 2)] = 0x08
    mem[7 * 132 + (131 - 129)] = 0x80
    expect(lit(renderOled(mem, g))).toEqual([[0, 11], [127, 63]])
    // The two columns at either end of the RAM are not connected to the panel.
    mem.fill(0)
    mem.set(blank(g, 63).subarray(oledRamSize(g)), oledRamSize(g))
    for (const segment of [0, 1, 130, 131]) mem[3 * 132 + segment] = 0xff
    expect(lit(renderOled(mem, g))).toEqual([])
    expect(decodeOledState(mem, g)).toMatchObject({ displayOn: true, multiplex: 63, unknownLog: [] })
    expect(() => decodeOledState(mem.subarray(0, 1056), g)).toThrow(/SH1106/)
  })

  it('shows 16 pages on an SH1107, and half a panel when it is driven like a 128x64 display', () => {
    const g = SH1107_GEOMETRY
    const mem = blank(g, 127)
    mem[9 * 128 + (127 - 2)] = 0x08
    const px = renderOled(mem, g)
    expect(px.length).toBe(128 * 128)
    expect(lit(px)).toEqual([[2, 75]])
    // What INAV does: multiplex ratio 64, pages 0 to 7. The 64 lines that are driven are the lower ones here.
    mem.fill(0, 0, oledRamSize(g))
    mem[oledRamSize(g) + 14] = 63
    mem[1 * 128 + (127 - 2)] = 0x08
    expect(lit(renderOled(mem, g))).toEqual([[2, 64 + 11]])
  })
})

describe('BMP280', () => {
  const bmp = deviceType('bmp280')!
  const conditions = { temperatureC: 21.5, pressureHpa: 950 }
  /** Applies what the sensor does until it has nothing left to do. */
  const settle = (mem: Uint8Array, params = conditions): number => {
    for (let round = 0; round < 5; round++) {
      const writes = bmp280Behaviour(params, mem)
      if (!writes.length) return round
      for (const w of writes) mem.set(w.bytes, w.offset)
    }
    throw new Error('the behaviour never settles')
  }

  it('compensates the example of the datasheet: 25.08 °C, 100653.27 Pa', () => {
    const r = bmp280Compensate(519888, 415148)
    expect(r.temperatureC).toBeCloseTo(25.08, 2)
    expect(r.pressurePa).toBeCloseTo(100653.27, 1)
    expect(bmp280Raw(r.temperatureC, r.pressurePa)).toEqual({ adcT: 519888, adcP: 415148 })
  })

  it('finds raw values for any temperature and pressure the sensor can measure', () => {
    for (const [t, p] of [[-40, 30000], [0, 101325], [21.5, 95000], [85, 110000]]) {
      const raw = bmp280Raw(t, p)
      const back = bmp280Compensate(raw.adcT, raw.adcP)
      expect(Math.abs(back.temperatureC - t)).toBeLessThan(0.005)
      expect(Math.abs(back.pressurePa - p)).toBeLessThan(0.5)
    }
  })

  it('starts like the real part: chip id, calibration, sleep mode, nothing measured', () => {
    const mem = buildResetImage(bmp)
    expect(mem[BMP280_REG.ID]).toBe(0x58)
    // dig_T1 = 27504 and dig_P9 = 6000, little-endian
    expect([mem[0x88], mem[0x89], mem[0x9e], mem[0x9f]]).toEqual([0x70, 0x6b, 0x70, 0x17])
    expect(decodeBmp280(mem)).toMatchObject({ mode: 0, adcT: 0x80000, adcP: 0x80000 })
    // The only thing to do is to get the result of a first forced measurement ready for the bridge.
    expect(bmp280Behaviour(conditions, mem).map((w) => w.offset)).toEqual([BMP280_NEXT])
    expect(settle(mem)).toBe(1)
    expect(decodeBmp280(mem)).toMatchObject({ mode: 0, adcT: 0x80000, adcP: 0x80000 })
    const mask = buildWriteMask(bmp)
    expect([mask[BMP280_REG.ID], mask[BMP280_REG.RESET], mask[BMP280_REG.CTRL_MEAS], mask[BMP280_REG.CONFIG], mask[BMP280_REG.PRESS_MSB], mask[0x88]]).toEqual([0, 0xff, 0xff, 0xfd, 0, 0])
  })

  /** The raw values waiting at BMP280_NEXT, decoded like the data registers. */
  const next = (mem: Uint8Array): { adcT: number; adcP: number } => {
    const copy = mem.slice()
    copy.copyWithin(BMP280_REG.PRESS_MSB, BMP280_NEXT, BMP280_NEXT + 6)
    return decodeBmp280(copy)
  }

  it('leaves forced mode 01 to the bridge and keeps its result ready', () => {
    expect(bmp.measure).toEqual({
      trigger: { register: 0xf4, mask: 0x03, value: 0x01 },
      delayUs: 5500,
      clear: { register: 0xf4, mask: 0x03 },
      set: { register: 0xf3, mask: 0x00 },
      copy: { to: 0xf7, from: 0x100, length: 6 }
    })
    const mem = buildResetImage(bmp)
    // Nothing configured yet: the first measurement must still come out right, so both channels are prepared.
    settle(mem)
    let value = bmp280Compensate(next(mem).adcT, next(mem).adcP)
    expect(value.temperatureC).toBeCloseTo(21.5, 2)
    expect(value.pressurePa / 100).toBeCloseTo(950, 2)
    // The measurement is running: the app keeps its hands off the mode and the data registers.
    mem[BMP280_REG.CTRL_MEAS] = 0x25 // osrs_t x1, osrs_p x1, forced
    expect(settle(mem)).toBe(1)
    expect(decodeBmp280(mem)).toMatchObject({ mode: 1, adcT: 0x80000, adcP: 0x80000 })
    // The prepared result now has the 16 bits of x1 oversampling and follows the conditions.
    expect([next(mem).adcT & 0xf, next(mem).adcP & 0xf]).toEqual([0, 0])
    settle(mem, { temperatureC: 60, pressureHpa: 500 })
    value = bmp280Compensate(next(mem).adcT, next(mem).adcP)
    expect(value.temperatureC).toBeCloseTo(60, 1)
    // What the bridge does at the end of the measurement: result in, mode to sleep.
    mem.copyWithin(BMP280_REG.PRESS_MSB, BMP280_NEXT, BMP280_NEXT + 6)
    mem[BMP280_REG.CTRL_MEAS] &= 0xfc
    // Asleep the data registers keep the last measurement, whatever happens outside.
    const data = Array.from(mem.subarray(0xf7, 0xfd))
    settle(mem, { temperatureC: -10, pressureHpa: 1000 })
    expect(Array.from(mem.subarray(0xf7, 0xfd))).toEqual(data)
    expect(bmp280Compensate(next(mem).adcT, next(mem).adcP).temperatureC).toBeCloseTo(-10, 1)
  })

  it('marks a channel that was skipped in a forced measurement', () => {
    const mem = buildResetImage(bmp)
    settle(mem)
    // Temperature only: the bridge has moved both prepared values in, the pressure is taken back.
    mem[BMP280_REG.CTRL_MEAS] = 0x20
    mem.copyWithin(BMP280_REG.PRESS_MSB, BMP280_NEXT, BMP280_NEXT + 6)
    expect(settle(mem)).toBe(1)
    const s = decodeBmp280(mem)
    expect(s.adcP).toBe(0x80000)
    expect(bmp280Compensate(s.adcT, 0).temperatureC).toBeCloseTo(21.5, 2)
  })

  it('takes longer with more oversampling: typical times of the datasheet', () => {
    const mem = buildResetImage(bmp)
    expect(bmp280MeasureUs(mem)).toBe(5500)
    mem[BMP280_REG.CTRL_MEAS] = 0x25 // x1, x1
    expect(bmp280MeasureUs(mem)).toBe(5500)
    mem[BMP280_REG.CTRL_MEAS] = 0x2c // t x1, p x4: standard resolution
    expect(bmp280MeasureUs(mem)).toBe(11500)
    mem[BMP280_REG.CTRL_MEAS] = 0x54 // t x2, p x16: ultra high resolution
    expect(bmp280MeasureUs(mem)).toBe(37500)
  })

  it('takes one measurement itself in forced mode 10 and goes back to sleep', () => {
    const mem = buildResetImage(bmp)
    mem[BMP280_REG.CTRL_MEAS] = 0xb6 // osrs_t x16, osrs_p x16, forced (the other code for it)
    expect(settle(mem)).toBe(1)
    const s = decodeBmp280(mem)
    expect(s).toMatchObject({ mode: 0, osrsT: 5, osrsP: 5 })
    const value = bmp280Compensate(s.adcT, s.adcP)
    expect(value.temperatureC).toBeCloseTo(21.5, 2)
    expect(value.pressurePa / 100).toBeCloseTo(950, 2)
  })

  it('follows the conditions in normal mode, with the resolution the oversampling gives', () => {
    const mem = buildResetImage(bmp)
    mem[BMP280_REG.CTRL_MEAS] = 0x27 // osrs_t x1, osrs_p x1, normal: 16-bit results
    settle(mem)
    let s = decodeBmp280(mem)
    expect(s.mode).toBe(3)
    expect([s.adcT & 0xf, s.adcP & 0xf]).toEqual([0, 0])
    expect(bmp280Compensate(s.adcT, s.adcP).temperatureC).toBeCloseTo(21.5, 1)
    expect(settle(mem, { temperatureC: 60, pressureHpa: 500 })).toBe(1)
    s = decodeBmp280(mem)
    expect(bmp280Compensate(s.adcT, s.adcP).pressurePa / 100).toBeCloseTo(500, 0)
    // The IIR filter brings the full 20 bits; a skipped channel reads 0x80000.
    mem[BMP280_REG.CONFIG] = 0x10
    settle(mem)
    expect(decodeBmp280(mem).adcT & 0xf).not.toBe(0)
    mem[BMP280_REG.CTRL_MEAS] = 0x23 // pressure skipped
    settle(mem)
    expect(decodeBmp280(mem)).toMatchObject({ adcP: 0x80000, osrsP: 0 })
  })

  it('returns to power-on values after the soft reset command', () => {
    const mem = buildResetImage(bmp)
    mem[BMP280_REG.CTRL_MEAS] = 0x57
    mem[BMP280_REG.CONFIG] = 0x10
    settle(mem)
    mem[BMP280_REG.RESET] = 0xb6
    settle(mem)
    const fresh = buildResetImage(bmp)
    settle(fresh)
    expect(Array.from(mem)).toEqual(Array.from(fresh))
    // Anything else written to the reset register does nothing.
    mem[BMP280_REG.RESET] = 0x55
    expect(bmp280Behaviour(conditions, mem)).toEqual([])
  })
})

describe('IST8310', () => {
  const ist = deviceType('ist8310')!
  const field = { fieldX: 20.1, fieldY: -12, fieldZ: 43.2 }
  const settle = (mem: Uint8Array, params = field): number => {
    for (let round = 0; round < 5; round++) {
      const writes = ist8310Behaviour(params, mem)
      if (!writes.length) return round
      for (const w of writes) mem.set(w.bytes, w.offset)
    }
    throw new Error('the behaviour never settles')
  }
  const next = (mem: Uint8Array): number[] => Array.from(mem.subarray(IST8310_NEXT, IST8310_NEXT + 6))

  it('scales 0.3 µT per LSB and stops at the measuring range', () => {
    expect([ist8310Raw(0.3, 1600), ist8310Raw(-30, 1600), ist8310Raw(5000, 1600), ist8310Raw(-5000, 2500)]).toEqual([1, -100, 5333, -8333])
  })

  it('starts in stand-by with its id, on the address of floating address pins', () => {
    const mem = buildResetImage(ist)
    expect(mem[IST8310_REG.WAI]).toBe(0x10)
    expect(decodeIst8310(mem)).toEqual({ x: 0, y: 0, z: 0, mode: 0, dataReady: false, selfTest: false })
    // Defaults of the datasheet: DREN and DRP set, average by 4, pulse duration 0.
    expect([mem[IST8310_REG.CNTL2], mem[IST8310_REG.AVGCNTL], mem[IST8310_REG.PDCNTL], mem[IST8310_REG.STR]]).toEqual([0x0c, 0x12, 0x00, 0x00])
    expect(newI2cDevice(ist, []).address).toBe(0x0e)
    expect(ist.timing.powerOnUs).toBe(50000)
    const mask = buildWriteMask(ist)
    expect([mask[IST8310_REG.WAI], mask[IST8310_REG.DATA], mask[IST8310_REG.CNTL1], mask[IST8310_REG.AVGCNTL], mask[IST8310_NEXT]]).toEqual([0, 0, 0xff, 0xff, 0])
  })

  it('leaves timing to the bridge: 5 ms per measurement, data-ready cleared by reading data or STAT2', () => {
    expect(ist.measure).toEqual({
      trigger: { register: 0x0a, mask: 0x0f, value: 1 },
      delayUs: 5000,
      clear: { register: 0x0a, mask: 0x0f },
      set: { register: 0x02, mask: 0x01 },
      setIf: { register: 0x0b, mask: 0x08 },
      copy: { to: 0x03, from: 0x100, length: 6 }
    })
    expect(ist.readClear).toEqual([{ first: 0x03, last: 0x09, target: 0x02, mask: 0x03 }])
    expect(Array.from(encodeReadClear(0x0e, ist.readClear!))).toEqual([0x0e, 0x03, 0, 0x09, 0, 0x02, 0, 0x03])
    expect(Array.from(encodeMeasure(0x0e, ist.measure!))).toEqual([0x0e, 0x0a, 0, 0x0f, 0x01, 0x88, 0x13, 0, 0, 0x0a, 0, 0x0f, 0x02, 0, 0x01, 0x0b, 0, 0x08, 0x03, 0, 0x00, 0x01, 6])
    expect(Array.from(encodeMeasure(0x0e, null))).toEqual([0x0e])
  })

  it('keeps the result of the next measurement ready and touches nothing else', () => {
    const mem = buildResetImage(ist)
    expect(settle(mem)).toBe(1)
    // low byte first, two's complement
    expect(next(mem)).toEqual([67, 0, 0xd8, 0xff, 144, 0])
    // A measurement in progress, data ready or not: all of that is the bridge's business.
    mem[IST8310_REG.CNTL1] = 0x01
    mem[IST8310_REG.STAT1] = 0x01
    expect(settle(mem)).toBe(0)
    expect(decodeIst8310(mem)).toMatchObject({ x: 0, mode: 1, dataReady: true })
    expect(settle(mem, { fieldX: 0, fieldY: 30, fieldZ: -3000 })).toBe(1)
    expect(next(mem)).toEqual([0, 0, 100, 0, 0x73, 0xdf])
  })

  it('inverts the polarity in self test and restores power-on values on soft reset', () => {
    const mem = buildResetImage(ist)
    settle(mem)
    mem[IST8310_REG.STR] = 0x40
    settle(mem)
    expect(next(mem)).toEqual([0xbd, 0xff, 40, 0, 0x70, 0xff])
    mem[IST8310_REG.AVGCNTL] = 0x24
    mem.set([0x01, 5, 0, 6, 0, 7, 0], IST8310_REG.STAT1)
    mem[IST8310_REG.CNTL2] |= 0x01
    settle(mem)
    const fresh = buildResetImage(ist)
    settle(fresh)
    expect(Array.from(mem)).toEqual(Array.from(fresh))
  })
})

describe('QMC5883L', () => {
  const qmc = deviceType('qmc5883l')!
  const field = { fieldX: 20.1, fieldY: -12, fieldZ: 43.2, temperatureC: 25 }
  const settle = (mem: Uint8Array, params: Record<string, number> = field): number => {
    for (let round = 0; round < 5; round++) {
      const writes = qmc5883lBehaviour(params, mem)
      if (!writes.length) return round
      for (const w of writes) mem.set(w.bytes, w.offset)
    }
    throw new Error('the behaviour never settles')
  }
  const next = (mem: Uint8Array): number[] => Array.from(mem.subarray(QMC5883L_NEXT, QMC5883L_NEXT + 9))

  it('scales 12000 and 3000 LSB per gauss and saturates at 16 bits', () => {
    expect([qmc5883lRaw(0.1, 120), qmc5883lRaw(-30, 30), qmc5883lRaw(300, 120), qmc5883lRaw(-1200, 30)]).toEqual([
      { value: 12, overflow: false },
      { value: -900, overflow: false },
      { value: 32767, overflow: true },
      { value: -32768, overflow: true }
    ])
  })

  it('starts in stand-by with chip id 0xFF on its only address', () => {
    const mem = buildResetImage(qmc)
    expect(mem[QMC5883L_REG.CHIP_ID]).toBe(0xff)
    expect(decodeQmc5883l(mem)).toMatchObject({ x: 0, y: 0, z: 0, continuous: false, mode: 0, odrHz: 10, rangeGauss: 2, overSampling: 512, dataReady: false, overflow: false, overrun: false, softReset: false })
    expect(qmc.addresses).toEqual([0x0d])
    expect(newI2cDevice(qmc, []).address).toBe(0x0d)
    expect(qmc.timing.powerOnUs).toBe(350)
    const mask = buildWriteMask(qmc)
    expect([mask[QMC5883L_REG.DATA], mask[QMC5883L_REG.STATUS], mask[QMC5883L_REG.TEMP], mask[QMC5883L_REG.CONTROL1], mask[QMC5883L_REG.CONTROL2], mask[QMC5883L_REG.PERIOD], mask[QMC5883L_REG.CHIP_ID], mask[QMC5883L_NEXT]]).toEqual([0, 0, 0, 0xff, 0xc1, 0xff, 0, 0])
  })

  it('leaves timing to the bridge: a result every period while the mode is continuous, with data-ready and data-skipped', () => {
    expect(qmc.measure).toEqual({
      trigger: { register: 0x09, mask: 0x03, value: 1 },
      delayUs: 100000,
      clear: { register: 0x06, mask: 0 },
      set: { register: 0x06, mask: 0x01 },
      copy: { to: 0x00, from: 0x100, length: 9 },
      repeat: true,
      overrunMask: 0x04
    })
    // flags (repeat) and the overrun mask after the 23 bytes older firmware knows
    expect(Array.from(encodeMeasure(0x0d, qmc.measure!))).toEqual([0x0d, 0x09, 0, 0x03, 0x01, 0xa0, 0x86, 0x01, 0, 0x06, 0, 0x00, 0x06, 0, 0x01, 0, 0, 0, 0x00, 0, 0x00, 0x01, 9, 0x02, 0x04])
    expect(encodeMeasure(0x0d, { ...qmc.measure!, overrunMask: undefined }).length).toBe(24)
    expect(encodeMeasure(0x0d, { ...qmc.measure!, repeat: false, overrunMask: undefined }).length).toBe(23)
    expect(qmc.readClear).toEqual([{ first: 0x00, last: 0x05, target: 0x06, mask: 0x05 }])
    // A soft reset takes control 1, the status and the set / reset period back at once.
    expect(qmc.writeClear).toEqual([0x09, 0x06, 0x0b].map((target) => ({ register: 0x0a, mask: 0x80, target, targetMask: 0xff })))
    expect(Array.from(encodeWriteClear(0x0d, qmc.writeClear!)).slice(0, 7)).toEqual([0x0d, 0x0a, 0, 0x80, 0x09, 0, 0xff])
    const mem = buildResetImage(qmc)
    expect([0x00, 0x05, 0x09, 0x1d].map((control) => ((mem[QMC5883L_REG.CONTROL1] = control), qmc.measureDelayUs!(mem)))).toEqual([100000, 20000, 10000, 5000])
    expect(qmc5883lPeriodUs(mem)).toBe(5000)
  })

  it('keeps the next result ready in the scale of the chosen range and touches nothing else', () => {
    const mem = buildResetImage(qmc)
    expect(settle(mem)).toBe(1)
    // ±2 G after power-on: 120 LSB/µT, low byte first; no flags; 25 °C = 2500
    expect(next(mem)).toEqual([0x6c, 0x09, 0x60, 0xfa, 0x40, 0x14, 0x00, 0xc4, 0x09])
    // The flight controller picks continuous mode, 200 Hz, ±8 G: 30 LSB/µT.
    mem[QMC5883L_REG.CONTROL1] = 0x1d
    expect(settle(mem)).toBe(1)
    expect(next(mem)).toEqual([0x5b, 0x02, 0x98, 0xfe, 0x10, 0x05, 0x00, 0xc4, 0x09])
    // Results, data ready, data skipped: all of that is the bridge's business.
    mem.set(next(mem), 0)
    mem[QMC5883L_REG.STATUS] = 0x05
    expect(settle(mem)).toBe(0)
    expect(decodeQmc5883l(mem)).toMatchObject({ x: 603, y: -360, z: 1296, continuous: true, odrHz: 200, rangeGauss: 8, lsbPerUt: 30, dataReady: true, overrun: true, overflow: false, temperatureRaw: 2500 })
    expect(qmc.describe!(mem).find(([label]) => label === 'X')![1]).toBe('603 = 20.1 µT')
  })

  it('reports a field past the range with the overflow flag of that result', () => {
    const mem = buildResetImage(qmc)
    settle(mem, { ...field, fieldX: 300, temperatureC: -40 })
    expect(next(mem)).toEqual([0xff, 0x7f, 0x60, 0xfa, 0x40, 0x14, 0x02, 0x60, 0xf0])
    mem[QMC5883L_REG.CONTROL1] = 0x11
    settle(mem, { ...field, fieldX: 300, temperatureC: -40 })
    expect(next(mem).slice(0, 2).concat(next(mem)[6])).toEqual([0x28, 0x23, 0x00])
    settle(mem, { ...field, fieldZ: -1200 })
    expect(next(mem).slice(4, 7)).toEqual([0x00, 0x80, 0x02])
  })

  it('finishes a soft reset: data to 0, the reset bit last', () => {
    const mem = buildResetImage(qmc)
    settle(mem)
    // What the bridge leaves behind: control 1, status and period already cleared, data and the bit still there.
    mem.set([1, 2, 3, 4, 5, 6], QMC5883L_REG.DATA)
    mem[QMC5883L_REG.CONTROL2] = 0xc1
    expect(qmc5883lBehaviour(field, mem)).toEqual([
      { offset: 0x00, bytes: [0, 0, 0, 0, 0, 0] },
      { offset: 0x0a, bytes: [0x00] }
    ])
    settle(mem)
    const fresh = buildResetImage(qmc)
    settle(fresh)
    expect(Array.from(mem)).toEqual(Array.from(fresh))
    mem[QMC5883L_REG.CONTROL2] = 0x80
    expect(qmc5883lBehaviour(field, mem)).toEqual([{ offset: 0x0a, bytes: [0x00] }])
  })
})

describe('MS4525DO', () => {
  const ms = deviceType('ms4525')!

  it('scales pressure over 10-90 % of 14 bits and temperature over 11 bits', () => {
    // No flow: the middle of the range. Full scale either way: 10 % and 90 %.
    expect([ms4525PressureRaw(0), ms4525PressureRaw(6894.757), ms4525PressureRaw(-6894.757), ms4525PressureRaw(1e6)]).toEqual([8192, 1638, 14745, 0])
    expect([ms4525TemperatureRaw(-50), ms4525TemperatureRaw(25), ms4525TemperatureRaw(150)]).toEqual([0, 768, 2047])
  })

  it('packs a sample the way the sensor sends it, behind the settings of the bridge', () => {
    const mem = buildResetImage(ms)
    const writes = ms4525Behaviour({ pressurePa: 612.5, temperatureC: 21 }, mem)
    // stale mask 0x80, a new sample every 500 us, then status 00 + pressure, temperature in the top 11 bits
    const raw = ms4525PressureRaw(612.5)
    const t = ms4525TemperatureRaw(21)
    expect(writes).toEqual([{ offset: 0, bytes: [0x80, 0, 0xf4, 0x01, raw >> 8, raw & 0xff, t >> 3, (t & 7) << 5] }])
    mem.set(writes[0].bytes, 0)
    expect(ms4525Behaviour({ pressurePa: 612.5, temperatureC: 21 }, mem)).toEqual([])
    const s = decodeMs4525(mem)
    expect(s).toMatchObject({ status: 0, pressureRaw: raw, temperatureRaw: t })
    // 612.5 Pa is the dynamic pressure of 31.6 m/s; one count is about 1 Pa.
    expect(Math.abs(s.pressurePa - 612.5)).toBeLessThan(1.1)
    expect(s.temperatureC).toBeCloseTo(21, 0)
    expect(airspeedMs(612.5)).toBeCloseTo(31.62, 2)
    expect(airspeedMs(-20)).toBe(0)
  })

  it('is a sample device on the address of the common part', () => {
    expect(ms).toMatchObject({ kind: I2cKind.SAMPLE, memSize: 8, regAddrBytes: 0 })
    expect(newI2cDevice(ms, []).address).toBe(0x28)
  })
})

describe('VL53L0X', () => {
  const vl = deviceType('vl53l0x')!

  it('starts with the reference registers of the datasheet, on address 0x29, 1.2 ms after power-on', () => {
    const mem = buildResetImage(vl)
    expect([mem[0xc0], mem[0xc1], mem[0xc2], mem[0x51], mem[0x52], mem[0x61], mem[0x62]]).toEqual([0xee, 0xaa, 0x10, 0x00, 0x99, 0x00, 0x00])
    expect(newI2cDevice(vl, []).address).toBe(0x29)
    expect(vl.timing.powerOnUs).toBe(1200)
    expect(decodeVl53l0x(mem)).toMatchObject({ dataReady: false, page: 0, measured: false })
  })

  it('keeps its registers on pages: memory index = page × 256 + register address', () => {
    expect(vl).toMatchObject({ kind: I2cKind.REGMAP, regAddrBytes: 1, pageRegister: 0xff, memSize: 8 * 256 + 16 })
    expect([VL53L0X_REG.STOP_VARIABLE, VL53L0X_REG.INFO_STROBE, VL53L0X_REG.SPAD_INFO, VL53L0X_NEXT]).toEqual([0x191, 0x783, 0x792, 0x800])
    expect(Array.from(encodePaging(0x29, vl.pageRegister!))).toEqual([0x29, 0xff])
    expect(Array.from(encodePaging(0x29, null))).toEqual([0x29])
    const mem = buildResetImage(vl)
    // What the driver reads during its start-up: a stop variable, a strobe that is not 0, the reference SPADs.
    expect(mem[VL53L0X_REG.STOP_VARIABLE]).not.toBe(0)
    expect(mem[VL53L0X_REG.INFO_STROBE]).not.toBe(0)
    expect(mem[VL53L0X_REG.SPAD_INFO] & 0x7f).toBeGreaterThan(0)
    const mask = buildWriteMask(vl)
    // The driver cannot write the strobe to 0, nor the results and the id; everything else is plain memory.
    expect(mask[VL53L0X_REG.INFO_STROBE] & mem[VL53L0X_REG.INFO_STROBE]).toBe(0)
    expect([mask[0xc0], mask[0x13], mask[0x14], mask[0x1f], mask[VL53L0X_NEXT], mask[VL53L0X_NEXT + 15]]).toEqual([0, 0, 0, 0, 0, 0])
    expect([mask[0x00], mask[0x0b], mask[0x20], mask[0xff], mask[0x100], mask[VL53L0X_REG.STOP_VARIABLE]]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
  })

  it('leaves the ranging to the bridge: start bit, result, interrupt status and its clear command', () => {
    expect(vl.measure).toEqual({
      trigger: { register: 0x00, mask: 0x01, value: 0x01 },
      delayUs: 33000,
      clear: { register: 0x00, mask: 0x01 },
      set: { register: 0x13, mask: 0x04 },
      copy: { to: 0x14, from: 0x800, length: 12 },
      clearAtStart: true
    })
    // The flags byte goes last and only when needed.
    const encoded = encodeMeasure(0x29, vl.measure!)
    expect([encoded.length, encoded[23]]).toEqual([24, 0x01])
    expect(vl.writeClear).toEqual([{ register: 0x0b, mask: 0x01, target: 0x13, targetMask: 0x07 }])
    expect(Array.from(encodeWriteClear(0x29, vl.writeClear!))).toEqual([0x29, 0x0b, 0, 0x01, 0x13, 0, 0x07])
    expect(Array.from(encodeWriteClear(0x29, []))).toEqual([0x29])
  })

  it('keeps the result of the next ranging ready: millimetres, MSB first, behind a "range complete" status', () => {
    expect([vl53l0xRangeRaw(0), vl53l0xRangeRaw(1234.4), vl53l0xRangeRaw(-5), vl53l0xRangeRaw(20000)]).toEqual([0, 1234, 0, 8190])
    const result = vl53l0xResult(1234)
    expect(result).toHaveLength(12)
    expect([(result[0] & 0x78) >> 3, result[10], result[11]]).toEqual([11, 0x04, 0xd2])
    const mem = buildResetImage(vl)
    const writes = vl53l0xBehaviour({ distanceMm: 1234 }, mem)
    expect(writes).toEqual([{ offset: VL53L0X_NEXT, bytes: result }])
    mem.set(writes[0].bytes, writes[0].offset)
    expect(vl53l0xBehaviour({ distanceMm: 1234 }, mem)).toEqual([])
    // A ranging in progress or a result waiting to be read are the bridge's business.
    mem[VL53L0X_REG.SYSRANGE_START] = 0x01
    mem[VL53L0X_REG.RESULT_INTERRUPT_STATUS] = 0x04
    expect(vl53l0xBehaviour({ distanceMm: 1234 }, mem)).toEqual([])
    expect(vl53l0xBehaviour({ distanceMm: 300 }, mem).map((w) => w.offset)).toEqual([VL53L0X_NEXT])
    // What the bridge does at the end: the driver reads 0x1E / 0x1F.
    mem.copyWithin(VL53L0X_REG.RESULT_RANGE_STATUS, VL53L0X_NEXT, VL53L0X_NEXT + 12)
    expect(decodeVl53l0x(mem)).toMatchObject({ measured: true, rangeMm: 1234 })
  })

  it('takes as long as the timing budget the driver has set up', () => {
    const mem = buildResetImage(vl)
    // Nothing switched on: only the fixed overheads.
    expect(vl53l0xBudgetUs(mem)).toBe(1910 + 960)
    // The default tuning settings every driver loads, with the sequence the API ends up with (DSS, pre-range, final range).
    mem[VL53L0X_REG.SYSTEM_SEQUENCE_CONFIG] = 0xe8
    mem[VL53L0X_REG.MSRC_CONFIG_TIMEOUT_MACROP] = 0x25
    mem[VL53L0X_REG.PRE_RANGE_CONFIG_VCSEL_PERIOD] = 0x06
    mem.set([0x00, 0x96], VL53L0X_REG.PRE_RANGE_CONFIG_TIMEOUT_MACROP)
    mem[VL53L0X_REG.FINAL_RANGE_CONFIG_VCSEL_PERIOD] = 0x04
    mem.set([0x01, 0xfe], VL53L0X_REG.FINAL_RANGE_CONFIG_TIMEOUT_MACROP)
    const s = decodeVl53l0x(mem)
    expect(s).toMatchObject({ preRangePclk: 14, finalRangePclk: 10, steps: { tcc: false, dss: true, msrc: false, preRange: true, finalRange: true } })
    // 14 PCLK: a macro period of 53.384 µs; 38 of them for DSS, 151 for the pre-range step (rounded like the API does).
    expect([s.msrcUs, s.preRangeUs]).toEqual([2055, 8087])
    // Final range: (0xFE << 1) + 1 = 509 macro periods less the 151 of the pre-range step, 38.131 µs each at 10 PCLK.
    expect(s.finalRangeUs).toBe(13669)
    const budget = vl53l0xBudgetUs(mem)
    expect(budget).toBe(1910 + 960 + 2 * (2055 + 690) + (8087 + 660) + (13669 + 550))
    // In the region of the 33 ms the datasheet gives as typical.
    expect(Math.abs(budget - 33000)).toBeLessThan(2000)
    // A reference calibration runs none of the timed steps.
    mem[VL53L0X_REG.SYSTEM_SEQUENCE_CONFIG] = 0x01
    expect(vl53l0xBudgetUs(mem)).toBe(2870)
    // Nonsense in the registers does not stop the sensor for good.
    mem[VL53L0X_REG.SYSTEM_SEQUENCE_CONFIG] = 0xff
    mem.set([0xff, 0xff], VL53L0X_REG.FINAL_RANGE_CONFIG_TIMEOUT_MACROP)
    mem.set([0x0f, 0xff], VL53L0X_REG.PRE_RANGE_CONFIG_TIMEOUT_MACROP)
    expect(vl53l0xBudgetUs(mem)).toBeLessThanOrEqual(1_000_000)
  })
})

describe('LM75', () => {
  const lm = deviceType('lm75')!

  it('packs half degrees into the top 9 bits, MSB first, and stops at the range of the part', () => {
    expect([lm75Raw(25), lm75Raw(25.5), lm75Raw(0), lm75Raw(-0.5), lm75Raw(-25), lm75Raw(-55), lm75Raw(125), lm75Raw(300)]).toEqual([[0x19, 0x00], [0x19, 0x80], [0x00, 0x00], [0xff, 0x80], [0xe7, 0x00], [0xc9, 0x00], [0x7d, 0x00], [0x7d, 0x00]])
    for (const t of [-55, -0.5, 0, 0.5, 21.5, 125]) expect(lm75Temperature(...(lm75Raw(t) as [number, number]))).toBe(t)
    // What INAV computes, in tenths of a degree: (int8)byte0 * 10 + (byte1 >> 7) * 5.
    const [msb, lsb] = lm75Raw(-10.5)
    expect(((msb << 24) >> 24) * 10 + (lsb >> 7) * 5).toBe(-105)
  })

  it('has two bytes of memory per register and the power-on thresholds 80 and 75 °C', () => {
    expect(lm).toMatchObject({ kind: I2cKind.REGMAP, memSize: 8, regAddrBytes: 1, autoIncrement: true, registerBytes: 2 })
    expect(Array.from(encodeRegWidth(0x48, lm.registerBytes!))).toEqual([0x48, 2])
    expect(newI2cDevice(lm, []).address).toBe(0x48)
    const mem = buildResetImage(lm)
    expect(decodeLm75(mem)).toMatchObject({ shutdown: false, interruptMode: false, osActiveHigh: false, faultQueue: 1, thystC: 75, tosC: 80 })
    // Temperature read-only, 5 configuration bits, its second byte not there, thresholds writable.
    expect(Array.from(buildWriteMask(lm))).toEqual([0, 0, 0x1f, 0, 0xff, 0xff, 0xff, 0xff])
  })

  it('follows the temperature set in the app, except in shutdown', () => {
    const mem = buildResetImage(lm)
    const writes = lm75Behaviour({ temperatureC: 36.5 }, mem)
    expect(writes).toEqual([{ offset: 0, bytes: [0x24, 0x80] }])
    mem.set(writes[0].bytes, 0)
    expect(lm75Behaviour({ temperatureC: 36.5 }, mem)).toEqual([])
    expect(decodeLm75(mem).temperatureC).toBe(36.5)
    mem[2] = 0x19 // shutdown, fault queue 6
    expect(lm75Behaviour({ temperatureC: -5 }, mem)).toEqual([])
    expect(decodeLm75(mem)).toMatchObject({ shutdown: true, faultQueue: 6, temperatureC: 36.5 })
    mem[2] = 0x18
    expect(lm75Behaviour({ temperatureC: -5 }, mem)).toEqual([{ offset: 0, bytes: [0xfb, 0x00] }])
  })
})

describe('TeraRanger Evo', () => {
  const evo = deviceType('teraranger_evo')!

  it('computes the CRC8 of the two frames printed in the manual', () => {
    // UART commands of chapter 4.4.2 with their checksum: 00 11 01 45 (text mode) and 00 11 02 4C (binary mode).
    expect(evoCrc8([0x00, 0x11, 0x01])).toBe(0x45)
    expect(evoCrc8([0x00, 0x11, 0x02])).toBe(0x4c)
    // No other polynomial and initial value gives both.
    const crc = (bytes: number[], poly: number, init: number): number => bytes.reduce((c, b) => { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff; return c }, init)
    const fits: number[][] = []
    for (let poly = 0; poly < 256; poly++) for (let init = 0; init < 256; init++) if (crc([0x00, 0x11, 0x01], poly, init) === 0x45 && crc([0x00, 0x11, 0x02], poly, init) === 0x4c) fits.push([poly, init])
    expect(fits).toEqual([[0x07, 0x00]])
    expect(evoCrc8(Uint8Array.from('123456789', (c) => c.charCodeAt(0)))).toBe(0xf4)
  })

  it('has three bytes of memory behind every command byte, the identification 0xA1 and one writable byte', () => {
    expect(evo).toMatchObject({ kind: I2cKind.REGMAP, memSize: 768, regAddrBytes: 1, autoIncrement: true, registerBytes: 3, addresses: [0x31] })
    expect(EVO_MEM_SIZE).toBe(768)
    expect(Array.from(encodeRegWidth(0x31, evo.registerBytes!))).toEqual([0x31, 3])
    expect(newI2cDevice(evo, []).address).toBe(0x31)
    const mem = buildResetImage(evo)
    expect(mem[EVO_CMD.WHO_AM_I * 3]).toBe(0xa1)
    expect(Array.from(mem).filter((b) => b !== 0)).toEqual([0xa1])
    const mask = buildWriteMask(evo)
    expect(Array.from(mask.keys()).filter((i) => mask[i] !== 0)).toEqual([EVO_CMD.CHANGE_BASE_ADDR * 3])
  })

  it('answers with the distance MSB first, and with the three special values of the manual', () => {
    const limits = { minRangeMm: 500, maxRangeMm: 60000, unable: 0 }
    expect(evoDistanceRaw({ ...limits, distanceMm: 1000 })).toBe(1000)
    expect(evoDistanceRaw({ ...limits, distanceMm: 1234.4 })).toBe(1234)
    expect([evoDistanceRaw({ ...limits, distanceMm: 500 }), evoDistanceRaw({ ...limits, distanceMm: 60000 })]).toEqual([500, 60000])
    expect([evoDistanceRaw({ ...limits, distanceMm: 499 }), evoDistanceRaw({ ...limits, distanceMm: 0 })]).toEqual([0x0000, 0x0000])
    expect(evoDistanceRaw({ ...limits, distanceMm: 60001 })).toBe(0xffff)
    expect(evoDistanceRaw({ ...limits, distanceMm: 1000, unable: 1 })).toBe(0x0001)
    // 0, 1 and 0xFFFF never stand for a distance, whatever the limits are.
    expect([0, 1, 2].map((distanceMm) => evoDistanceRaw({ minRangeMm: 0, maxRangeMm: 65000, distanceMm }))).toEqual([0, 0, 2])
    expect([65534, 65000].map((distanceMm) => evoDistanceRaw({ minRangeMm: 0, maxRangeMm: 65535, distanceMm: distanceMm + 1 }))).toEqual([0xffff, 65001])
    expect(evoAnswer(1000)).toEqual([0x03, 0xe8, 0xa9])
    expect([evoAnswer(0x0000), evoAnswer(0x0001), evoAnswer(0xffff)]).toEqual([[0x00, 0x00, 0x00], [0x00, 0x01, 0x07], [0xff, 0xff, 0x24]])
  })

  it('follows the conditions set in the app, the three bytes of the answer in one piece', () => {
    const mem = buildResetImage(evo)
    const params = deviceParamsAt(evo, newI2cDevice(evo, []), 0)
    expect(params).toEqual({ distanceMm: 1000, minRangeMm: 500, maxRangeMm: 60000, unable: 0 })
    const writes = evoBehaviour(params, mem)
    expect(writes).toEqual([{ offset: 0, bytes: [0x03, 0xe8, 0xa9] }])
    mem.set(writes[0].bytes, 0)
    expect(evoBehaviour(params, mem)).toEqual([])
    expect(decodeEvo(mem)).toEqual({ raw: 1000, crcOk: true, state: 'distance', newAddress: null })
    // The power-on image, before the app has set anything, is a valid answer too: target too close.
    expect(decodeEvo(buildResetImage(evo))).toMatchObject({ raw: 0, crcOk: true, state: 'tooClose' })
    expect(evoBehaviour({ ...params, distanceMm: 70000 }, mem)).toEqual([{ offset: 0, bytes: [0xff, 0xff, 0x24] }])
    // A new address the flight controller sent is kept and told, and changes nothing else.
    mem[EVO_CMD.CHANGE_BASE_ADDR * 3] = 0x42
    expect(evoBehaviour(params, mem)).toEqual([])
    expect(decodeEvo(mem).newAddress).toBe(0x42)
    expect(Object.fromEntries(describeEvo(mem))).toMatchObject({ 'Answer to TRIGGER READING': '03 E8 A9', 'The flight controller reads': '1000 mm', 'Answer to WHO_AM_I': '0xA1' })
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
    expect(info).toMatchObject({ protocol: 1, chip: 0, maxAtomicWrite: 64, maxMemory: 4096, firmware: '0.16' })
    expect(info.kinds).toBeGreaterThan(I2cKind.SH1107)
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

  it('simulates a PCF8574: the flight controller sets the port, the app pulls pins low', async () => {
    const pcf = deviceType('pcf8574')!
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x20, kind: pcf.kind, regAddrBytes: 0, autoIncrement: false, memSize: pcf.memSize, timing: pcf.timing }))
    expect(decodePcf8574((await client.readMemory(0x20, 0, pcf.memSize))!.data)).toEqual({ latch: 0xff, inputs: 0xff, pins: 0xff })
    await client.writeMemory(0x20, PCF8574_INPUTS, Uint8Array.of(0xbf), 64)
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x20, 1))
    // The simulated flight controller runs a light across the outputs: exactly one pin driven low at a time,
    // then it releases all pins and reads the port.
    const latches = new Set<number>()
    const deadline = Date.now() + 8000
    let stats = await client.stats()
    while ((latches.size < 9 || stats.devices.find((d) => d.address === 0x20)!.bytesRead < 1) && Date.now() < deadline) {
      const state = decodePcf8574((await client.readMemory(0x20, 0, pcf.memSize))!.data)
      expect(state.inputs).toBe(0xbf)
      expect(state.pins).toBe(state.latch & 0xbf)
      latches.add(state.latch)
      stats = await client.stats()
    }
    expect([...latches].sort((a, b) => a - b)).toEqual([0x7f, 0xbf, 0xdf, 0xef, 0xf7, 0xfb, 0xfd, 0xfe, 0xff])
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x20))
  }, 15000)

  it('simulates a BMP280: the bridge times the forced measurement', async () => {
    const bmp = deviceType('bmp280')!
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x76, kind: bmp.kind, regAddrBytes: 1, autoIncrement: true, writePairs: true, memSize: bmp.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(bmp), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x76, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(bmp)
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x76, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_MEASURE, encodeMeasure(0x76, bmp.measure!))
    for (const w of bmp280Behaviour({ temperatureC: 30, pressureHpa: 900 }, image)) await client.writeMemory(0x76, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x76, 1))
    // The simulated flight controller writes 0x25 to ctrl_meas (x1 oversampling, forced) ten times a second.
    // Nobody on this side touches the registers: the result and the return to sleep are the bridge's work.
    const measured = async (temperatureC: number): Promise<Uint8Array> => {
      const deadline = Date.now() + 8000
      for (;;) {
        const mem = (await client.readMemory(0x76, 0, bmp.memSize))!.data
        const s = decodeBmp280(mem)
        if (s.adcT !== 0x80000 && Math.abs(bmp280Compensate(s.adcT, s.adcP).temperatureC - temperatureC) < 0.1 && s.mode === 0) return mem
        if (Date.now() > deadline) throw new Error(`no measurement of ${temperatureC} °C: mode ${s.mode}, raw ${s.adcT}`)
      }
    }
    let mem = await measured(30)
    let s = decodeBmp280(mem)
    expect(s).toMatchObject({ osrsT: 1, osrsP: 1 })
    expect(bmp280Compensate(s.adcT, s.adcP).pressurePa / 100).toBeCloseTo(900, 0)
    // New conditions, set the way the app does it; the next measurement returns them, now with 16-bit resolution.
    for (const w of bmp280Behaviour({ temperatureC: 12, pressureHpa: 1000 }, mem)) await client.writeMemory(0x76, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    mem = await measured(12)
    s = decodeBmp280(mem)
    expect([s.adcT & 0xf, s.adcP & 0xf]).toEqual([0, 0])
    expect(bmp280Compensate(s.adcT, s.adcP).pressurePa / 100).toBeCloseTo(1000, 0)
    expect(bmp280MeasureUs(mem)).toBe(5500)
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x76))
  }, 20000)

  it('simulates an IST8310: the bridge times the measurement and clears data-ready on read', async () => {
    const ist = deviceType('ist8310')!
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x0e, kind: ist.kind, regAddrBytes: 1, autoIncrement: true, memSize: ist.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(ist), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x0e, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(ist)
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x0e, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_READ_CLEAR, encodeReadClear(0x0e, ist.readClear!))
    await client.request(Cmd.DEV_MEASURE, encodeMeasure(0x0e, ist.measure!))
    for (const w of ist8310Behaviour({ fieldX: 15, fieldY: -30, fieldZ: 45 }, image)) await client.writeMemory(0x0e, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x0e, 1))
    // The simulated flight controller starts a measurement, waits 20 ms and reads the data if the status says they
    // are ready. Nobody on this side touches the registers: every state seen here was made by the bridge.
    const seen = { measured: false, readyWithData: false, clearedByRead: false }
    const deadline = Date.now() + 8000
    while (!(seen.readyWithData && seen.clearedByRead) && Date.now() < deadline) {
      const s = decodeIst8310((await client.readMemory(0x0e, 0, ist.memSize))!.data)
      // Data and status change in one piece: never a ready bit without the data, never half of them.
      if (s.x !== 0 || s.y !== 0 || s.z !== 0) {
        expect(s).toMatchObject({ x: 50, y: -100, z: 150 })
        seen.measured = true
      }
      if (s.dataReady) {
        expect(s).toMatchObject({ x: 50, y: -100, z: 150, mode: 0 })
        seen.readyWithData = true
      } else if (seen.measured && s.mode === 0) seen.clearedByRead = true
    }
    expect(seen).toEqual({ measured: true, readyWithData: true, clearedByRead: true })
    // It only reads the six data bytes when the ready bit was set.
    const stats = (await client.stats()).devices.find((d) => d.address === 0x0e)!
    expect(stats.bytesRead).toBeGreaterThanOrEqual(2 + 6)
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x0e))
  }, 15000)

  it('simulates a QMC5883L: the bridge measures on its own in continuous mode and resets on command', async () => {
    const qmc = deviceType('qmc5883l')!
    const info = await client.hello()
    const params = { fieldX: 15, fieldY: -30, fieldZ: 45, temperatureC: 20 }
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x0d, kind: qmc.kind, regAddrBytes: 1, autoIncrement: true, memSize: qmc.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(qmc), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x0d, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(qmc)
    // Left over from a flight controller that was here before: the soft reset has something to take back.
    image[QMC5883L_REG.CONTROL1] = 0x04
    image[QMC5883L_REG.PERIOD] = 0x7f
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x0d, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_READ_CLEAR, encodeReadClear(0x0d, qmc.readClear!))
    await client.request(Cmd.DEV_WRITE_CLEAR, encodeWriteClear(0x0d, qmc.writeClear!))
    await client.request(Cmd.DEV_MEASURE, encodeMeasure(0x0d, qmc.measure!))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x0d, 1))
    // The simulated flight controller resets the sensor, sets continuous mode at 200 Hz in the 8 G range, then
    // polls the status and reads the data when they are new. This side does what the app does: it keeps the next
    // result ready, finishes the reset and tells the bridge the period.
    const seen = { reset: false, readyWithData: false, clearedByRead: false }
    let periodUs = qmc.measure!.delayUs
    const deadline = Date.now() + 10000
    while (!(seen.readyWithData && seen.clearedByRead) && Date.now() < deadline) {
      const mem = (await client.readMemory(0x0d, 0, qmc.memSize))!.data
      const s = decodeQmc5883l(mem)
      if (s.softReset) {
        // Stand-by, flags and period taken back by the bridge with the write itself, whatever was there before.
        if (!s.continuous) expect([mem[QMC5883L_REG.CONTROL1] & 0x03, mem[QMC5883L_REG.STATUS]]).toEqual([0, 0])
        seen.reset = true
      }
      for (const w of qmc5883lBehaviour(params, mem)) await client.writeMemory(0x0d, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
      if (qmc5883lPeriodUs(mem) !== periodUs) {
        periodUs = qmc5883lPeriodUs(mem)
        await client.request(Cmd.DEV_MEASURE, encodeMeasure(0x0d, { ...qmc.measure!, delayUs: periodUs }))
      }
      if (!s.continuous || s.softReset) continue
      expect([mem[QMC5883L_REG.CONTROL1], mem[QMC5883L_REG.PERIOD]]).toEqual([0x1d, 0x01])
      // A result is there whole or not at all, in the scale of the range that was ready when it was taken:
      // 120 LSB/µT before this side has seen the 8 G range, 30 LSB/µT from then on.
      const result = [s.x, s.y, s.z, s.temperatureRaw]
      if (result.some((v) => v !== 0)) expect([[1800, -3600, 5400, 2000], [450, -900, 1350, 2000]]).toContainEqual(result)
      if (s.x !== 450) continue
      if (s.dataReady) seen.readyWithData = true
      else if (seen.readyWithData) seen.clearedByRead = true
    }
    expect(seen).toEqual({ reset: true, readyWithData: true, clearedByRead: true })
    expect(periodUs).toBe(5000)
    const stats = (await client.stats()).devices.find((d) => d.address === 0x0d)!
    expect(stats.bytesRead).toBeGreaterThanOrEqual(3 + 1 + 6)
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x0d))
  }, 20000)

  it('simulates an MS4525DO: fresh sample first, stale when read again at once', async () => {
    const ms = deviceType('ms4525')!
    const info = await client.hello()
    expect(info.kinds).toBeGreaterThan(I2cKind.SAMPLE)
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x28, kind: ms.kind, regAddrBytes: 0, autoIncrement: false, memSize: ms.memSize, timing: NO_DELAYS }))
    for (const w of ms4525Behaviour({ pressurePa: 300, temperatureC: 18 }, buildResetImage(ms))) await client.writeMemory(0x28, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    const decoder = new TraceDecoder(info.ticksPerUs)
    const records: ReturnType<TraceDecoder['feed']> = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) records.push(...decoder.feed(frame.payload).filter((r) => r.address === 0x28))
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x28, 1))
    // The simulated flight controller reads the four bytes twice in a row, ten times a second.
    const deadline = Date.now() + 8000
    while (records.filter((r) => r.acked && r.bytes.length === 4).length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    await client.request(Cmd.TRACE, Uint8Array.of(0))
    client.onEvent = () => undefined
    const reads = records.filter((r) => r.acked && r.bytes.length === 4)
    expect(reads.length).toBeGreaterThanOrEqual(4)
    const sample = Array.from((await client.readMemory(0x28, 0, ms.memSize))!.data.subarray(4))
    // Same sample every time, with or without the stale status; and both do occur.
    for (const r of reads) expect([r.bytes[0] & 0x3f, ...r.bytes.slice(1)]).toEqual(sample)
    expect(new Set(reads.map((r) => r.bytes[0] >> 6))).toEqual(new Set([0, 2]))
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x28))
  }, 15000)

  it('simulates a VL53L0X: register pages, a ranging timed by the bridge, the interrupt cleared by command', async () => {
    const vl = deviceType('vl53l0x')!
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x29, kind: vl.kind, regAddrBytes: 1, autoIncrement: true, memSize: vl.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(vl), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x29, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(vl)
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x29, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_PAGING, encodePaging(0x29, vl.pageRegister!))
    await client.request(Cmd.DEV_WRITE_CLEAR, encodeWriteClear(0x29, vl.writeClear!))
    await client.request(Cmd.DEV_MEASURE, encodeMeasure(0x29, vl.measure!))
    for (const w of vl53l0xBehaviour({ distanceMm: 1234 }, image)) await client.writeMemory(0x29, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x29, 1))
    // Ten times a second the simulated flight controller reads the last result, clears the interrupt and starts the
    // next ranging the way INAV does: 0x80, page 1, 0x00 = 0, stop variable, 0x00 = 1, page 0, 0x80, start.
    // Nobody on this side touches the registers: every state seen here was made by the bridge.
    const seen = { ready: false, cleared: false }
    const deadline = Date.now() + 8000
    let mem = image
    while (!(seen.ready && seen.cleared) && Date.now() < deadline) {
      mem = (await client.readMemory(0x29, 0, vl.memSize))!.data
      const s = decodeVl53l0x(mem)
      // The start bit never stays set: the bridge takes it back within the write that sets it.
      expect(mem[VL53L0X_REG.SYSRANGE_START] & 0x01).toBe(0)
      if (s.dataReady) {
        expect(s).toMatchObject({ measured: true, rangeMm: 1234 })
        seen.ready = true
      } else if (seen.ready) seen.cleared = true
    }
    expect(seen).toEqual({ ready: true, cleared: true })
    // The writes on page 1 went to page 1: 0x00 = 1 there is not a start, and the stop variable is where it was.
    while (mem[VL53L0X_REG.PAGE_SELECT] !== 0 && Date.now() < deadline) mem = (await client.readMemory(0x29, 0, vl.memSize))!.data
    expect([mem[VL53L0X_REG.PAGE_SELECT], mem[0x100], mem[VL53L0X_REG.STOP_VARIABLE], mem[0x91], mem[VL53L0X_REG.SYSTEM_INTERRUPT_CLEAR]]).toEqual([0, 0x01, image[VL53L0X_REG.STOP_VARIABLE], 0x00, 0x01])
    // A new distance, set the way the app does it, comes back from the next ranging.
    for (const w of vl53l0xBehaviour({ distanceMm: 87 }, mem)) await client.writeMemory(0x29, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    let range = 0
    while (range !== 87 && Date.now() < deadline) range = decodeVl53l0x((await client.readMemory(0x29, 0, vl.memSize))!.data).rangeMm
    expect(range).toBe(87)
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x29))
  }, 15000)

  it('simulates an LM75: two-byte registers behind a one-byte pointer', async () => {
    const lm = deviceType('lm75')!
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x48, kind: lm.kind, regAddrBytes: 1, autoIncrement: true, memSize: lm.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(lm), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x48, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(lm)
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x48, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_REG_WIDTH, encodeRegWidth(0x48, lm.registerBytes!))
    for (const w of lm75Behaviour({ temperatureC: -10.5 }, image)) await client.writeMemory(0x48, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    const decoder = new TraceDecoder(info.ticksPerUs)
    const reads: number[][] = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) for (const r of decoder.feed(frame.payload)) if (r.address === 0x48 && r.read && r.acked) reads.push(r.bytes)
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x48, 1))
    // The simulated flight controller reads two bytes from register 0 ten times a second, like INAV.
    const deadline = Date.now() + 8000
    while (reads.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    expect(reads.length).toBeGreaterThanOrEqual(3)
    for (const bytes of reads) expect(bytes).toEqual([0xf5, 0x80])
    // A new temperature, set the way the app does it, is what the next reads return: both bytes together.
    const mem = (await client.readMemory(0x48, 0, lm.memSize))!.data
    for (const w of lm75Behaviour({ temperatureC: 40 }, mem)) await client.writeMemory(0x48, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    const before = reads.length
    while (reads.length < before + 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    await client.request(Cmd.TRACE, Uint8Array.of(0))
    client.onEvent = () => undefined
    for (const bytes of reads) expect([[0xf5, 0x80], [0x28, 0x00]]).toContainEqual(bytes)
    expect(reads.at(-1)).toEqual([0x28, 0x00])
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x48))
  }, 15000)

  it('simulates a TeraRanger Evo: a command byte, then its answer in the next read', async () => {
    const evo = deviceType('teraranger_evo')!
    const info = await client.hello()
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x31, kind: evo.kind, regAddrBytes: 1, autoIncrement: true, memSize: evo.memSize, timing: NO_DELAYS }))
    for (const run of nonDefaultRuns(buildWriteMask(evo), 0xff, info.maxAtomicWrite)) await client.writeMemory(0x31, run.offset, run.bytes, info.maxAtomicWrite, MemSpace.WRITE_MASK)
    const image = buildResetImage(evo)
    for (const run of nonDefaultRuns(image, 0x00, info.maxAtomicWrite)) await client.writeMemory(0x31, run.offset, run.bytes, info.maxAtomicWrite)
    await client.request(Cmd.DEV_REG_WIDTH, encodeRegWidth(0x31, evo.registerBytes!))
    const params = { distanceMm: 1234, minRangeMm: 500, maxRangeMm: 60000, unable: 0 }
    for (const w of evoBehaviour(params, image)) await client.writeMemory(0x31, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    const decoder = new TraceDecoder(info.ticksPerUs)
    const log: { read: boolean; bytes: number[] }[] = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) for (const r of decoder.feed(frame.payload)) if (r.address === 0x31 && r.acked) log.push({ read: r.read, bytes: r.bytes })
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x31, 1))
    // The simulated flight controller asks WHO_AM_I, then triggers a reading and reads three bytes, ten times a second.
    const distances = (): number[][] => log.filter((r) => r.read && r.bytes.length === 3).map((r) => r.bytes)
    const deadline = Date.now() + 8000
    while (distances().length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    expect(distances().length).toBeGreaterThanOrEqual(3)
    for (const bytes of distances()) expect(bytes).toEqual([0x04, 0xd2, evoCrc8([0x04, 0xd2])])
    // A read follows the command before it: 0xA1 after WHO_AM_I, the distance after TRIGGER READING.
    for (let i = 1; i < log.length; i++) {
      if (!log[i].read) continue
      expect(log[i - 1]).toMatchObject({ read: false })
      expect(log[i].bytes).toEqual(log[i - 1].bytes[0] === EVO_CMD.WHO_AM_I ? [0xa1] : [0x04, 0xd2, evoCrc8([0x04, 0xd2])])
    }
    // The target goes out of reach, set the way the app does it: the next answers say so, checksum included.
    const mem = (await client.readMemory(0x31, 0, evo.memSize))!.data
    for (const w of evoBehaviour({ ...params, distanceMm: 61000 }, mem)) await client.writeMemory(0x31, w.offset, Uint8Array.from(w.bytes), info.maxAtomicWrite)
    const before = distances().length
    while (distances().length < before + 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    await client.request(Cmd.TRACE, Uint8Array.of(0))
    client.onEvent = () => undefined
    for (const bytes of distances()) expect([[0x04, 0xd2, evoCrc8([0x04, 0xd2])], [0xff, 0xff, 0x24]]).toContainEqual(bytes)
    expect(distances().at(-1)).toEqual([0xff, 0xff, 0x24])
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x31))
  }, 15000)

  it('makes a device stay silent at random, as often as asked', async () => {
    const pcf = deviceType('pcf8574')!
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x20, kind: pcf.kind, regAddrBytes: 0, autoIncrement: false, memSize: pcf.memSize, timing: pcf.timing }))
    const device = async (): Promise<{ transactions: number; faultNacks: number }> => (await client.stats()).devices.find((d) => d.address === 0x20)!
    const until = async (done: (d: { transactions: number; faultNacks: number }) => boolean): Promise<{ transactions: number; faultNacks: number }> => {
      const deadline = Date.now() + 8000
      for (;;) {
        const d = await device()
        if (done(d) || Date.now() > deadline) return d
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    // Always: the simulated flight controller keeps asking for the expander and never finds it.
    await client.request(Cmd.DEV_FAULT, encodeFault(0x20, I2cFault.NO_ANSWER, 1, 1))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x20, 1))
    let d = await until((s) => s.faultNacks >= 3)
    expect(d.faultNacks).toBeGreaterThanOrEqual(3)
    expect(d.transactions).toBe(0)
    // Half of the time: it finds it sometimes.
    await client.request(Cmd.DEV_FAULT, encodeFault(0x20, I2cFault.NO_ANSWER, 1, 2))
    const before = d.faultNacks
    d = await until((s) => s.transactions >= 5 && s.faultNacks >= before + 5)
    expect(d.transactions).toBeGreaterThanOrEqual(5)
    expect(d.faultNacks).toBeGreaterThanOrEqual(before + 5)
    // Never again.
    await client.request(Cmd.DEV_FAULT, encodeFault(0x20, I2cFault.NO_ANSWER, 0, 2))
    const silent = (await device()).faultNacks
    const answered = (await device()).transactions
    d = await until((s) => s.transactions >= answered + 10)
    expect(d.transactions).toBeGreaterThanOrEqual(answered + 10)
    expect(d.faultNacks).toBe(silent)
    expect((await client.raw(Cmd.DEV_FAULT, encodeFault(0x20, I2cFault.NO_ANSWER, 3, 2))).status).toBe(Status.BAD_ARG)
    await client.request(Cmd.DEV_REMOVE, Uint8Array.of(0x20))
  }, 30000)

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
    // The simulated flight controller also looks for an I/O expander at 0x20, a barometer at 0x76, a compass at
    // 0x0E, an airspeed sensor at 0x28, a rangefinder at 0x29 and a thermometer at 0x48; nobody is there, and the trace shows it.
    const probes = records.filter((r) => [0x20, 0x76, 0x0e, 0x28, 0x29, 0x48].includes(r.address))
    expect(probes.length).toBeGreaterThan(0)
    for (const r of probes) expect(r).toMatchObject({ read: r.address === 0x28, acked: false, bytes: [] })
    // Everything else goes to the display: commands one by one, pixels a page at a time.
    const display = records.filter((r) => r.address === 0x3c)
    for (const r of display) expect(r).toMatchObject({ address: 0x3c, read: false, acked: true, end: 'stop' })
    const sizes = new Set(display.map((r) => r.bytes.length))
    expect([...sizes].sort((a, b) => a - b)).toEqual([2, 129])
    expect(display.find((r) => r.bytes.length === 129)!.bytes[0]).toBe(0x40)
    for (let i = 1; i < records.length; i++) expect(records[i].timeUs).toBeGreaterThan(records[i - 1].timeUs)
  }, 10000)

  it('listens without answering: its own display stays silent, the real EEPROM on the bus is heard', async () => {
    const info = await client.hello()
    await client.request(Cmd.RESET)
    await client.request(Cmd.LISTEN, Uint8Array.of(1))
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x3c, kind: ssd.kind, regAddrBytes: 0, autoIncrement: false, memSize: ssd.memSize, timing: ssd.timing }))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x3c, 1))
    const decoder = new TraceDecoder(info.ticksPerUs)
    const records: ReturnType<TraceDecoder['feed']> = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) records.push(...decoder.feed(frame.payload))
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    const heard = (): number => records.filter((r) => r.address === 0x50 && r.read).length
    let deadline = Date.now() + 5000
    while (heard() < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    const stats = await client.stats()
    expect(stats.listenOnly).toBe(true)
    expect(stats.devices.find((d) => d.address === 0x3c)).toMatchObject({ online: true, transactions: 0 })
    // The simulated flight controller reads four bytes from register 0 of an EEPROM that is not the bridge's.
    const eeprom = records.filter((r) => r.address === 0x50)
    expect(heard()).toBeGreaterThanOrEqual(3)
    for (const r of eeprom) expect(r).toMatchObject(r.read ? { acked: true, foreign: true, bytes: [0xde, 0xad, 0xbe, 0xef], lastNacked: true, end: 'stop' } : { acked: true, foreign: true, bytes: [0x00], lastNacked: false, end: 'restart' })
    // It keeps looking for the display, which the bridge has but does not answer for.
    const display = records.filter((r) => r.address === 0x3c)
    expect(display.length).toBeGreaterThan(0)
    for (const r of display) expect(r).toMatchObject({ acked: false, foreign: false, bytes: [] })

    // Listening off: the display is found and drawn on.
    await client.request(Cmd.LISTEN, Uint8Array.of(0))
    records.length = 0
    deadline = Date.now() + 5000
    while (!records.some((r) => r.address === 0x3c && r.bytes.length === 129) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    expect(records.some((r) => r.address === 0x3c && r.acked && !r.foreign && r.bytes.length === 129)).toBe(true)
    expect((await client.stats()).listenOnly).toBe(false)
    await client.request(Cmd.RESET)
    client.onEvent = () => undefined
  }, 15000)

  it('simulates an SH1106 and an SH1107 the flight controller takes for what they are', async () => {
    for (const [id, top] of [['sh1106', 0], ['sh1107', 64]] as const) {
      const type = deviceType(id)!
      const g = type.oled!
      await client.request(Cmd.RESET)
      // The flight controller has to miss the display it was drawing on, or it would not initialise the next one.
      await new Promise((r) => setTimeout(r, 600))
      await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x3c, kind: type.kind, regAddrBytes: 0, autoIncrement: false, memSize: type.memSize, timing: type.timing }))
      const before = await client.readMemory(0x3c, 0, type.memSize)
      expect(before!.data.length).toBe(type.memSize)
      expect(decodeOledState(before!.data, g)).toMatchObject({ displayOn: false, contrast: 0x80, addressingMode: 2, commandCount: 0 })
      await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x3c, 1))

      let state = decodeOledState(before!.data, g)
      let data = before!.data
      const deadline = Date.now() + 8000
      while ((!state.displayOn || state.dataCount < 2048) && Date.now() < deadline) {
        const mem = await client.readMemory(0x3c, 0, type.memSize)
        data = mem!.data
        state = decodeOledState(data, g)
      }
      expect(state).toMatchObject({ displayOn: true, segRemap: true, comScanDec: true, multiplex: 63 })
      const px = renderOled(data, g, state)
      const at = (x: number, y: number): number => px[(top + y) * g.width + x]
      // The frame the flight controller draws is all there: on the SH1106 it wrote two RAM columns further right.
      for (let x = 0; x < 128; x++) expect(at(x, 0) + at(x, 63)).toBe(2)
      for (let y = 0; y < 64; y++) expect(at(0, y) + at(127, y)).toBe(2)
      expect([at(9, 8), at(10, 8), at(11, 8), at(10, 11), at(8, 11), at(12, 11)]).toEqual([1, 1, 1, 1, 0, 0])
      // An SH1107 driven like a 128x64 display leaves the other half of its panel dark.
      if (top) expect(px.subarray(0, top * g.width).some((v) => v !== 0)).toBe(false)
    }
    await client.request(Cmd.RESET)
  }, 20000)

  it('holds a bus line low between two transactions, and the flight controller clocks the bus by hand', async () => {
    const info = await client.hello()
    await client.request(Cmd.RESET)
    await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: 0x3c, kind: ssd.kind, regAddrBytes: 0, autoIncrement: false, memSize: ssd.memSize, timing: ssd.timing }))
    await client.request(Cmd.DEV_ONLINE, Uint8Array.of(0x3c, 1))
    const decoder = new TraceDecoder(info.ticksPerUs)
    const records: ReturnType<TraceDecoder['feed']> = []
    client.onEvent = (frame) => {
      if (frame.cmd === Cmd.EVT_TRACE) records.push(...decoder.feed(frame.payload))
    }
    await client.request(Cmd.TRACE, Uint8Array.of(1))
    const until = async (done: () => Promise<boolean> | boolean, ms = 8000): Promise<void> => {
      for (const deadline = Date.now() + ms; !(await done()) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 10))
    }
    await until(() => records.some((r) => r.address === 0x3c && r.acked))
    expect(await client.hold()).toMatchObject({ state: 'idle', sdaHigh: true, sclHigh: true, count: 0 })

    // Until released. The flight controller is drawing: the hold begins after the STOP of the transaction in flight.
    let hold = decodeHold((await client.request(Cmd.HOLD, encodeHold('sda', 0))).data)
    expect(['active', 'waitingForBus']).toContain(hold.state)
    await until(async () => (await client.hold()).state === 'active')
    expect((await client.raw(Cmd.HOLD, encodeHold('scl', 5000))).status).toBe(Status.HOLD)
    const transactions = (await client.stats()).devices[0].transactions
    // Its starts are refused; after 10 ms it clocks the bus: 8 pulses and the clock of a STOP, again and again.
    await until(async () => (await client.hold()).sclPulses >= 18)
    hold = await client.hold()
    expect(hold).toMatchObject({ state: 'active', lines: 'sda', sdaHigh: false, count: 1, sdaFalls: 0 })
    expect(hold.sclPulses % 9).toBe(0)
    expect(hold.sclPulses).toBeGreaterThanOrEqual(18)
    expect((await client.stats()).devices[0].transactions).toBe(transactions)
    hold = decodeHold((await client.request(Cmd.HOLD, HOLD_RELEASE)).data)
    expect(hold).toMatchObject({ state: 'idle', sdaHigh: true, sclHigh: true, count: 1 })
    // The bus works again: the display is found and drawn on.
    await until(async () => (await client.stats()).devices[0].transactions > transactions + 20)
    expect((await client.stats()).devices[0].transactions).toBeGreaterThan(transactions + 20)

    // With an end of its own, on both lines.
    await client.request(Cmd.HOLD, encodeHold('both', 30_000))
    await until(async () => (await client.hold()).count === 2 && (await client.hold()).state === 'idle')
    hold = await client.hold()
    expect(hold).toMatchObject({ state: 'idle', lines: 'both', count: 2, sclPulses: 0, sdaFalls: 0 })
    expect(hold.durationUs).toBeGreaterThan(29_900)
    expect(hold.durationUs).toBeLessThan(30_100)
    await until(() => {
      const ends = records.filter((r) => r.hold && !r.hold.begin)
      return ends.length >= 2 && records.some((r) => r.acked && r.timeUs > ends[1].timeUs)
    })
    await client.request(Cmd.TRACE, Uint8Array.of(0))
    client.onEvent = () => undefined
    const holds = records.filter((r) => r.hold)
    expect(holds.map((r) => [r.hold!.lines, r.hold!.begin])).toEqual([['sda', true], ['sda', false], ['both', true], ['both', false]])
    expect(Math.round(holds[3].hold!.durationUs! / 1000)).toBe(30)
    // Nothing was acknowledged while a line was held, and the entry before a hold is the end of a transaction.
    for (const [begin, end] of [[holds[0], holds[1]], [holds[2], holds[3]]]) {
      expect(records.filter((r) => !r.hold && r.acked && r.timeUs > begin.timeUs && r.timeUs < end.timeUs)).toEqual([])
      expect(records[records.indexOf(begin) - 1].end).toBe('stop')
    }
    expect(records.some((r) => r.acked && r.timeUs > holds[3].timeUs)).toBe(true)
    await client.request(Cmd.RESET)
  }, 30000)
})

// ---------------------------------------------------------------------------------------------------------------

describe.skipIf(!existsSync(simExe))('I2C simulator without the window (what the MCP tools do)', () => {
  // The PC build of the bridge behind a TCP port, a fresh one for every connection, as tcp-bridge.mjs serves it.
  let server: net.Server
  let port = 0
  const pushed: unknown[][] = []
  const simulator = new I2cSimulator({ status: () => undefined, memory: () => undefined, trace: () => undefined, devices: (d) => pushed.push(d) })
  const remote = new I2cRemote(simulator)
  type Status = { running: boolean; ready: boolean; bridge: { firmware: string; hardware: string } | null; bus_log_last_id: number; line_hold: { state: string; holds_begun: number; scl_pulses_by_master: number; last_hold_ms?: number }; devices: { address: string; type: string; online: boolean; timing: Record<string, number>; params: Record<string, number>; on_the_bus: boolean; stats: { transactions: number } | null }[] }
  const status = (): Status => remote.status() as Status
  const device = (address: string): Status['devices'][number] => status().devices.find((d) => d.address === address)!
  const until = async (done: () => boolean, ms = 10000): Promise<void> => {
    for (const deadline = Date.now() + ms; !done() && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20))
  }

  beforeAll(async () => {
    server = net.createServer((sock) => {
      const child = spawn(simExe, [], { stdio: ['pipe', 'pipe', 'ignore'] })
      sock.pipe(child.stdin)
      child.stdout.pipe(sock)
      child.stdin.on('error', () => undefined)
      sock.on('error', () => undefined)
      sock.on('close', () => child.kill())
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as net.AddressInfo).port
  })
  afterAll(async () => {
    simulator.stop()
    await new Promise((r) => setTimeout(r, 200))
    server.close()
  })

  it('says why it cannot connect, and does not keep trying behind the back of the caller', async () => {
    const free = net.createServer()
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r))
    const closed = (free.address() as net.AddressInfo).port
    await new Promise((r) => free.close(r))
    await expect(remote.connect({ tcp_port: closed })).rejects.toThrow(/ECONNREFUSED|connect/i)
    expect(status().running).toBe(false)
    await expect(remote.connect({})).rejects.toThrow(/serial_port/)
    await expect(remote.holdLines({ lines: 'sda' })).rejects.toThrow(/not connected/)
  }, 20000)

  it('connects, reports the firmware and runs the device models as the app does', async () => {
    // Devices can be listed before there is a bridge; they go on the bus with the connection.
    await remote.addDevice({ type: 'ssd1306' })
    expect(device('0x3C')).toMatchObject({ type: 'ssd1306', on_the_bus: false })
    const connected = (await remote.connect({ tcp_port: port })) as Status
    expect(connected).toMatchObject({ running: true, ready: true, bridge: { firmware: '0.16', hardware: 'PC simulator of the bridge' } })
    const added = (await remote.addDevice({ type: 'qmc5883l', params: { fieldX: 30 } })) as { device: Status['devices'][number] }
    expect(added.device).toMatchObject({ address: '0x0D', type: 'qmc5883l', online: true, params: { fieldX: 30, fieldY: 0 } })
    expect(pushed.at(-1)).toHaveLength(2)
    await expect(remote.addDevice({ type: 'nothing' })).rejects.toThrow(/Unknown device type/)
    await expect(remote.addDevice({ type: 'lm75', address: '0x0D' })).rejects.toThrow(/share the address/)
    await expect(remote.setDevice({ device: '0x0D', params: { fieldX: 5000 } })).rejects.toThrow(/fieldX must be/)
    await expect(remote.setDevice({ device: '0x0D', timing: { stretch: 1 } })).rejects.toThrow(/Unknown timing field/)
    await expect(remote.setDevice({ device: 0x44, online: false })).rejects.toThrow(/No simulated device 0x44/)
    expect(status().devices).toHaveLength(2)

    // The pretend flight controller puts the compass into continuous mode in the 8 G range (3000 LSB/G), and the
    // behaviour of the device model keeps the field of the conditions in its data registers.
    const data = (): string => (remote.readMemory({ device: 'qmc5883l', offset: 0, length: 2 }) as { bytes: string }).bytes
    await until(() => (device('0x0D').stats?.transactions ?? 0) > 10 && data() === '84 03')
    expect(data()).toBe('84 03')
    await remote.setDevice({ device: 13, params: { fieldX: -10 } })
    await until(() => data() === 'D4 FE')
    expect(data()).toBe('D4 FE')
    expect((remote.readMemory({ device: '0x0D', offset: 9, length: 1 }) as { registers: { name: string; value: string }[] }).registers[0].value).toBe('1D')
  }, 30000)

  it('changes the timing of a device while its transactions are being stretched', async () => {
    const before = device('0x0D').stats!.transactions
    // Every address of the compass is now acknowledged 3 s late: for the bridge the bus is never idle for long.
    expect(((await remote.setDevice({ device: '0x0D', timing: { addr_stretch_us: 3_000_000 } })) as { device: Status['devices'][number] }).device.timing).toMatchObject({ addr_stretch_us: 3_000_000, write_stretch_us: 0 })
    await until(() => device('0x0D').stats!.transactions > before + 2, 20000)
    await remote.setDevice({ device: '0x0D', timing: { addr_stretch_us: 0 } })
    expect(device('0x0D').timing.addr_stretch_us).toBe(0)
    const after = device('0x0D').stats!.transactions
    await until(() => device('0x0D').stats!.transactions > after + 20)
    expect(device('0x0D').stats!.transactions).toBeGreaterThan(after + 20)
    // Offline and a permanent "no answer" are told apart in the counters.
    await remote.setDevice({ device: '0x0D', no_answer: { count: 1, of: 1 } })
    await until(() => ((device('0x0D').stats as { fault_nacks?: number } | null)?.fault_nacks ?? 0) > 2)
    expect((device('0x0D').stats as unknown as { fault_nacks: number }).fault_nacks).toBeGreaterThan(2)
    await remote.setDevice({ device: '0x0D', no_answer: { count: 0, of: 1 }, online: false })
    expect(device('0x0D').online).toBe(false)
    await remote.setDevice({ device: '0x0D', online: true })
  }, 60000)

  it('holds a line, shows what the flight controller did about it and has it in the bus log with times', async () => {
    const mark = status().bus_log_last_id
    expect(mark).toBeGreaterThan(0)
    const held = (await remote.holdLines({ lines: 'sda' })) as { line_hold: Status['line_hold']; note: string }
    expect(['active', 'waiting_for_idle_bus']).toContain(held.line_hold.state)
    await until(() => status().line_hold.state === 'active' && status().line_hold.scl_pulses_by_master >= 9)
    expect(status().line_hold).toMatchObject({ state: 'active', lines: 'sda', sda_level: 'low', scl_level: 'high' })
    expect(status().line_hold.scl_pulses_by_master).toBeGreaterThanOrEqual(9)
    await expect(remote.holdLines({ lines: 'scl', duration_ms: 5 })).rejects.toThrow(/already held/)
    await expect(remote.holdLines({ lines: 'scl', duration_ms: 0.5 })).rejects.toThrow(/1 ms to 10 s/)
    const released = (await remote.releaseLines()) as { line_hold: Status['line_hold'] }
    expect(released.line_hold).toMatchObject({ state: 'idle', holds_begun: 1, sda_level: 'high' })
    expect(released.line_hold.last_hold_ms).toBeGreaterThan(10)

    // Armed on the compass: a short hold of the clock right after its next transaction.
    const armed = (await remote.holdLines({ lines: 'scl', duration_ms: 5, after_device: '0x0D' })) as { line_hold: Status['line_hold'] }
    expect(['waiting_for_device', 'waiting_for_idle_bus', 'active', 'idle']).toContain(armed.line_hold.state)
    await until(() => status().line_hold.holds_begun === 2 && status().line_hold.state === 'idle')
    expect(status().line_hold).toMatchObject({ state: 'idle', lines: 'scl', holds_begun: 2 })
    expect(Math.round(status().line_hold.last_hold_ms!)).toBe(5)

    type Rec = { id: number; time: string; bridge_ms: number; event?: string; lines?: string; held_for_ms?: number; address?: string; answered?: boolean; bytes?: string }
    let log = { records: [] as Rec[], last_id: mark, more: false, recording: false }
    await until(() => {
      log = remote.busLog({ after_id: mark, limit: 2000 }) as typeof log
      return log.records.filter((r) => r.event).length >= 4 && log.records.at(-1)!.event === undefined
    })
    expect(log.recording).toBe(true)
    const events = log.records.filter((r) => r.event)
    expect(events.map((r) => [r.event, r.lines])).toEqual([['line_hold_begins', 'sda'], ['line_hold_ends', 'sda'], ['line_hold_begins', 'scl'], ['line_hold_ends', 'scl']])
    expect(events[1].held_for_ms).toBeCloseTo(released.line_hold.last_hold_ms!, 0)
    expect(events[3].held_for_ms).toBeCloseTo(5, 1)
    // The record before the armed hold is the transaction of the compass it waited for.
    expect(log.records[log.records.indexOf(events[2]) - 1]).toMatchObject({ address: '0x0D', answered: true })
    for (let i = 1; i < log.records.length; i++) expect(log.records[i].id).toBeGreaterThan(log.records[i - 1].id)
    expect(Math.abs(Date.parse(log.records.at(-1)!.time) - Date.now())).toBeLessThan(5000)
    // The first transactions after each release are answered.
    expect(log.records.slice(log.records.indexOf(events[3])).some((r) => r.answered)).toBe(true)
    // Reading on from where the last call ended, and one device at a time.
    const next = remote.busLog({ after_id: log.last_id, limit: 5 }) as typeof log
    for (const r of next.records) expect(r.id).toBeGreaterThan(log.last_id)
    const compass = remote.busLog({ after_id: mark, device: '0x0D', limit: 2000 }) as typeof log
    expect(compass.records.filter((r) => r.event)).toHaveLength(4)
    expect(new Set(compass.records.filter((r) => !r.event).map((r) => r.address))).toEqual(new Set(['0x0D']))
  }, 40000)

  it('is offered by the MCP server as the i2c_* tools, the changing ones only when sending is allowed', async () => {
    const { McpHost } = await import('../src/main/mcp')
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
    const freePort = async (): Promise<number> => {
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const found = (probe.address() as net.AddressInfo).port
      await new Promise((r) => probe.close(r))
      return found
    }
    const host = new McpHost({ session: {} as never, capture: {} as never, i2c: simulator })
    const names = async (allowWrite: boolean): Promise<{ tools: string[]; call: (name: string, args?: Record<string, unknown>) => Promise<unknown>; close: () => Promise<void> }> => {
      // A port of its own each time: the HTTP client keeps connections to the one before.
      const st = await host.apply({ enabled: true, port: await freePort(), allowWrite })
      expect(st.error).toBeNull()
      const client = new Client({ name: 'test', version: '0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(st.url)))
      const tools = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('i2c_'))
      const call = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
        const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
        if (res.isError) throw new Error(res.content[0].text)
        return JSON.parse(res.content[0].text)
      }
      return { tools, call, close: () => client.close() }
    }
    try {
      const readOnly = await names(false)
      expect(readOnly.tools.sort()).toEqual(['i2c_get_bus_log', 'i2c_list_device_types', 'i2c_read_memory', 'i2c_status'])
      await readOnly.close()
      const all = await names(true)
      expect(all.tools).toHaveLength(12)
      expect(((await all.call('i2c_list_device_types')) as { type: string }[]).map((t) => t.type)).toContain('qmc5883l')
      expect(await all.call('i2c_status')).toMatchObject({ ready: true, bridge: { firmware: '0.16' } })
      // A change through the server reaches the bridge: the field of the compass, then a short hold of the clock.
      expect(await all.call('i2c_set_device', { device: '0x0D', params: { fieldY: 12.5 }, timing: { busy_after_write_us: 100 } })).toMatchObject({ device: { params: { fieldY: 12.5 }, timing: { busy_after_write_us: 100 } } })
      const holds = status().line_hold.holds_begun
      await all.call('i2c_hold_lines', { lines: 'scl', duration_ms: 2 })
      await until(() => status().line_hold.holds_begun === holds + 1 && status().line_hold.state === 'idle')
      expect(await all.call('i2c_release_lines')).toMatchObject({ line_hold: { state: 'idle', holds_begun: holds + 1 } })
      await expect(all.call('i2c_set_device', { device: '0x0D', params: { nothing: 1 } })).rejects.toThrow(/has no parameter/)
      const log = (await all.call('i2c_get_bus_log', { device: 13, limit: 3 })) as { records: unknown[]; more: boolean }
      expect(log.records).toHaveLength(3)
      expect(log.more).toBe(true)
      await all.close()
    } finally {
      await host.stop()
    }
  }, 30000)

  it('takes a device off the bus and keeps the list when it disconnects', async () => {
    expect(await remote.removeDevice({ device: 'ssd1306' })).toMatchObject({ removed: '0x3C', devices_left: ['0x0D qmc5883l'] })
    expect(status().devices).toHaveLength(1)
    expect(remote.disconnect()).toMatchObject({ running: false, bridge: null })
    expect(status().devices.map((d) => [d.address, d.on_the_bus])).toEqual([['0x0D', false]])
  }, 10000)
})
