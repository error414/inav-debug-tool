import type { MeasureRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * Bosch BMP280 pressure / temperature sensor (datasheet BST-BMP280-DS001).
 *
 * The bridge keeps the register map and answers the flight controller on its own. It also times the forced
 * measurement (mode 01): after the measurement time the result appears in the data registers and the mode returns
 * to sleep. This file turns the temperature and pressure set in the app into the raw values, keeps the result of
 * the next forced measurement ready for the bridge, and does the rest itself: soft reset, normal mode.
 */

export const BMP280_CHIP_ID = 0x58
/** 256 registers, then what the bridge needs: the result of the next forced measurement at BMP280_NEXT. */
export const BMP280_MEM_SIZE = 512
export const BMP280_NEXT = 0x100

export const BMP280_REG = {
  CALIB: 0x88,
  ID: 0xd0,
  RESET: 0xe0,
  STATUS: 0xf3,
  CTRL_MEAS: 0xf4,
  CONFIG: 0xf5,
  PRESS_MSB: 0xf7,
  TEMP_MSB: 0xfa
} as const

const RESET_COMMAND = 0xb6
/** Output of a channel that was not measured. */
const SKIPPED = 0x80000

/** Trimming values of the example in the datasheet (section 3.12): T1-T3, then P1-P9. */
export const BMP280_CALIBRATION = {
  t: [27504, 26435, -1000],
  p: [36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000]
}

/** The trimming values as stored in registers 0x88-0x9F: little-endian words, T1 and P1 unsigned. */
export function bmp280CalibrationBytes(): number[] {
  const out: number[] = []
  for (const word of [...BMP280_CALIBRATION.t, ...BMP280_CALIBRATION.p]) out.push(word & 0xff, (word >> 8) & 0xff)
  return out
}

/**
 * Compensation formulas of the datasheet (section 3.11.3, floating point version, as used by sensor drivers).
 * Returns degrees Celsius and pascals.
 */
export function bmp280Compensate(adcT: number, adcP: number): { temperatureC: number; pressurePa: number } {
  const [t1, t2, t3] = BMP280_CALIBRATION.t
  const [p1, p2, p3, p4, p5, p6, p7, p8, p9] = BMP280_CALIBRATION.p
  const a = (adcT / 16384 - t1 / 1024) * t2
  const b = (adcT / 131072 - t1 / 8192) ** 2 * t3
  const tFine = a + b
  let v1 = tFine / 2 - 64000
  let v2 = (v1 * v1 * p6) / 32768
  v2 += v1 * p5 * 2
  v2 = v2 / 4 + p4 * 65536
  v1 = ((p3 * v1 * v1) / 524288 + p2 * v1) / 524288
  v1 = (1 + v1 / 32768) * p1
  let p = 1048576 - adcP
  p = ((p - v2 / 4096) * 6250) / v1
  v1 = (p9 * p * p) / 2147483648
  v2 = (p * p8) / 32768
  return { temperatureC: tFine / 5120, pressurePa: p + (v1 + v2 + p7) / 16 }
}

/** Smallest 20-bit value for which `tooLow` is false; `tooLow` must turn from true to false once along the range. */
function search(tooLow: (adc: number) => boolean): number {
  let lo = 0
  let hi = 0xfffff
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tooLow(mid)) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Raw 20-bit ADC values that compensate to the given temperature and pressure. */
export function bmp280Raw(temperatureC: number, pressurePa: number): { adcT: number; adcP: number } {
  const adcT = search((adc) => bmp280Compensate(adc, 0).temperatureC < temperatureC)
  // A higher pressure gives a lower ADC value.
  const adcP = search((adc) => bmp280Compensate(adcT, adc).pressurePa > pressurePa)
  return { adcT, adcP }
}

export interface Bmp280Settings {
  /** 0 sleep, 1 and 2 forced, 3 normal. */
  mode: number
  /** 0 = channel skipped, 1-5 = oversampling x1, x2, x4, x8, x16. */
  osrsT: number
  osrsP: number
  /** IIR filter coefficient setting: 0 off, 1-4 = coefficient 2, 4, 8, 16. */
  filter: number
  /** Standby time setting in normal mode. */
  standby: number
  adcT: number
  adcP: number
}

export function decodeBmp280(mem: Uint8Array): Bmp280Settings {
  const ctrl = mem[BMP280_REG.CTRL_MEAS]
  const config = mem[BMP280_REG.CONFIG]
  const raw = (at: number): number => (mem[at] << 12) | (mem[at + 1] << 4) | (mem[at + 2] >> 4)
  return {
    mode: ctrl & 3,
    osrsT: Math.min(5, ctrl >> 5),
    osrsP: Math.min(5, (ctrl >> 2) & 7),
    filter: Math.min(4, (config >> 2) & 7),
    standby: config >> 5,
    adcP: raw(BMP280_REG.PRESS_MSB),
    adcT: raw(BMP280_REG.TEMP_MSB)
  }
}

const dataBytes = (p: number, t: number): number[] => [p >> 12, (p >> 4) & 0xff, (p << 4) & 0xff, t >> 12, (t >> 4) & 0xff, (t << 4) & 0xff]

/**
 * Data registers for the given conditions and sensor settings: pressure then temperature, 20 bits left-aligned in 3 bytes each.
 * `skip` false: a channel with oversampling 0 is measured at full resolution anyway (see bmp280Behaviour).
 */
function measurement(temperatureC: number, pressurePa: number, s: Bmp280Settings, skip = true): number[] {
  const raw = bmp280Raw(temperatureC, pressurePa)
  // Without the IIR filter the resolution follows the oversampling: 16 bits at x1 up to 20 bits at x16.
  const quantise = (adc: number, osrs: number): number => {
    if (osrs === 0 && skip) return SKIPPED
    const dropped = s.filter > 0 || osrs === 0 ? 0 : 5 - osrs
    return (adc >> dropped) << dropped
  }
  // The pressure cannot be compensated without a temperature, and the sensor does not measure it then either.
  const p = s.osrsT === 0 && skip ? SKIPPED : quantise(raw.adcP, s.osrsP)
  const t = quantise(raw.adcT, s.osrsT)
  return dataBytes(p, t)
}

/** Forced mode 01: the bridge waits for the measurement time, moves the prepared result in and returns to sleep. */
export const BMP280_MEASURE: MeasureRule = {
  trigger: { register: BMP280_REG.CTRL_MEAS, mask: 0x03, value: 0x01 },
  delayUs: 5500,
  clear: { register: BMP280_REG.CTRL_MEAS, mask: 0x03 },
  set: { register: BMP280_REG.STATUS, mask: 0x00 },
  copy: { to: BMP280_REG.PRESS_MSB, from: BMP280_NEXT, length: 6 }
}

const OSRS_TIMES = [0, 1, 2, 4, 8, 16]

/**
 * Typical measurement time for the oversampling in ctrl_meas (datasheet 3.8.1: 5.5 ms at x1 / x1, 37.5 ms at
 * x16 pressure / x2 temperature): 1 ms + 2 ms per temperature sample + 2 ms per pressure sample + 0.5 ms.
 * With nothing configured yet it is the shortest one, so a first measurement is never late.
 */
export function bmp280MeasureUs(mem: Uint8Array): number {
  const s = decodeBmp280(mem)
  const t = OSRS_TIMES[s.osrsT] || 1
  const p = OSRS_TIMES[s.osrsP] || 1
  return 1000 + 2000 * t + 2000 * p + 500
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - 0xB6 written to the reset register: registers go back to their power-on values (sleep mode).
 *  - the result of the next forced measurement (mode 01, finished by the bridge) is kept ready at BMP280_NEXT.
 *    The bridge takes it before the app can look at a ctrl_meas written together with the start, so a channel is
 *    prepared as measured even while its oversampling reads 0; if it really was skipped, its data are set to
 *    0x80000 right after the measurement.
 *  - forced mode 10: one measurement by the app itself, then back to sleep.
 *  - normal mode: the data registers follow the conditions set in the app.
 *  - sleep mode: the data registers keep the last measurement.
 * The six data bytes are always written in one piece, so the flight controller never reads a mix of two measurements.
 */
export function bmp280Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[BMP280_REG.RESET] === RESET_COMMAND) {
    return [
      { offset: BMP280_REG.STATUS, bytes: [0x00, 0x00, 0x00] },
      { offset: BMP280_REG.PRESS_MSB, bytes: [0x80, 0x00, 0x00, 0x80, 0x00, 0x00] },
      { offset: BMP280_REG.RESET, bytes: [0x00] }
    ]
  }
  const s = decodeBmp280(mem)
  const temperatureC = params.temperatureC ?? 25
  const pressurePa = (params.pressureHpa ?? 1013.25) * 100
  const writes: I2cMemoryWrite[] = []
  const next = measurement(temperatureC, pressurePa, s, false)
  if (!same(mem, BMP280_NEXT, next)) writes.push({ offset: BMP280_NEXT, bytes: next })
  if (s.mode === 1) return writes // the bridge is measuring
  if (s.mode === 0) {
    const skipped = dataBytes(s.osrsT === 0 || s.osrsP === 0 ? SKIPPED : s.adcP, s.osrsT === 0 ? SKIPPED : s.adcT)
    if (!same(mem, BMP280_REG.PRESS_MSB, skipped)) writes.push({ offset: BMP280_REG.PRESS_MSB, bytes: skipped })
    return writes
  }
  const data = measurement(temperatureC, pressurePa, s)
  if (!same(mem, BMP280_REG.PRESS_MSB, data)) writes.push({ offset: BMP280_REG.PRESS_MSB, bytes: data })
  if (s.mode !== 3) writes.push({ offset: BMP280_REG.CTRL_MEAS, bytes: [mem[BMP280_REG.CTRL_MEAS] & 0xfc] })
  return writes
}

export const BMP280_REGISTERS: I2cRegisterDef[] = [
  { name: 'calib00-calib23', offset: BMP280_REG.CALIB, size: 24, access: 'ro', reset: bmp280CalibrationBytes(), description: 'Trimming values dig_T1-T3, dig_P1-P9' },
  { name: 'id', offset: BMP280_REG.ID, size: 1, access: 'ro', reset: [BMP280_CHIP_ID], description: 'Chip id' },
  { name: 'reset', offset: BMP280_REG.RESET, size: 1, access: 'rw', description: 'Write 0xB6 for a soft reset; reads 0x00' },
  { name: 'status', offset: BMP280_REG.STATUS, size: 1, access: 'ro', description: 'measuring (bit 3), im_update (bit 0)' },
  { name: 'ctrl_meas', offset: BMP280_REG.CTRL_MEAS, size: 1, access: 'rw', description: 'osrs_t, osrs_p, mode' },
  { name: 'config', offset: BMP280_REG.CONFIG, size: 1, access: 0xfd, description: 't_sb, filter, spi3w_en' },
  { name: 'press', offset: BMP280_REG.PRESS_MSB, size: 3, access: 'ro', reset: [0x80, 0x00, 0x00], description: 'Raw pressure, 20 bits' },
  { name: 'temp', offset: BMP280_REG.TEMP_MSB, size: 3, access: 'ro', reset: [0x80, 0x00, 0x00], description: 'Raw temperature, 20 bits' }
]

const OVERSAMPLING = ['skipped', '×1', '×2', '×4', '×8', '×16']
const MODES = ['sleep', 'forced', 'forced', 'normal']
const FILTERS = ['off', '2', '4', '8', '16']
const STANDBY_MS = ['0.5', '62.5', '125', '250', '500', '1000', '2000', '4000']

/** What the flight controller has configured and what it currently reads, in words. */
export function describeBmp280(mem: Uint8Array): [string, string][] {
  const s = decodeBmp280(mem)
  const measured = s.adcT !== SKIPPED
  const value = measured ? bmp280Compensate(s.adcT, s.adcP === SKIPPED ? 0 : s.adcP) : null
  return [
    ['Mode', MODES[s.mode]],
    ['Temperature oversampling', OVERSAMPLING[s.osrsT]],
    ['Pressure oversampling', OVERSAMPLING[s.osrsP]],
    ['IIR filter', FILTERS[s.filter]],
    ['Standby (normal mode)', `${STANDBY_MS[s.standby]} ms`],
    ['Forced measurement time', `${bmp280MeasureUs(mem) / 1000} ms`],
    ['Raw temperature', s.adcT === SKIPPED ? 'not measured (0x80000)' : `${s.adcT}`],
    ['Raw pressure', s.adcP === SKIPPED ? 'not measured (0x80000)' : `${s.adcP}`],
    ['The flight controller computes', value ? `${value.temperatureC.toFixed(2)} °C${s.adcP === SKIPPED ? '' : ` · ${(value.pressurePa / 100).toFixed(2)} hPa`}` : 'nothing yet']
  ]
}

/** Altitude in the standard atmosphere, the usual barometric formula. */
export const pressureAltitudeM = (pressureHpa: number): number => 44330 * (1 - (pressureHpa / 1013.25) ** 0.1903)
