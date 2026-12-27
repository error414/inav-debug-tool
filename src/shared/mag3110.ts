import type { MeasureRule, ReadClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * Freescale (NXP) MAG3110 3-axis magnetometer, after its datasheet (MAG3110, Rev. 9.2, 02/2013); the open-source
 * driver of ArduPilot (AP_Compass_MAG3110.cpp) was only read to see how a flight controller uses the part: id 0xC4,
 * CTRL_REG1 = 0x01, CTRL_REG2 = 0xA0, then DR_STATUS and the six data bytes when ZYXDR is set. No code of INAV.
 *
 * From the datasheet: address 0x0E (0x0F for the FXMS3110); full scale +-1000 uT at 0.10 uT/LSB, 16-bit two's
 * complement, high byte first, in 0x01-0x06; WHO_AM_I (0x07) = 0xC4; standby after power-on, boot time 1.7 ms.
 * CTRL_REG1 (0x10): AC (bit 0) is active mode with periodic measurements, TM (bit 1) in standby triggers one
 * measurement after which the part is in standby again; DR (bits 5-7) and OS (bits 3-4) give the output rate of
 * table 32, 80 Hz halved by every step of either, and 16, 32, 64 or 128 samples. CTRL_REG2 (0x11): RAW (bit 5) leaves
 * the user offset out, Mag_RST (bit 4) is a reset of the magnetic sensor that returns to 0 when it is done,
 * AUTO_MRST_EN (bit 7) is write only and reads 0. The user offsets (0x09-0x0E, 15 bits, bit 0 of the low bytes always
 * 0) are subtracted from the output without clipping while RAW is 0. SYSMOD (0x08): 0 standby, 1 active with raw
 * data, 2 active with corrected data. DIE_TEMP (0x0F): signed, 1 C/LSB, -40 to 125 C. DR_STATUS (0x00): XDR, YDR, ZDR
 * and ZYXDR (bits 0-3) with every new result, XOW, YOW, ZOW and ZYXOW (bits 4-7) when it replaced one that was not
 * read; reading the high byte of an axis clears the two bits of that axis.
 *
 * Assumed, because the datasheet does not say:
 *  - TM reads 0 again when the triggered measurement is complete (the part "re-enters standby mode");
 *  - a triggered measurement takes the samples at the ADC rate of table 32: 12.5 ms at 80 Hz with 16 samples, twice
 *    that for every step of OS and of DR up to 4;
 *  - a field past the full scale stops at its end; the zero-flux offset of the part (up to +-1000 uT) is 0.
 *
 * The bridge keeps the registers and does what has to happen on time: the measurements of the active mode with the
 * data-ready and overwrite bits, the triggered measurement and its end, the status bits cleared by reads. The app
 * keeps the result of the next measurement ready (the field set by the user minus the user offset), keeps SYSMOD and
 * DIE_TEMP, ends a Mag_RST and tells the bridge which of the two measurements the registers ask for and how long it
 * takes (firmware 0.18: a rule that comes after its trigger value starts the measurement). The rule in place while
 * nothing is asked for is the one of the active mode, so that mode starts with the write of the flight controller;
 * a triggered measurement starts when the app has seen it, about 50 ms later, and a new rate counts from the first
 * measurement after that delay.
 * Simplified: ZYXDR and ZYXOW are cleared by reading OUT_Z_MSB, the last high byte of a burst read, not when all
 * three have been read. Not simulated: fast read (FR: the low bytes are not skipped), TM in active mode (one
 * measurement at the highest rate), the data registers that update only after OUT_X_MSB was read, CTRL_REG1 that can
 * only be changed in standby, the turn-on time of 25 ms, clock stretching (set it in the timing of the device), the
 * INT1 pin and noise. Periods over 10 s (0.08 Hz) are 10 s.
 */

export const MAG3110_WHO_AM_I = 0xc4
/** 256 registers, then what the bridge needs: the result of the next measurement at MAG3110_NEXT. */
export const MAG3110_MEM_SIZE = 512
export const MAG3110_NEXT = 0x100
export const MAG3110_UT_PER_LSB = 0.1
const FULL_SCALE = 10000
const MAX_PERIOD_US = 10_000_000

export const MAG3110_REG = {
  DR_STATUS: 0x00,
  OUT_X_MSB: 0x01,
  WHO_AM_I: 0x07,
  SYSMOD: 0x08,
  OFF_X_MSB: 0x09,
  DIE_TEMP: 0x0f,
  CTRL_REG1: 0x10,
  CTRL_REG2: 0x11
} as const

const STATUS_READY = 0x0f
const STATUS_OVERWRITE = 0xf0
const CTRL1_AC = 0x01
const CTRL1_TM = 0x02
const CTRL1_FR = 0x04
const CTRL2_MAG_RST = 0x10
const CTRL2_RAW = 0x20

export const MAG3110_REGISTERS: I2cRegisterDef[] = [
  { name: 'DR_STATUS', offset: MAG3110_REG.DR_STATUS, size: 1, access: 'ro', description: 'XDR, YDR, ZDR, ZYXDR (bits 0-3): new data; XOW, YOW, ZOW, ZYXOW (bits 4-7): data overwritten before they were read' },
  { name: 'OUT_X', offset: MAG3110_REG.OUT_X_MSB, size: 2, access: 'ro', description: 'X axis, signed, high byte first, 0.1 µT/LSB' },
  { name: 'OUT_Y', offset: MAG3110_REG.OUT_X_MSB + 2, size: 2, access: 'ro', description: 'Y axis, signed, high byte first' },
  { name: 'OUT_Z', offset: MAG3110_REG.OUT_X_MSB + 4, size: 2, access: 'ro', description: 'Z axis, signed, high byte first' },
  { name: 'WHO_AM_I', offset: MAG3110_REG.WHO_AM_I, size: 1, access: 'ro', reset: [MAG3110_WHO_AM_I], description: 'Device id: 0xC4' },
  { name: 'SYSMOD', offset: MAG3110_REG.SYSMOD, size: 1, access: 'ro', description: '0 standby, 1 active with raw data, 2 active with user-corrected data' },
  // User offsets: 15 bits in bits 15-1 of the pair; bit 0 of the low byte is 0 whatever is written.
  ...['X', 'Y', 'Z'].flatMap((axis, i): I2cRegisterDef[] => [
    { name: `OFF_${axis}_MSB`, offset: MAG3110_REG.OFF_X_MSB + 2 * i, size: 1, access: 'rw', reset: [0], description: `User offset ${axis}, bits 14-7; subtracted from the output while RAW is 0` },
    { name: `OFF_${axis}_LSB`, offset: MAG3110_REG.OFF_X_MSB + 2 * i + 1, size: 1, access: 0xfe, reset: [0], description: `User offset ${axis}, bits 6-0 (in bits 7-1)` }
  ]),
  { name: 'DIE_TEMP', offset: MAG3110_REG.DIE_TEMP, size: 1, access: 'ro', description: 'Die temperature, signed, 1 °C/LSB' },
  { name: 'CTRL_REG1', offset: MAG3110_REG.CTRL_REG1, size: 1, access: 'rw', reset: [0x00], description: 'AC (bit 0) active mode, TM (bit 1) triggered measurement, FR (bit 2) fast read, OS (bits 3-4) 16 / 32 / 64 / 128 samples, DR (bits 5-7) data rate' },
  // AUTO_MRST_EN (bit 7) is write only and reads 0; the other bits do not exist.
  { name: 'CTRL_REG2', offset: MAG3110_REG.CTRL_REG2, size: 1, access: CTRL2_RAW | CTRL2_MAG_RST, reset: [0x00], description: 'RAW (bit 5): no user offset; Mag_RST (bit 4): magnetic sensor reset, clears itself; AUTO_MRST_EN (bit 7): write only, reads 0' },
  { name: '(next result)', offset: MAG3110_NEXT, size: MAG3110_MEM_SIZE - MAG3110_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x01-0x06 when a measurement ends' }
]

/**
 * Reading the high byte of an axis clears its data-ready and overwrite bit. The bits for all axes go with the last
 * of the three, OUT_Z_MSB: the bridge cannot wait for all three to have been read.
 */
export const MAG3110_READ_CLEAR: ReadClearRule[] = [
  { first: 0x01, last: 0x01, target: MAG3110_REG.DR_STATUS, mask: 0x11 },
  { first: 0x03, last: 0x03, target: MAG3110_REG.DR_STATUS, mask: 0x22 },
  { first: 0x05, last: 0x05, target: MAG3110_REG.DR_STATUS, mask: 0xcc }
]

/** Output rate of the active mode, table 32: 80 Hz, halved by every step of DR and of OS. */
export function mag3110RateHz(ctrlReg1: number): number {
  return 80 / 2 ** ((ctrlReg1 >> 5) + ((ctrlReg1 >> 3) & 3))
}

/** Time between two results of the active mode. */
export function mag3110PeriodUs(ctrlReg1: number): number {
  return Math.min(MAX_PERIOD_US, Math.round(1_000_000 / mag3110RateHz(ctrlReg1)))
}

/** Time one triggered measurement takes: 16, 32, 64 or 128 samples at the ADC rate, which is 1280 Hz halved by every step of DR down to 80 Hz. */
export function mag3110TriggeredUs(ctrlReg1: number): number {
  return 12_500 * 2 ** (Math.min(4, ctrlReg1 >> 5) + ((ctrlReg1 >> 3) & 3))
}

const RESULT = {
  set: { register: MAG3110_REG.DR_STATUS, mask: STATUS_READY },
  copy: { to: MAG3110_REG.OUT_X_MSB, from: MAG3110_NEXT, length: 6 },
  overrunMask: STATUS_OVERWRITE
}

/** Active mode, the rule the device starts with: a result every period for as long as AC is set. */
export const MAG3110_MEASURE: MeasureRule = {
  trigger: { register: MAG3110_REG.CTRL_REG1, mask: CTRL1_AC, value: CTRL1_AC },
  delayUs: 12_500,
  clear: { register: MAG3110_REG.CTRL_REG1, mask: 0 },
  ...RESULT,
  repeat: true
}

/**
 * The rule for what CTRL_REG1 says now: TM in standby is one measurement, after which TM is 0 again; anything else
 * is the rule of the active mode with the period of DR and OS, also in standby, where it waits for AC.
 */
export function mag3110MeasureRule(mem: Uint8Array): MeasureRule {
  const ctrl = mem[MAG3110_REG.CTRL_REG1]
  if ((ctrl & (CTRL1_AC | CTRL1_TM)) === CTRL1_TM) {
    return {
      trigger: { register: MAG3110_REG.CTRL_REG1, mask: CTRL1_AC | CTRL1_TM, value: CTRL1_TM },
      delayUs: mag3110TriggeredUs(ctrl),
      clear: { register: MAG3110_REG.CTRL_REG1, mask: CTRL1_TM },
      ...RESULT
    }
  }
  return { ...MAG3110_MEASURE, delayUs: mag3110PeriodUs(ctrl) }
}

const int16 = (mem: Uint8Array, at: number): number => ((mem[at + 1] | (mem[at] << 8)) << 16) >> 16

/** User offset of an axis (0 X, 1 Y, 2 Z) in counts: 15 bits, kept in bits 15-1 of its two registers. */
export function mag3110UserOffset(mem: Uint8Array, axis: number): number {
  return int16(mem, MAG3110_REG.OFF_X_MSB + 2 * axis) >> 1
}

/** Output of one axis for a field: limited to the full scale of ±1000 µT, then the user offset is subtracted without clipping. */
export function mag3110Raw(microTesla: number, userOffset = 0): number {
  return Math.max(-FULL_SCALE, Math.min(FULL_SCALE, Math.round(microTesla / MAG3110_UT_PER_LSB))) - userOffset
}

export interface Mag3110State {
  x: number
  y: number
  z: number
  active: boolean
  triggered: boolean
  fastRead: boolean
  rateHz: number
  samples: number
  raw: boolean
  userOffset: [number, number, number]
  dataReady: boolean
  overwritten: boolean
  temperature: number
  sysmod: number
}

export function decodeMag3110(mem: Uint8Array): Mag3110State {
  const ctrl = mem[MAG3110_REG.CTRL_REG1]
  return {
    x: int16(mem, MAG3110_REG.OUT_X_MSB),
    y: int16(mem, MAG3110_REG.OUT_X_MSB + 2),
    z: int16(mem, MAG3110_REG.OUT_X_MSB + 4),
    active: (ctrl & CTRL1_AC) !== 0,
    triggered: (ctrl & (CTRL1_AC | CTRL1_TM)) === CTRL1_TM,
    fastRead: (ctrl & CTRL1_FR) !== 0,
    rateHz: mag3110RateHz(ctrl),
    samples: 16 << ((ctrl >> 3) & 3),
    raw: (mem[MAG3110_REG.CTRL_REG2] & CTRL2_RAW) !== 0,
    userOffset: [mag3110UserOffset(mem, 0), mag3110UserOffset(mem, 1), mag3110UserOffset(mem, 2)],
    dataReady: (mem[MAG3110_REG.DR_STATUS] & 0x08) !== 0,
    overwritten: (mem[MAG3110_REG.DR_STATUS] & 0x80) !== 0,
    temperature: (mem[MAG3110_REG.DIE_TEMP] << 24) >> 24,
    sysmod: mem[MAG3110_REG.SYSMOD]
  }
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - the result of the next measurement follows the field set in the app, minus the user offset while RAW is 0;
 *  - SYSMOD follows AC and RAW, DIE_TEMP the temperature set in the app (-40 to 125 °C);
 *  - Mag_RST is cleared: the reset of the magnetic sensor is over.
 */
export function mag3110Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const writes: I2cMemoryWrite[] = []
  const raw = (mem[MAG3110_REG.CTRL_REG2] & CTRL2_RAW) !== 0
  const next = [params.fieldX ?? 0, params.fieldY ?? 0, params.fieldZ ?? 0].flatMap((ut, axis) => {
    const v = mag3110Raw(ut, raw ? 0 : mag3110UserOffset(mem, axis))
    return [(v >> 8) & 0xff, v & 0xff]
  })
  if (!same(mem, MAG3110_NEXT, next)) writes.push({ offset: MAG3110_NEXT, bytes: next })
  const sysmod = mem[MAG3110_REG.CTRL_REG1] & CTRL1_AC ? (raw ? 1 : 2) : 0
  if (mem[MAG3110_REG.SYSMOD] !== sysmod) writes.push({ offset: MAG3110_REG.SYSMOD, bytes: [sysmod] })
  const temperature = Math.round(Math.max(-40, Math.min(125, params.temperature ?? 25))) & 0xff
  if (mem[MAG3110_REG.DIE_TEMP] !== temperature) writes.push({ offset: MAG3110_REG.DIE_TEMP, bytes: [temperature] })
  if (mem[MAG3110_REG.CTRL_REG2] & CTRL2_MAG_RST) writes.push({ offset: MAG3110_REG.CTRL_REG2, bytes: [mem[MAG3110_REG.CTRL_REG2] & ~CTRL2_MAG_RST & 0xff] })
  return writes
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeMag3110(mem: Uint8Array): [string, string][] {
  const s = decodeMag3110(mem)
  const ctrl = mem[MAG3110_REG.CTRL_REG1]
  const ut = (raw: number): string => `${raw} = ${(raw * MAG3110_UT_PER_LSB).toFixed(1)} µT`
  const total = Math.hypot(s.x, s.y, s.z) * MAG3110_UT_PER_LSB
  const rate = `${Number(s.rateHz.toFixed(2))} Hz`
  return [
    ['Mode', s.active ? `active, ${rate}${mem[MAG3110_REG.CTRL_REG1] & CTRL1_TM ? ' (TM in active mode is not simulated)' : ''}` : s.triggered ? `triggered measurement in progress (${mag3110TriggeredUs(ctrl) / 1000} ms)` : 'standby'],
    ['Samples per result', String(s.samples)],
    ['A result every', s.active ? `${mag3110PeriodUs(ctrl) / 1000} ms` : 'only when a measurement is triggered'],
    ['Output', s.raw ? 'raw (no user offset)' : `user offset subtracted: ${s.userOffset.join(', ')}`],
    ['Fast read', s.fastRead ? 'on (not simulated: the low bytes are not skipped)' : 'off'],
    ['Data ready', s.dataReady ? 'yes, not read yet' : 'no'],
    ['Data overwritten', s.overwritten ? 'yes: results were replaced before they were read' : 'no'],
    ['Die temperature', `${s.temperature} °C`],
    ['X', ut(s.x)],
    ['Y', ut(s.y)],
    ['Z', ut(s.z)],
    ['The flight controller reads', `${total.toFixed(1)} µT in total (${(total / 100).toFixed(3)} G)`]
  ]
}
