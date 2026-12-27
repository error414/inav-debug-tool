import type { MeasureRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * Bosch BMP085 and its successor BMP180, pressure / temperature sensors (datasheets BST-BMP085-DS000 and
 * BST-BMP180-DS000).
 *
 * For the I2C master the two are one part: address 0x77, chip id 0x55, the same eleven calibration words at
 * 0xAA-0xBF, the same commands in ctrl_meas (0xF4), the same result registers 0xF6-0xF8 and the same compensation
 * formulas; INAV drives both with one driver (drivers/barometer/barometer_bmp085.c, `baro_hardware = BMP085`).
 * What the BMP180 has on top is the soft reset register 0xE0. The EOC and XCLR pins of the BMP085 are not on the bus.
 *
 * One measurement gives one value: the master writes a command to ctrl_meas (0x2E temperature, 0x34 + oversampling
 * << 6 pressure), waits for the conversion and reads the result from 0xF6 onwards, whichever of the two it asked
 * for. Which one that is has to be decided at the moment of the write, faster than the app can follow, so the bridge
 * does it with register pages: ctrl_meas is the page register, and with a memory of four pages the page is the
 * command modulo 4. The pressure commands (and 0x00 after power-on) end in 00, the temperature command ends in 10,
 * with the start bit set or cleared: page 0 holds the raw pressure in 0xF6-0xF8, page 2 the raw temperature.
 * Calibration, chip id and reset register are there on both, since they must read the same after any command.
 *
 * The app keeps both raw values at the conditions set by the user, so there is nothing to wait for: a result is
 * there as soon as the command is written. The bridge clears the start bit (sco, bit 5) when the conversion is over.
 */

export const BMP085_CHIP_ID = 0x55
/** ctrl_meas selects the register page, see above. */
export const BMP085_PAGE_REGISTER = 0xf4
/** Four pages of 256 registers; the bridge takes the page modulo this. */
export const BMP085_PAGES = 4
export const BMP085_MEM_SIZE = BMP085_PAGES * 256
/** The pages the commands of the datasheet lead to. */
export const BMP085_PRESSURE_PAGE = 0
export const BMP085_TEMPERATURE_PAGE = 2

/** Memory index of a register on a page. */
const paged = (page: number, register: number): number => page * 256 + register

export const BMP085_REG = {
  CALIB: 0xaa,
  ID: 0xd0,
  VERSION: 0xd1,
  RESET: 0xe0,
  CTRL_MEAS: BMP085_PAGE_REGISTER,
  /** MSB, LSB, XLSB of the result; the raw pressure where it is on page 0 ... */
  OUT: 0xf6,
  /** ... and the raw temperature on page 2. */
  OUT_TEMPERATURE: paged(BMP085_TEMPERATURE_PAGE, 0xf6)
} as const

export const BMP085_CMD_TEMPERATURE = 0x2e
/** Pressure with oversampling 0-3 (1, 2, 4 or 8 samples). */
export const bmp085CmdPressure = (oss: number): number => 0x34 | (oss << 6)

const SCO = 0x20
const RESET_COMMAND = 0xb6
/** Not in the datasheets; drivers read it and do nothing with it. Example value. */
const VERSION = 0x02
/** The raw pressure is kept with the 19 bits of the highest oversampling. */
const FULL_OSS = 3

/** Calibration coefficients of the example in the datasheets (section 3.5 of the BMP180 one). */
export const BMP085_CALIBRATION = { ac1: 408, ac2: -72, ac3: -14383, ac4: 32741, ac5: 32757, ac6: 23153, b1: 6190, b2: 4, mb: -32768, mc: -8711, md: 2868 }

/** The coefficients as stored in registers 0xAA-0xBF: eleven words, MSB first; AC4-AC6 are unsigned. */
export function bmp085CalibrationBytes(): number[] {
  const c = BMP085_CALIBRATION
  return [c.ac1, c.ac2, c.ac3, c.ac4, c.ac5, c.ac6, c.b1, c.b2, c.mb, c.mc, c.md].flatMap((word) => [(word >> 8) & 0xff, word & 0xff])
}

/** Arithmetic shift right that does not stop at 32 bits. */
const shr = (value: number, bits: number): number => Math.floor(value / 2 ** bits)

/** The integer algorithm of the datasheets, as the drivers have it: temperature in 0.1 °C, pressure in Pa. */
function compute(ut: number, up: number, oss: number): { t10: number; pa: number } {
  const c = BMP085_CALIBRATION
  let x1 = shr((ut - c.ac6) * c.ac5, 15)
  let x2 = Math.trunc((c.mc * 2048) / (x1 + c.md))
  const b5 = x1 + x2
  const b6 = b5 - 4000
  x1 = shr(c.b2 * shr(b6 * b6, 12), 11)
  x2 = shr(c.ac2 * b6, 11)
  let x3 = x1 + x2
  const b3 = shr((c.ac1 * 4 + x3) * 2 ** oss + 2, 2)
  x1 = shr(c.ac3 * b6, 13)
  x2 = shr(c.b1 * shr(b6 * b6, 12), 16)
  x3 = shr(x1 + x2 + 2, 2)
  const b4 = shr(c.ac4 * (x3 + 32768), 15)
  const b7 = Math.max(0, up - b3) * (50000 >> oss)
  let p = b7 < 0x80000000 ? Math.trunc((b7 * 2) / b4) : Math.trunc(b7 / b4) * 2
  x1 = shr(p, 8) ** 2
  x1 = shr(x1 * 3038, 16)
  x2 = shr(-7357 * p, 16)
  p += shr(x1 + x2 + 3791, 4)
  return { t10: shr(b5 + 8, 4), pa: p }
}

/**
 * What a driver makes of the raw temperature UT (16 bits) and the raw pressure UP (16 + oss bits) with the
 * calibration above. Returns degrees Celsius (in steps of 0.1) and pascals.
 */
export function bmp085Compensate(ut: number, up: number, oss: number): { temperatureC: number; pressurePa: number } {
  const r = compute(ut, up, oss)
  return { temperatureC: r.t10 / 10, pressurePa: r.pa }
}

/** Below this raw temperature the formula has a pole (X1 + MD = 0); it stands for about -170 °C. */
const UT_MIN = 21000

/** Smallest value in lo..hi for which `tooLow` is false; `tooLow` must turn from true to false once along the range. */
function search(lo: number, hi: number, tooLow: (raw: number) => boolean): number {
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tooLow(mid)) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Raw values that compensate to the given temperature and pressure; UP with 16 + oss bits. */
export function bmp085Raw(temperatureC: number, pressurePa: number, oss = FULL_OSS): { ut: number; up: number } {
  const t10 = Math.round(temperatureC * 10)
  const pa = Math.round(pressurePa)
  const ut = search(UT_MIN, 0xffff, (raw) => compute(raw, 0, oss).t10 < t10)
  const up = search(0, 0xffffff >> (8 - oss), (raw) => compute(ut, raw, oss).pa < pa)
  return { ut, up }
}

/** Time of a conversion by the datasheets (maximum), in microseconds. */
export function bmp085ConversionUs(ctrlMeas: number): number {
  return (ctrlMeas & 0x1f) === (BMP085_CMD_TEMPERATURE & 0x1f) ? 4500 : [4500, 7500, 13500, 25500][ctrlMeas >> 6]
}

/**
 * The start bit of a command: the bridge clears it 4.5 ms later, which is the time of a temperature conversion and
 * of a pressure conversion without oversampling. One rule has one delay, so with oversampling the bit clears earlier
 * than on the real part; the results are there all the time anyway.
 */
export const BMP085_MEASURE: MeasureRule = {
  trigger: { register: BMP085_REG.CTRL_MEAS, mask: SCO, value: SCO },
  delayUs: 4500,
  clear: { register: BMP085_REG.CTRL_MEAS, mask: SCO },
  set: { register: BMP085_REG.CTRL_MEAS, mask: 0x00 }
}

export interface Bmp085State {
  ctrlMeas: number
  /** 'none' after power-on, 'unknown' for anything the datasheets do not list. */
  command: 'none' | 'temperature' | 'pressure' | 'unknown'
  /** Oversampling setting 0-3 of a pressure command. */
  oss: number
  converting: boolean
  /** The register page the next read of 0xF6 comes from. */
  page: number
  ut: number
  /** Raw pressure with 19 bits. */
  up: number
}

export function decodeBmp085(mem: Uint8Array): Bmp085State {
  const ctrlMeas = mem[BMP085_REG.CTRL_MEAS]
  const code = ctrlMeas & 0x1f
  const command = ctrlMeas === 0 ? 'none' : ctrlMeas >> 6 === 0 && code === (BMP085_CMD_TEMPERATURE & 0x1f) ? 'temperature' : code === 0x14 ? 'pressure' : 'unknown'
  const out = BMP085_REG.OUT
  const t = BMP085_REG.OUT_TEMPERATURE
  return {
    ctrlMeas,
    command,
    oss: ctrlMeas >> 6,
    converting: (ctrlMeas & SCO) !== 0,
    page: ctrlMeas % BMP085_PAGES,
    ut: (mem[t] << 8) | mem[t + 1],
    up: ((mem[out] << 16) | (mem[out + 1] << 8) | mem[out + 2]) >> (8 - FULL_OSS)
  }
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - 0xB6 written to the reset register (BMP180; on the BMP085 the master cannot write there): ctrl_meas goes back
 *    to 0x00, which also calls off a conversion.
 *  - the raw temperature (page 2) and the raw pressure (page 0) follow the conditions set in the app. The pressure
 *    is kept with 19 bits, left-aligned in the three bytes as for oversampling 3; a driver that asked for less
 *    oversampling shifts the bits it does not expect away and arrives at the same pressure, one step of its
 *    resolution at most beside it.
 * Each value is written in one piece, so the flight controller never reads a mix of two.
 */
export function bmp085Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  for (const page of [BMP085_PRESSURE_PAGE, BMP085_TEMPERATURE_PAGE]) {
    const reset = paged(page, BMP085_REG.RESET)
    if (mem[reset] !== RESET_COMMAND) continue
    return [
      { offset: BMP085_REG.CTRL_MEAS, bytes: [0x00] },
      { offset: reset, bytes: [0x00] }
    ]
  }
  const raw = bmp085Raw(params.temperatureC ?? 25, (params.pressureHpa ?? 1013.25) * 100)
  const pressure = raw.up << (8 - FULL_OSS)
  const writes: I2cMemoryWrite[] = []
  const temperatureBytes = [raw.ut >> 8, raw.ut & 0xff, 0x00]
  const pressureBytes = [pressure >> 16, (pressure >> 8) & 0xff, pressure & 0xff]
  if (!same(mem, BMP085_REG.OUT_TEMPERATURE, temperatureBytes)) writes.push({ offset: BMP085_REG.OUT_TEMPERATURE, bytes: temperatureBytes })
  if (!same(mem, BMP085_REG.OUT, pressureBytes)) writes.push({ offset: BMP085_REG.OUT, bytes: pressureBytes })
  return writes
}

/**
 * The registers of the part, on the two pages the master can reach. `softReset`: the BMP180 has the reset register,
 * the BMP085 does not.
 */
export function bmp085Registers(softReset: boolean): I2cRegisterDef[] {
  const shared = (page: number): I2cRegisterDef[] => {
    const note = page === 0 ? '' : ` (page ${page}: the same after a temperature command)`
    return [
      { name: 'calib', offset: paged(page, BMP085_REG.CALIB), size: 22, access: 'ro', reset: bmp085CalibrationBytes(), description: `Calibration AC1-AC6, B1, B2, MB, MC, MD, MSB first${note}` },
      { name: 'id', offset: paged(page, BMP085_REG.ID), size: 1, access: 'ro', reset: [BMP085_CHIP_ID], description: `Chip id${note}` },
      { name: 'version', offset: paged(page, BMP085_REG.VERSION), size: 1, access: 'ro', reset: [VERSION], description: `Not in the datasheet; drivers read it (example value)${note}` },
      ...(softReset ? [{ name: 'soft_reset', offset: paged(page, BMP085_REG.RESET), size: 1, access: 'rw' as const, description: `Write 0xB6 for a soft reset; reads 0x00${note}` }] : [])
    ]
  }
  return [
    ...shared(BMP085_PRESSURE_PAGE),
    { name: 'ctrl_meas', offset: BMP085_REG.CTRL_MEAS, size: 1, access: 'rw', description: 'oss (bits 7-6), sco (bit 5, set while converting), command: 0x2E temperature, 0x34 pressure. Selects what 0xF6-0xF8 hold' },
    { name: 'out (pressure)', offset: BMP085_REG.OUT, size: 3, access: 'ro', reset: [0x80, 0x00, 0x00], description: 'MSB, LSB, XLSB after a pressure command: raw pressure UP, 19 bits left-aligned' },
    ...shared(BMP085_TEMPERATURE_PAGE),
    { name: 'out (temperature)', offset: BMP085_REG.OUT_TEMPERATURE, size: 3, access: 'ro', reset: [0x80, 0x00, 0x00], description: 'MSB, LSB, XLSB after a temperature command: raw temperature UT, 16 bits, then 0x00' }
  ]
}

/** What the flight controller has asked for and what it currently reads, in words. */
export function describeBmp085(mem: Uint8Array): [string, string][] {
  const s = decodeBmp085(mem)
  const hex = `0x${s.ctrlMeas.toString(16).toUpperCase().padStart(2, '0')}`
  const command = s.command === 'none' ? 'none yet' : s.command === 'temperature' ? `temperature (${hex})` : s.command === 'pressure' ? `pressure, ${1 << s.oss} sample${s.oss ? 's' : ''} (${hex})` : `unknown (${hex})`
  const value = bmp085Compensate(s.ut, s.up, FULL_OSS)
  return [
    ['Last command', command],
    ['Conversion', s.command === 'none' ? 'none started' : s.converting ? 'running (sco set)' : 'finished'],
    ['Conversion time of the command on the real part', s.command === 'temperature' || s.command === 'pressure' ? `${bmp085ConversionUs(s.ctrlMeas) / 1000} ms` : '-'],
    ['0xF6-0xF8 hold', s.page === BMP085_TEMPERATURE_PAGE ? 'the raw temperature' : s.page === BMP085_PRESSURE_PAGE ? 'the raw pressure' : 'nothing (unknown command)'],
    ['Raw temperature (UT)', `${s.ut}`],
    ['Raw pressure (UP, 19 bits)', `${s.up}`],
    ['The flight controller computes', `${value.temperatureC.toFixed(1)} °C · ${(value.pressurePa / 100).toFixed(2)} hPa`]
  ]
}
