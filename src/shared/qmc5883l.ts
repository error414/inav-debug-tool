import type { MeasureRule, ReadClearRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * QST QMC5883L 3-axis magnetometer.
 *
 * Datasheet 1.0 (February 2016):
 *  - address 0x0D, no other without asking the factory; 100 / 400 kHz; ready for I2C 350 us after power-on;
 *  - stand-by after power-on and after a soft reset. In continuous mode (MODE = 01 in control register 1) it
 *    measures on its own, 10 / 50 / 100 / 200 times a second (ODR), and puts every result into the data registers;
 *  - 12000 LSB/G in the +-2 G range, 3000 LSB/G in the +-8 G range (RNG), 16 bits two's complement, low byte first;
 *    the output saturates at -32768 and 32767 and the overflow flag (OVL) says so until a measurement fits again;
 *  - status (0x06): DRDY is set with every new result, DOR when the result before was never read; reading any of
 *    the six data registers clears both. (Chapter 6.2.1.3 says DOR goes away when 0x06 is read; chapters 6.2.1.1
 *    and 9.2.2 say reading a data register does it, which is followed here.)
 *  - temperature (0x07 / 0x08): about 100 LSB per degC, the offset is not calibrated;
 *  - control register 2 (0x0A): soft reset (bit 7) restores the default value of all registers; pointer roll-over
 *    (bit 6); interrupt pin off (bit 0);
 *  - 0x0B, the set / reset period: "recommended" to be written with 0x01; chip id (0x0D) 0xFF.
 * Not in the datasheet, assumed here: the default of 0x0B (0x00), what 0x0C holds (0x00), the reserved range codes
 * (taken as 2 G and 8 G by the lower bit), and the offset of the temperature output (0 LSB at 0 degC).
 *
 * The bridge keeps the registers and does what has to happen on time (firmware 0.13): while the mode is continuous
 * a measurement ends every 1 / ODR, the result appears in one piece with DRDY set, and DOR when the one before was
 * not read; reading a data register clears both; a soft reset takes the sensor to stand-by with the write itself.
 * The app keeps the result of the next measurement ready (the field and temperature set by the user, scaled for the
 * range in the register), tells the bridge the period when ODR changes, and finishes the soft reset: data registers
 * to 0, the reset bit back to 0.
 * The app follows the flight controller with a delay of about 50 ms. That shows in two places: a new range or ODR
 * counts from the first measurement after that delay (so the first result after leaving stand-by comes after the
 * period that was set before, 100 ms after a reset), and the reset bit reads 1 for that long.
 * Not simulated: pointer roll-over (the pointer simply runs on), the DRDY pin, the data lock while the data
 * registers are being read (the bridge never changes them inside a transaction, which is the same for a read of
 * all six in one go), the over-sampling ratio and noise.
 */

/** 256 registers, then what the bridge needs: the result of the next measurement at QMC5883L_NEXT. */
export const QMC5883L_MEM_SIZE = 512
export const QMC5883L_NEXT = 0x100
/** Data (6 bytes), the status that comes with them (overflow), temperature (2 bytes): registers 0x00-0x08. */
export const QMC5883L_NEXT_SIZE = 9
export const QMC5883L_CHIP_ID = 0xff
/** 1 G = 100 uT. */
export const QMC5883L_LSB_PER_UT = { range2G: 120, range8G: 30 } as const
export const QMC5883L_LSB_PER_DEGC = 100

export const QMC5883L_REG = {
  DATA: 0x00,
  STATUS: 0x06,
  TEMP: 0x07,
  CONTROL1: 0x09,
  CONTROL2: 0x0a,
  PERIOD: 0x0b,
  RESERVED: 0x0c,
  CHIP_ID: 0x0d
} as const

const STATUS_DRDY = 0x01
const STATUS_OVL = 0x02
const STATUS_DOR = 0x04
const MODE_MASK = 0x03
const MODE_CONTINUOUS = 0x01
const RANGE_8G = 0x10
const CONTROL2_SOFT_RST = 0x80
const CONTROL2_ROL_PNT = 0x40
const CONTROL2_INT_ENB = 0x01
const ODR_HZ = [10, 50, 100, 200]
const OVER_SAMPLING = [512, 256, 128, 64]

export const QMC5883L_REGISTERS: I2cRegisterDef[] = [
  { name: 'XOUT', offset: QMC5883L_REG.DATA, size: 2, access: 'ro', description: 'X axis, signed, low byte first' },
  { name: 'YOUT', offset: QMC5883L_REG.DATA + 2, size: 2, access: 'ro', description: 'Y axis, signed, low byte first' },
  { name: 'ZOUT', offset: QMC5883L_REG.DATA + 4, size: 2, access: 'ro', description: 'Z axis, signed, low byte first' },
  { name: 'Status', offset: QMC5883L_REG.STATUS, size: 1, access: 'ro', description: 'DRDY (bit 0), OVL (bit 1), DOR (bit 2)' },
  { name: 'TOUT', offset: QMC5883L_REG.TEMP, size: 2, access: 'ro', description: 'Temperature, signed, low byte first, 100 LSB/°C, offset not calibrated' },
  { name: 'Control 1', offset: QMC5883L_REG.CONTROL1, size: 1, access: 'rw', reset: [0x00], description: 'MODE (bits 0-1): 0 stand-by, 1 continuous; ODR (bits 2-3): 10, 50, 100, 200 Hz; RNG (bits 4-5): 0 = 2 G, 1 = 8 G; OSR (bits 6-7): 512, 256, 128, 64' },
  { name: 'Control 2', offset: QMC5883L_REG.CONTROL2, size: 1, access: CONTROL2_SOFT_RST | CONTROL2_ROL_PNT | CONTROL2_INT_ENB, reset: [0x00], description: 'SOFT_RST (bit 7), ROL_PNT (bit 6), INT_ENB (bit 0: interrupt pin off)' },
  { name: 'SET/RESET period', offset: QMC5883L_REG.PERIOD, size: 1, access: 'rw', reset: [0x00], description: 'FBR; the datasheet recommends 0x01 and gives no default' },
  { name: 'Reserved', offset: QMC5883L_REG.RESERVED, size: 1, access: 'ro', description: 'Not described in the datasheet' },
  { name: 'Chip ID', offset: QMC5883L_REG.CHIP_ID, size: 1, access: 'ro', reset: [QMC5883L_CHIP_ID], description: 'Always 0xFF' }
]

/** Datasheet 9.2.2: DRDY and DOR are "reset to 0 by reading any data register (00H~05H)". */
export const QMC5883L_READ_CLEAR: ReadClearRule[] = [{ first: QMC5883L_REG.DATA, last: QMC5883L_REG.DATA + 5, target: QMC5883L_REG.STATUS, mask: STATUS_DRDY | STATUS_DOR }]

/**
 * Soft reset, the part of it that cannot wait for the app: mode, ODR, range and OSR back to 0 (stand-by, which
 * also stops the measurements), the status flags and the set / reset period cleared.
 */
export const QMC5883L_WRITE_CLEAR: WriteClearRule[] = [QMC5883L_REG.CONTROL1, QMC5883L_REG.STATUS, QMC5883L_REG.PERIOD].map((target) => ({
  register: QMC5883L_REG.CONTROL2,
  mask: CONTROL2_SOFT_RST,
  target,
  targetMask: 0xff
}))

/** Time between two measurements for the ODR in control register 1. */
export function qmc5883lPeriodUs(mem: Uint8Array): number {
  return 1_000_000 / ODR_HZ[(mem[QMC5883L_REG.CONTROL1] >> 2) & 3]
}

/**
 * Continuous mode: every period the next result goes to registers 0x00-0x08 in one piece. The copy runs over the
 * status register and brings the overflow flag of that result; DRDY and DOR are set after it.
 */
export const QMC5883L_MEASURE: MeasureRule = {
  trigger: { register: QMC5883L_REG.CONTROL1, mask: MODE_MASK, value: MODE_CONTINUOUS },
  // ODR after power-on is 10 Hz.
  delayUs: 100_000,
  clear: { register: QMC5883L_REG.STATUS, mask: 0 },
  set: { register: QMC5883L_REG.STATUS, mask: STATUS_DRDY },
  copy: { to: QMC5883L_REG.DATA, from: QMC5883L_NEXT, length: QMC5883L_NEXT_SIZE },
  repeat: true,
  overrunMask: STATUS_DOR
}

/** Register value of one axis for a field, and whether it did not fit into 16 bits. */
export function qmc5883lRaw(microTesla: number, lsbPerUt: number): { value: number; overflow: boolean } {
  const value = Math.round(microTesla * lsbPerUt)
  return { value: Math.max(-32768, Math.min(32767, value)), overflow: value > 32767 || value < -32768 }
}

const int16 = (mem: Uint8Array, at: number): number => ((mem[at] | (mem[at + 1] << 8)) << 16) >> 16
const le16 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff]

export function decodeQmc5883l(mem: Uint8Array): {
  x: number
  y: number
  z: number
  continuous: boolean
  mode: number
  odrHz: number
  rangeGauss: 2 | 8
  lsbPerUt: number
  overSampling: number
  dataReady: boolean
  overflow: boolean
  overrun: boolean
  temperatureRaw: number
  softReset: boolean
  rollOver: boolean
  interruptOff: boolean
} {
  const c1 = mem[QMC5883L_REG.CONTROL1]
  const c2 = mem[QMC5883L_REG.CONTROL2]
  const status = mem[QMC5883L_REG.STATUS]
  const wide = (c1 & RANGE_8G) !== 0
  return {
    x: int16(mem, QMC5883L_REG.DATA),
    y: int16(mem, QMC5883L_REG.DATA + 2),
    z: int16(mem, QMC5883L_REG.DATA + 4),
    continuous: (c1 & MODE_MASK) === MODE_CONTINUOUS,
    mode: c1 & MODE_MASK,
    odrHz: ODR_HZ[(c1 >> 2) & 3],
    rangeGauss: wide ? 8 : 2,
    lsbPerUt: wide ? QMC5883L_LSB_PER_UT.range8G : QMC5883L_LSB_PER_UT.range2G,
    overSampling: OVER_SAMPLING[(c1 >> 6) & 3],
    dataReady: (status & STATUS_DRDY) !== 0,
    overflow: (status & STATUS_OVL) !== 0,
    overrun: (status & STATUS_DOR) !== 0,
    temperatureRaw: int16(mem, QMC5883L_REG.TEMP),
    softReset: (c2 & CONTROL2_SOFT_RST) !== 0,
    rollOver: (c2 & CONTROL2_ROL_PNT) !== 0,
    interruptOff: (c2 & CONTROL2_INT_ENB) !== 0
  }
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - SOFT_RST set: the bridge has already taken the sensor to stand-by; the data registers go to 0 and the bit
 *    is cleared, which ends the reset.
 *  - the result of the next measurement follows the field and temperature set in the app, in the scale of the
 *    range the flight controller has chosen. The bridge moves it to the registers when a measurement ends.
 */
export function qmc5883lBehaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[QMC5883L_REG.CONTROL2] & CONTROL2_SOFT_RST) {
    const zero = [0, 0, 0, 0, 0, 0]
    const writes: I2cMemoryWrite[] = same(mem, QMC5883L_REG.DATA, zero) ? [] : [{ offset: QMC5883L_REG.DATA, bytes: zero }]
    // Last: clearing SOFT_RST is what ends the reset. ROL_PNT and INT_ENB go back to 0 with it.
    writes.push({ offset: QMC5883L_REG.CONTROL2, bytes: [0x00] })
    return writes
  }
  const lsbPerUt = mem[QMC5883L_REG.CONTROL1] & RANGE_8G ? QMC5883L_LSB_PER_UT.range8G : QMC5883L_LSB_PER_UT.range2G
  const axes = [params.fieldX ?? 0, params.fieldY ?? 0, params.fieldZ ?? 0].map((ut) => qmc5883lRaw(ut, lsbPerUt))
  const temperature = Math.max(-32768, Math.min(32767, Math.round((params.temperatureC ?? 25) * QMC5883L_LSB_PER_DEGC)))
  const next = [...axes.flatMap((a) => le16(a.value)), axes.some((a) => a.overflow) ? STATUS_OVL : 0, ...le16(temperature)]
  return same(mem, QMC5883L_NEXT, next) ? [] : [{ offset: QMC5883L_NEXT, bytes: next }]
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeQmc5883l(mem: Uint8Array): [string, string][] {
  const s = decodeQmc5883l(mem)
  const ut = (raw: number): string => `${raw} = ${(raw / s.lsbPerUt).toFixed(1)} µT`
  const total = Math.hypot(s.x, s.y, s.z) / s.lsbPerUt
  return [
    ['Mode', s.softReset ? 'soft reset' : s.continuous ? 'continuous' : s.mode === 0 ? 'stand-by' : `reserved (${s.mode})`],
    ['Output data rate', `${s.odrHz} Hz, a result every ${1000 / s.odrHz} ms`],
    ['Range', `±${s.rangeGauss} G, ${s.lsbPerUt * 100} LSB/G`],
    ['Over-sampling', `${s.overSampling} (no effect here)`],
    ['Data ready', s.dataReady ? 'yes, not read yet' : 'no'],
    ['Data skipped (DOR)', s.overrun ? 'yes: results were replaced before they were read' : 'no'],
    ['Overflow (OVL)', s.overflow ? 'yes: an axis is at the end of the range' : 'no'],
    ['Pointer roll-over · interrupt pin', `${s.rollOver ? 'on' : 'off'} · ${s.interruptOff ? 'off' : 'on'} (neither is simulated)`],
    ['X', ut(s.x)],
    ['Y', ut(s.y)],
    ['Z', ut(s.z)],
    ['Temperature output', `${s.temperatureRaw} = ${(s.temperatureRaw / QMC5883L_LSB_PER_DEGC).toFixed(1)} °C`],
    ['The flight controller reads', `${total.toFixed(1)} µT in total (${(total / 100).toFixed(3)} G)`]
  ]
}
