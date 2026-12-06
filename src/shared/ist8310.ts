import type { MeasureRule, ReadClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * iSentek IST8310 3-axis magnetometer.
 *
 * Datasheet V1.8: addresses 0x0C-0x0F, 100 / 400 kHz, 0.3 uT/LSB, range +-1600 uT (X, Y) and +-2500 uT (Z),
 * power-on reset up to 50 ms, standby after reset.
 * Datasheet V1.0, chapter 5.4: the register map and its default values. Two things it leaves open:
 *  - AVGCNTL: the default column says 0, the field description says "average by 4 times (Default)" for both
 *    fields; the description is followed here (0x12).
 *  - CNTL3 (0x0D) and TCCNTL (0x40) are not in the datasheet. Drivers write them, so they are plain read/write bytes.
 *
 * The bridge keeps the register map and does what has to happen on time: a single measurement takes
 * IST8310_MEASURE_US, then the result appears, DRDY is set and the mode returns to stand-by; reading a data
 * register or STAT2 clears DRDY and DOR. The app only keeps the result of the next measurement ready (the field
 * set by the user) and carries out the soft reset.
 */

export const IST8310_CHIP_ID = 0x10
/** 256 registers, then what the bridge needs: the result of the next measurement at IST8310_NEXT. */
export const IST8310_MEM_SIZE = 512
export const IST8310_NEXT = 0x100
/** Datasheet 3.1.2: at least 5 ms between two measurements with the default setup (200 Hz). */
export const IST8310_MEASURE_US = 5000
export const IST8310_UT_PER_LSB = 0.3

export const IST8310_REG = {
  WAI: 0x00,
  STAT1: 0x02,
  DATA: 0x03,
  STAT2: 0x09,
  CNTL1: 0x0a,
  CNTL2: 0x0b,
  STR: 0x0c,
  CNTL3: 0x0d,
  TEMP: 0x1c,
  TCCNTL: 0x40,
  AVGCNTL: 0x41,
  PDCNTL: 0x42
} as const

const STAT1_DRDY = 0x01
const STAT1_DOR = 0x02
const CNTL1_SINGLE = 0x01
const CNTL2_SRST = 0x01
const CNTL2_DREN = 0x08
const STR_SELF_TEST = 0x40
const RANGE_XY_UT = 1600
const RANGE_Z_UT = 2500

/** Power-on values of the registers the master can write. */
const RESET_VALUES: [number, number][] = [
  [IST8310_REG.CNTL1, 0x00],
  [IST8310_REG.CNTL2, 0x0c],
  [IST8310_REG.STR, 0x00],
  [IST8310_REG.CNTL3, 0x00],
  [IST8310_REG.TCCNTL, 0x00],
  [IST8310_REG.AVGCNTL, 0x12],
  [IST8310_REG.PDCNTL, 0x00]
]

export const IST8310_REGISTERS: I2cRegisterDef[] = [
  { name: 'WAI', offset: IST8310_REG.WAI, size: 1, access: 'ro', reset: [IST8310_CHIP_ID], description: 'Who am I' },
  { name: 'STAT1', offset: IST8310_REG.STAT1, size: 1, access: 'ro', description: 'DRDY (bit 0, only with DREN set), DOR (bit 1)' },
  { name: 'DATAX', offset: IST8310_REG.DATA, size: 2, access: 'ro', description: 'X axis, signed, low byte first' },
  { name: 'DATAY', offset: IST8310_REG.DATA + 2, size: 2, access: 'ro', description: 'Y axis, signed, low byte first' },
  { name: 'DATAZ', offset: IST8310_REG.DATA + 4, size: 2, access: 'ro', description: 'Z axis, signed, low byte first' },
  { name: 'STAT2', offset: IST8310_REG.STAT2, size: 1, access: 'ro', description: 'INT (bit 3)' },
  { name: 'CNTL1', offset: IST8310_REG.CNTL1, size: 1, access: 'rw', reset: [0x00], description: 'Mode (bits 0-3): 0 stand-by, 1 single measurement' },
  { name: 'CNTL2', offset: IST8310_REG.CNTL2, size: 1, access: 'rw', reset: [0x0c], description: 'SRST (bit 0), DRP (bit 2, default 1), DREN (bit 3, default 1)' },
  { name: 'STR', offset: IST8310_REG.STR, size: 1, access: 'rw', reset: [0x00], description: 'Self test (bit 6)' },
  { name: 'CNTL3', offset: IST8310_REG.CNTL3, size: 1, access: 'rw', reset: [0x00], description: 'Not in the datasheet; drivers use bits 4-6 for 16-bit output' },
  { name: 'TEMP', offset: IST8310_REG.TEMP, size: 2, access: 'ro', description: 'Temperature, signed, low byte first (not simulated)' },
  { name: 'TCCNTL', offset: IST8310_REG.TCCNTL, size: 1, access: 'rw', reset: [0x00], description: 'Not in the datasheet; drivers use it for temperature compensation' },
  { name: 'AVGCNTL', offset: IST8310_REG.AVGCNTL, size: 1, access: 'rw', reset: [0x12], description: 'Averaging: Y (bits 3-5), X and Z (bits 0-2); 0 none, 1-4 = 2, 4, 8, 16 times' },
  { name: 'PDCNTL', offset: IST8310_REG.PDCNTL, size: 1, access: 'rw', reset: [0x00], description: 'Set / reset pulse duration (bits 6-7); the datasheet asks for 0xC0 = normal' }
]

/** Datasheet 3.1.2: "When any of the measurement data registers or STAT2 register is read, DRDY bit turns to 0". */
export const IST8310_READ_CLEAR: ReadClearRule[] = [{ first: IST8310_REG.DATA, last: IST8310_REG.STAT2, target: IST8310_REG.STAT1, mask: STAT1_DRDY | STAT1_DOR }]

/** Single measurement mode: data registers filled, CNTL1[3:0] back to 0000, DRDY set if DREN allows it. */
export const IST8310_MEASURE: MeasureRule = {
  trigger: { register: IST8310_REG.CNTL1, mask: 0x0f, value: CNTL1_SINGLE },
  delayUs: IST8310_MEASURE_US,
  clear: { register: IST8310_REG.CNTL1, mask: 0x0f },
  set: { register: IST8310_REG.STAT1, mask: STAT1_DRDY },
  setIf: { register: IST8310_REG.CNTL2, mask: CNTL2_DREN },
  copy: { to: IST8310_REG.DATA, from: IST8310_NEXT, length: 6 }
}

/** Register value of one axis: 0.3 uT per LSB, limited to the measuring range. */
export function ist8310Raw(microTesla: number, rangeUt: number): number {
  return Math.round(Math.max(-rangeUt, Math.min(rangeUt, microTesla)) / IST8310_UT_PER_LSB)
}

export function decodeIst8310(mem: Uint8Array): { x: number; y: number; z: number; mode: number; dataReady: boolean; selfTest: boolean } {
  const axis = (at: number): number => ((mem[at] | (mem[at + 1] << 8)) << 16) >> 16
  return {
    x: axis(IST8310_REG.DATA),
    y: axis(IST8310_REG.DATA + 2),
    z: axis(IST8310_REG.DATA + 4),
    mode: mem[IST8310_REG.CNTL1] & 0x0f,
    dataReady: (mem[IST8310_REG.STAT1] & STAT1_DRDY) !== 0,
    selfTest: (mem[IST8310_REG.STR] & STR_SELF_TEST) !== 0
  }
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - SRST set in CNTL2: registers go back to their power-on values, data is cleared.
 *  - the result of the next measurement follows the field set in the app, with the polarity inverted while the
 *    self-test bit is set. The bridge moves it to the data registers when a measurement ends.
 */
export function ist8310Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[IST8310_REG.CNTL2] & CNTL2_SRST) {
    const writes: I2cMemoryWrite[] = [{ offset: IST8310_REG.STAT1, bytes: [0, 0, 0, 0, 0, 0, 0, 0] }]
    // CNTL2 last: clearing SRST is what ends the reset.
    for (const [offset, value] of RESET_VALUES.filter(([o]) => o !== IST8310_REG.CNTL2)) if (mem[offset] !== value) writes.push({ offset, bytes: [value] })
    writes.push({ offset: IST8310_REG.CNTL2, bytes: [0x0c] })
    return writes
  }
  const sign = mem[IST8310_REG.STR] & STR_SELF_TEST ? -1 : 1
  const raw = [ist8310Raw(sign * (params.fieldX ?? 0), RANGE_XY_UT), ist8310Raw(sign * (params.fieldY ?? 0), RANGE_XY_UT), ist8310Raw(sign * (params.fieldZ ?? 0), RANGE_Z_UT)]
  const next = raw.flatMap((v) => [v & 0xff, (v >> 8) & 0xff])
  return same(mem, IST8310_NEXT, next) ? [] : [{ offset: IST8310_NEXT, bytes: next }]
}

const AVERAGING = ['none', '2', '4', '8', '16']

/** What the flight controller has configured and what it currently reads, in words. */
export function describeIst8310(mem: Uint8Array): [string, string][] {
  const s = decodeIst8310(mem)
  const ut = (raw: number): string => `${raw} = ${(raw * IST8310_UT_PER_LSB).toFixed(1)} µT`
  const avg = mem[IST8310_REG.AVGCNTL]
  const total = Math.hypot(s.x, s.y, s.z) * IST8310_UT_PER_LSB
  return [
    ['Mode', s.mode === 0 ? 'stand-by' : s.mode === CNTL1_SINGLE ? 'measuring' : `0x${s.mode.toString(16)}`],
    ['Data ready', s.dataReady ? 'yes, not read yet' : 'no'],
    ['Measurement time', `${IST8310_MEASURE_US / 1000} ms`],
    ['Averaging X/Z · Y', `${AVERAGING[avg & 7] ?? '?'} · ${AVERAGING[(avg >> 3) & 7] ?? '?'}`],
    ['Self test', s.selfTest ? 'on (polarity inverted)' : 'off'],
    ['X', ut(s.x)],
    ['Y', ut(s.y)],
    ['Z', ut(s.z)],
    ['The flight controller reads', `${total.toFixed(1)} µT in total (${(total / 100).toFixed(3)} G)`]
  ]
}
