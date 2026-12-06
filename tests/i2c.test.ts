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
  encodeReadClear,
  type BridgeFrame
} from '@shared/i2cBridge'
import { buildResetImage, buildWriteMask, decodePcf8574, defaultGenerator, deviceFaults, deviceParamsAt, deviceType, hasGenerators, I2C_DEVICE_TYPES, PCF8574_INPUTS, newI2cDevice, nonDefaultRuns, SSD1306_MEM_SIZE, SSD1306_STATE_OFFSET, SSD1306_UNKNOWN_OFFSET, validateDevices, type I2cDeviceType } from '@shared/i2cDevices'
import { BMP280_NEXT, BMP280_REG, bmp280Behaviour, bmp280Compensate, bmp280MeasureUs, bmp280Raw, decodeBmp280 } from '@shared/bmp280'
import { decodeIst8310, IST8310_NEXT, IST8310_REG, ist8310Behaviour, ist8310Raw } from '@shared/ist8310'
import { airspeedMs, decodeMs4525, ms4525Behaviour, ms4525PressureRaw, ms4525TemperatureRaw } from '@shared/ms4525'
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
    expect(info).toMatchObject({ protocol: 1, chip: 0, maxAtomicWrite: 64, maxMemory: 4096, firmware: '0.6' })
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
    // 0x0E and an airspeed sensor at 0x28; nobody is there, and the trace shows it.
    const probes = records.filter((r) => [0x20, 0x76, 0x0e, 0x28].includes(r.address))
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
})
