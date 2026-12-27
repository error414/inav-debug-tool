import type { MeasureRule, ReadClearRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * iSentek IST8308 3-axis magnetometer.
 *
 * The datasheets that can be had (version 2.0 and the older 1.8) do not contain the register map. What is below
 * comes from three places, and says which:
 *
 * Datasheet 2.0: addresses 0x0C-0x0F by CAD0 / CAD1 (0x0C when they float), up to 400 kHz, 14-bit output, a dynamic
 * range of +-500 uT at 6.6 LSB/uT or +-200 uT at 13.2 LSB/uT, output data rates up to 200 Hz ("200 Hz ODR can be
 * achieved with OSR <= 8"), OSRCNTL at 0x41, power-on reset up to 50 ms, standby after reset.
 *
 * Datasheet 1.8, chapter 3: the modes. Standby after power-on; suspend through ACTR (0x20) = 0x02, active again
 * with 0x00; single measurement with CNTL2[4:0] = 00001 - the data go to the data registers, CNTL2[4:0] returns
 * to 00000 and DRDY in STAT (0x10) is set; "when any of the measurement data registers or STAT register is read,
 * DRDY bit turns to 0"; continuous measurement with other values of CNTL2; self test with STR (0x0C) = 0x40, which
 * changes the polarity of all three outputs; TCCNTL at 0x40.
 *
 * The open-source drivers of ArduPilot (AP_Compass_IST8308.cpp) and PX4 (iSentek_IST8308_registers.hpp), which
 * agree with each other, for what neither datasheet has: WAI at 0x00 reads 0x08; DRDY is bit 0 and DOR bit 1 of
 * STAT; the data in 0x11-0x16, X, Y, Z, low byte first; CNTL1 at 0x30 (noise suppression filter, bits 5-6), CNTL2
 * at 0x31, CNTL3 at 0x32 (bit 0 soft reset, clears itself; bit 2 DRDY pin polarity, bit 3 DRDY pin enable), CNTL4 at
 * 0x34 (bit 0: +-200 uT instead of +-500 uT); the continuous modes of CNTL2: 0x02 10 Hz, 0x04 20 Hz, 0x06 50 Hz,
 * 0x08 100 Hz, 0x0A 200 Hz, 0x0B 8 Hz, 0x0C 1 Hz, 0x0D 0.5 Hz; OSRCNTL: bits 0-2 for X and Z, bits 3-5 for Y,
 * 0-5 = 1, 2, 4, 8, 16, 32 samples, 16 good for 100 Hz at most and 32 for 50 Hz.
 * No code of INAV was used.
 *
 * Assumed, because none of the three says:
 *  - the registers other than WAI read 0x00 after reset;
 *  - a measurement takes 5 ms with up to 8 samples, 10 ms with 16 and 20 ms with 32 (the highest data rate each
 *    allows); a continuous mode that asks for more than that measures as fast as it can;
 *  - DOR: set when a result of a continuous mode replaces one nobody read, cleared together with DRDY;
 *  - a field past the dynamic range stops at its end.
 *
 * The bridge keeps the registers and does what has to happen on time: a single measurement and its end, the
 * measurements of a continuous mode with DRDY and DOR, DRDY cleared by a read, and the part of the soft reset that
 * cannot wait (standby, status cleared). The app keeps the result of the next measurement ready (the field set by
 * the user in the scale of the dynamic range, with the polarity inverted in self test), finishes the soft reset,
 * and tells the bridge what the mode in CNTL2 means: a continuous mode has one of eight codes and its own period,
 * so the rule for it is sent when the app sees the code (firmware 0.18 starts the measurement with a rule that comes
 * after its trigger value). In suspend mode the rule is taken away, and nothing is measured.
 * The app follows the flight controller with a delay of about 50 ms: a continuous mode gives its first result that
 * much later than the real part, and a new dynamic range or oversampling counts from the first measurement after
 * that delay; the reset bit reads 1 for that long.
 * Not simulated: the self test mode of CNTL2 (0x10), the noise suppression filter, temperature compensation, the
 * DRDY pin and its settings, the RSTN pin and noise.
 */

export const IST8308_DEVICE_ID = 0x08
/** 256 registers, then what the bridge needs: the result of the next measurement at IST8308_NEXT. */
export const IST8308_MEM_SIZE = 512
export const IST8308_NEXT = 0x100
export const IST8308_LSB_PER_UT = { range500: 6.6, range200: 13.2 } as const

export const IST8308_REG = {
  WAI: 0x00,
  STR: 0x0c,
  STAT: 0x10,
  DATA: 0x11,
  ACTR: 0x20,
  CNTL1: 0x30,
  CNTL2: 0x31,
  CNTL3: 0x32,
  CNTL4: 0x34,
  TCCNTL: 0x40,
  OSRCNTL: 0x41
} as const

const STAT_DRDY = 0x01
const STAT_DOR = 0x02
const STR_SELF_TEST = 0x40
const ACTR_SUSPEND = 0x02
const CNTL2_MODE = 0x1f
const MODE_STANDBY = 0x00
const MODE_SINGLE = 0x01
const MODE_SELF_TEST = 0x10
const CNTL3_SRST = 0x01
const CNTL4_RANGE_200 = 0x01
/** Measurements per second for the continuous modes of CNTL2. */
const ODR_HZ: Record<number, number> = { 0x02: 10, 0x04: 20, 0x06: 50, 0x08: 100, 0x0a: 200, 0x0b: 8, 0x0c: 1, 0x0d: 0.5 }
const OSR_SAMPLES = [1, 2, 4, 8, 16, 32]
/** The registers a soft reset takes back to 0x00. */
const WRITABLE = [IST8308_REG.STR, IST8308_REG.ACTR, IST8308_REG.CNTL1, IST8308_REG.CNTL2, IST8308_REG.CNTL4, IST8308_REG.TCCNTL, IST8308_REG.OSRCNTL]

export const IST8308_REGISTERS: I2cRegisterDef[] = [
  { name: 'WAI', offset: IST8308_REG.WAI, size: 1, access: 'ro', reset: [IST8308_DEVICE_ID], description: 'Who am I: 0x08' },
  { name: 'STR', offset: IST8308_REG.STR, size: 1, access: 'rw', reset: [0x00], description: 'Self test: 0x40 inverts the polarity of the three outputs' },
  { name: 'STAT', offset: IST8308_REG.STAT, size: 1, access: 'ro', description: 'DRDY (bit 0), DOR (bit 1)' },
  { name: 'DATAX', offset: IST8308_REG.DATA, size: 2, access: 'ro', description: 'X axis, signed, low byte first' },
  { name: 'DATAY', offset: IST8308_REG.DATA + 2, size: 2, access: 'ro', description: 'Y axis, signed, low byte first' },
  { name: 'DATAZ', offset: IST8308_REG.DATA + 4, size: 2, access: 'ro', description: 'Z axis, signed, low byte first' },
  { name: 'ACTR', offset: IST8308_REG.ACTR, size: 1, access: 'rw', reset: [0x00], description: '0x02 suspend mode, 0x00 active' },
  { name: 'CNTL1', offset: IST8308_REG.CNTL1, size: 1, access: 'rw', reset: [0x00], description: 'Noise suppression filter (bits 5-6); not simulated' },
  { name: 'CNTL2', offset: IST8308_REG.CNTL2, size: 1, access: CNTL2_MODE, reset: [0x00], description: 'Mode (bits 0-4): 0 standby, 1 single measurement, continuous 0x02 10 Hz, 0x04 20 Hz, 0x06 50 Hz, 0x08 100 Hz, 0x0A 200 Hz, 0x0B 8 Hz, 0x0C 1 Hz, 0x0D 0.5 Hz, 0x10 self test mode' },
  { name: 'CNTL3', offset: IST8308_REG.CNTL3, size: 1, access: 'rw', reset: [0x00], description: 'SRST (bit 0): soft reset; DRDY pin polarity (bit 2) and enable (bit 3)' },
  { name: 'CNTL4', offset: IST8308_REG.CNTL4, size: 1, access: 'rw', reset: [0x00], description: 'Dynamic range: 0 = ±500 µT at 6.6 LSB/µT, 1 = ±200 µT at 13.2 LSB/µT' },
  { name: 'TCCNTL', offset: IST8308_REG.TCCNTL, size: 1, access: 'rw', reset: [0x00], description: 'Temperature compensation; the datasheet asks for 0x03 during the self test (not simulated)' },
  { name: 'OSRCNTL', offset: IST8308_REG.OSRCNTL, size: 1, access: 'rw', reset: [0x00], description: 'Oversampling: X and Z (bits 0-2), Y (bits 3-5); 0-5 = 1, 2, 4, 8, 16, 32 samples' },
  { name: '(next result)', offset: IST8308_NEXT, size: IST8308_MEM_SIZE - IST8308_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x11-0x16 when a measurement ends' }
]

/** Datasheet 1.8, 3.3: "When any of the measurement data registers or STAT register(0x10) is read, DRDY bit turns to 0". */
export const IST8308_READ_CLEAR: ReadClearRule[] = [{ first: IST8308_REG.STAT, last: IST8308_REG.DATA + 5, target: IST8308_REG.STAT, mask: STAT_DRDY | STAT_DOR }]

/** Soft reset, the part of it that cannot wait for the app: standby (which calls a measurement off) and the status cleared. */
export const IST8308_WRITE_CLEAR: WriteClearRule[] = [IST8308_REG.CNTL2, IST8308_REG.STAT].map((target) => ({ register: IST8308_REG.CNTL3, mask: CNTL3_SRST, target, targetMask: 0xff }))

/** Time one measurement takes for the oversampling in OSRCNTL: what the highest data rate it allows leaves. */
export function ist8308MeasureUs(mem: Uint8Array): number {
  const osr = mem[IST8308_REG.OSRCNTL]
  const samples = Math.max(OSR_SAMPLES[Math.min(5, osr & 7)], OSR_SAMPLES[Math.min(5, (osr >> 3) & 7)])
  return samples >= 32 ? 20_000 : samples >= 16 ? 10_000 : 5_000
}

/**
 * Single measurement mode, the rule the device starts with: after the measurement time the data registers are
 * filled, CNTL2[4:0] is back at 00000 and DRDY is set.
 */
export const IST8308_MEASURE: MeasureRule = {
  trigger: { register: IST8308_REG.CNTL2, mask: CNTL2_MODE, value: MODE_SINGLE },
  delayUs: 5000,
  clear: { register: IST8308_REG.CNTL2, mask: CNTL2_MODE },
  set: { register: IST8308_REG.STAT, mask: STAT_DRDY },
  copy: { to: IST8308_REG.DATA, from: IST8308_NEXT, length: 6 }
}

/**
 * The rule for what the registers say now: none in suspend mode; for a continuous mode a measurement every period
 * of its data rate (or as fast as the oversampling allows), with DRDY set and DOR when the result before was not
 * read; otherwise the single measurement.
 */
export function ist8308MeasureRule(mem: Uint8Array): MeasureRule | null {
  if (mem[IST8308_REG.ACTR] & ACTR_SUSPEND) return null
  const mode = mem[IST8308_REG.CNTL2] & CNTL2_MODE
  const time = ist8308MeasureUs(mem)
  const odr = ODR_HZ[mode]
  if (!odr) return { ...IST8308_MEASURE, delayUs: time }
  return {
    trigger: { register: IST8308_REG.CNTL2, mask: CNTL2_MODE, value: mode },
    delayUs: Math.max(Math.round(1_000_000 / odr), time),
    clear: { register: IST8308_REG.STAT, mask: 0 },
    set: { register: IST8308_REG.STAT, mask: STAT_DRDY },
    copy: { to: IST8308_REG.DATA, from: IST8308_NEXT, length: 6 },
    repeat: true,
    overrunMask: STAT_DOR
  }
}

/** Register value of one axis for a field: limited to the dynamic range, then scaled. */
export function ist8308Raw(microTesla: number, range200: boolean): number {
  const range = range200 ? 200 : 500
  return Math.round(Math.max(-range, Math.min(range, microTesla)) * (range200 ? IST8308_LSB_PER_UT.range200 : IST8308_LSB_PER_UT.range500))
}

export interface Ist8308State {
  x: number
  y: number
  z: number
  mode: number
  /** Measurements per second of the continuous mode in CNTL2; null in the other modes. */
  odrHz: number | null
  range200: boolean
  lsbPerUt: number
  osrXz: number
  osrY: number
  dataReady: boolean
  overrun: boolean
  suspended: boolean
  selfTest: boolean
  softReset: boolean
}

export function decodeIst8308(mem: Uint8Array): Ist8308State {
  const axis = (at: number): number => ((mem[at] | (mem[at + 1] << 8)) << 16) >> 16
  const mode = mem[IST8308_REG.CNTL2] & CNTL2_MODE
  const range200 = (mem[IST8308_REG.CNTL4] & CNTL4_RANGE_200) !== 0
  const osr = mem[IST8308_REG.OSRCNTL]
  return {
    x: axis(IST8308_REG.DATA),
    y: axis(IST8308_REG.DATA + 2),
    z: axis(IST8308_REG.DATA + 4),
    mode,
    odrHz: ODR_HZ[mode] ?? null,
    range200,
    lsbPerUt: range200 ? IST8308_LSB_PER_UT.range200 : IST8308_LSB_PER_UT.range500,
    osrXz: OSR_SAMPLES[Math.min(5, osr & 7)],
    osrY: OSR_SAMPLES[Math.min(5, (osr >> 3) & 7)],
    dataReady: (mem[IST8308_REG.STAT] & STAT_DRDY) !== 0,
    overrun: (mem[IST8308_REG.STAT] & STAT_DOR) !== 0,
    suspended: (mem[IST8308_REG.ACTR] & ACTR_SUSPEND) !== 0,
    selfTest: (mem[IST8308_REG.STR] & STR_SELF_TEST) !== 0,
    softReset: (mem[IST8308_REG.CNTL3] & CNTL3_SRST) !== 0
  }
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - SRST set in CNTL3: the bridge has already taken the sensor to standby; status, data and the other registers go
 *    to their reset values and CNTL3 is cleared, which ends the reset.
 *  - the result of the next measurement follows the field set in the app, in the scale of the dynamic range, with
 *    the polarity inverted while the self test bit is set. The bridge moves it to the data registers when a
 *    measurement ends.
 */
export function ist8308Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[IST8308_REG.CNTL3] & CNTL3_SRST) {
    const zero = [0, 0, 0, 0, 0, 0, 0]
    const writes: I2cMemoryWrite[] = same(mem, IST8308_REG.STAT, zero) ? [] : [{ offset: IST8308_REG.STAT, bytes: zero }]
    for (const offset of WRITABLE) if (mem[offset] !== 0) writes.push({ offset, bytes: [0x00] })
    // Last: clearing SRST is what ends the reset. The DRDY pin settings go back to 0 with it.
    writes.push({ offset: IST8308_REG.CNTL3, bytes: [0x00] })
    return writes
  }
  const sign = mem[IST8308_REG.STR] & STR_SELF_TEST ? -1 : 1
  const range200 = (mem[IST8308_REG.CNTL4] & CNTL4_RANGE_200) !== 0
  const raw = [params.fieldX ?? 0, params.fieldY ?? 0, params.fieldZ ?? 0].map((ut) => ist8308Raw(sign * ut, range200))
  const next = raw.flatMap((v) => [v & 0xff, (v >> 8) & 0xff])
  return same(mem, IST8308_NEXT, next) ? [] : [{ offset: IST8308_NEXT, bytes: next }]
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeIst8308(mem: Uint8Array): [string, string][] {
  const s = decodeIst8308(mem)
  const ut = (raw: number): string => `${raw} = ${(raw / s.lsbPerUt).toFixed(1)} µT`
  const total = Math.hypot(s.x, s.y, s.z) / s.lsbPerUt
  const rule = ist8308MeasureRule(mem)
  const mode = s.softReset
    ? 'soft reset'
    : s.suspended
      ? 'suspend (nothing is measured)'
      : s.odrHz
        ? `continuous, ${s.odrHz} Hz`
        : s.mode === MODE_STANDBY
          ? 'standby'
          : s.mode === MODE_SINGLE
            ? 'single measurement in progress'
            : s.mode === MODE_SELF_TEST
              ? 'self test mode (0x10), not simulated'
              : `0x${s.mode.toString(16).toUpperCase().padStart(2, '0')}, not a mode the drivers know`
  return [
    ['Mode', mode],
    ['Dynamic range', s.range200 ? '±200 µT, 13.2 LSB/µT' : '±500 µT, 6.6 LSB/µT'],
    ['Oversampling X/Z · Y', `${s.osrXz} · ${s.osrY}`],
    ['Measurement time', `${ist8308MeasureUs(mem) / 1000} ms`],
    ['A result every', rule?.repeat ? `${rule.delayUs / 1000} ms${rule.delayUs > 1_000_000 / (s.odrHz ?? 1) ? ' (the oversampling does not allow the data rate)' : ''}` : 'only when a measurement is started'],
    ['Data ready', s.dataReady ? 'yes, not read yet' : 'no'],
    ['Data skipped (DOR)', s.overrun ? 'yes: results were replaced before they were read' : 'no'],
    ['Self test', s.selfTest ? 'on (polarity inverted)' : 'off'],
    ['X', ut(s.x)],
    ['Y', ut(s.y)],
    ['Z', ut(s.z)],
    ['The flight controller reads', `${total.toFixed(1)} µT in total (${(total / 100).toFixed(3)} G)`]
  ]
}
