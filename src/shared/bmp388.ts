import type { MeasureRule, ReadClearRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * Bosch BMP388 pressure / temperature sensor, written from its datasheet (BST-BMP388-DS001-07, revision 1.7) and
 * from nothing else:
 *  - addresses 0x76 / 0x77 by the SDO pin (5.2); a write is a sequence of (register address, value) pairs (5.2.1),
 *    a read auto-increments; first communication 2 ms after power-on (table 2);
 *  - the memory map and the default values (table 24), chip id 0x50;
 *  - PWR_CTRL: press_en, temp_en and the mode - sleep, forced (01 and 10: one measurement, then sleep again) and
 *    normal (3.3). OSR: oversampling x1 to x32, every step one more bit of resolution, from 16 bits (3.4.1, 3.4.2);
 *  - the measurement takes 234 us + press_en x (392 us + samples x 2000 us) + temp_en x (313 us + samples x 2000 us)
 *    (3.9.2; table 22 gives typical times about 0.1 ms shorter);
 *  - the results are 24 bits unsigned, low byte first, pressure in 0x04-0x06 and temperature in 0x07-0x09 (3.10);
 *  - STATUS: drdy_press and drdy_temp, each reset when one of its data registers is read; cmd_rdy (4.3.3);
 *    INT_STATUS: drdy after a measurement while drdy_en is set in INT_CTRL, cleared by reading it (3.7.5.3, 4.3.8);
 *    EVENT: por_detected after power-up and soft reset, cleared by reading it (4.3.7);
 *  - CMD: 0xB6 is a soft reset, "all user configuration settings are overwritten with their default state"; the
 *    register always reads 0x00 (4.3.22);
 *  - the trimming coefficients in 0x31-0x45 (table 23) and the compensation formulas of appendix 9, which the driver
 *    turns the raw values into degrees Celsius and pascals with.
 *
 * The bridge keeps the registers and does what has to happen on time: the forced measurement started with mode 01
 * (after the measurement time the result and its data-ready bits appear in one piece, the mode returns to sleep and
 * the data-ready interrupt status is set if enabled), the flags a read clears, and the part of the soft reset that
 * cannot wait (sleep mode, data-ready flags cleared).
 * The app keeps the result of the next forced measurement ready (the temperature and pressure set by the user as
 * raw values), tells the bridge the measurement time when the oversampling changes, finishes the soft reset, and
 * does forced mode 10 and normal mode itself: there the data registers follow the conditions whenever the app
 * looks, about 20 times a second, not at the output data rate.
 * The app follows the flight controller with a delay of about 50 ms. A forced measurement that enables its channels
 * in the write that starts it is therefore prepared with both channels; a channel that was not enabled is set back
 * to "not measured" right after it. A new oversampling counts from the first measurement after that delay, and CMD
 * reads the command for that long.
 *
 * Examples, not from the datasheet (it gives no numbers): the trimming coefficients. They are of the order the
 * coefficients of real parts have and give raw values in the middle of the 24 bits.
 * Where the datasheet leaves something open or contradicts itself:
 *  - STATUS: the memory map gives a default of 0x00, the description says cmd_rdy = 1 means "ready to accept a new
 *    command"; the description is followed (0x10);
 *  - what the data registers of a channel hold that is not enabled: here the power-on value 0x800000;
 *  - the resolution with the IIR filter on: here all 24 bits (the footnote of table 6 has 24 bits with x32 and a
 *    filter coefficient of 7 and more).
 * Not simulated: the FIFO (its registers are kept, FIFO_LENGTH stays 0), the sensor time, the INT pin, the IIR
 * filter itself (without noise the filtered value is the measured one), ERR_REG (conf_err, cmd_err), the output
 * data rate of normal mode, the shadowing of the data registers during a read (the bridge never changes them inside
 * a transaction), the I2C watchdog and measurement noise.
 */

export const BMP388_CHIP_ID = 0x50
/** 128 registers, then what the bridge needs: the result of the next forced measurement at BMP388_NEXT. */
export const BMP388_MEM_SIZE = 512
export const BMP388_NEXT = 0x100
/** STATUS and the six data registers: 0x03-0x09. */
export const BMP388_NEXT_SIZE = 7

export const BMP388_REG = {
  CHIP_ID: 0x00,
  ERR_REG: 0x02,
  STATUS: 0x03,
  PRESS: 0x04,
  TEMP: 0x07,
  SENSORTIME: 0x0c,
  EVENT: 0x10,
  INT_STATUS: 0x11,
  FIFO_LENGTH: 0x12,
  FIFO_DATA: 0x14,
  FIFO_WTM: 0x15,
  FIFO_CONFIG_1: 0x17,
  FIFO_CONFIG_2: 0x18,
  INT_CTRL: 0x19,
  IF_CONF: 0x1a,
  PWR_CTRL: 0x1b,
  OSR: 0x1c,
  ODR: 0x1d,
  CONFIG: 0x1f,
  CALIB: 0x31,
  CMD: 0x7e
} as const

const STATUS_CMD_RDY = 0x10
const STATUS_DRDY_PRESS = 0x20
const STATUS_DRDY_TEMP = 0x40
const INT_STATUS_DRDY = 0x08
const INT_CTRL_DRDY_EN = 0x40
const PRESS_EN = 0x01
const TEMP_EN = 0x02
const MODE_MASK = 0x30
const MODE_FORCED = 0x10
const CMD_SOFT_RESET = 0xb6
const CMD_FIFO_FLUSH = 0xb0
/** Output of a channel that was not measured: the power-on value of the data registers. */
const SKIPPED = 0x800000

/**
 * Example trimming coefficients, as stored in the NVM (table 23): T1-T3, then P1-P11.
 * T1, T2, P5, P6 are unsigned 16 bit, P1, P2, P9 signed 16 bit, the others signed 8 bit.
 */
export const BMP388_CALIBRATION = {
  t: [27963, 18744, -7],
  p: [-151, -1164, 14, 0, 24842, 30342, -13, -10, 16446, 14, -60]
}

/** Bytes of each coefficient in registers 0x31-0x45, in their order there. */
const CALIBRATION_SIZES = [2, 2, 1, 2, 2, 1, 1, 2, 2, 1, 1, 2, 1, 1]

/** The trimming coefficients as stored in registers 0x31-0x45: low byte first, two's complement. */
export function bmp388CalibrationBytes(): number[] {
  const out: number[] = []
  ;[...BMP388_CALIBRATION.t, ...BMP388_CALIBRATION.p].forEach((value, i) => {
    out.push(value & 0xff)
    if (CALIBRATION_SIZES[i] === 2) out.push((value >> 8) & 0xff)
  })
  return out
}

/**
 * Compensation of appendix 9: the coefficients turned into floating point numbers (9.1), then the temperature
 * (9.2) and the pressure (9.3). Returns degrees Celsius and pascals.
 */
export function bmp388Compensate(adcT: number, adcP: number): { temperatureC: number; pressurePa: number } {
  const [nt1, nt2, nt3] = BMP388_CALIBRATION.t
  const [n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11] = BMP388_CALIBRATION.p
  const t1 = nt1 * 2 ** 8
  const t2 = nt2 / 2 ** 30
  const t3 = nt3 / 2 ** 48
  const p1 = (n1 - 2 ** 14) / 2 ** 20
  const p2 = (n2 - 2 ** 14) / 2 ** 29
  const p3 = n3 / 2 ** 32
  const p4 = n4 / 2 ** 37
  const p5 = n5 * 2 ** 3
  const p6 = n6 / 2 ** 6
  const p7 = n7 / 2 ** 8
  const p8 = n8 / 2 ** 15
  const p9 = n9 / 2 ** 48
  const p10 = n10 / 2 ** 48
  const p11 = n11 / 2 ** 65
  const d = adcT - t1
  const t = d * t2 + d * d * t3
  const out1 = p5 + p6 * t + p7 * t * t + p8 * t * t * t
  const out2 = adcP * (p1 + p2 * t + p3 * t * t + p4 * t * t * t)
  const out3 = adcP * adcP * (p9 + p10 * t) + adcP * adcP * adcP * p11
  return { temperatureC: t, pressurePa: out1 + out2 + out3 }
}

/** Smallest 24-bit value for which `tooLow` is false; `tooLow` must turn from true to false once along the range. */
function search(tooLow: (adc: number) => boolean): number {
  let lo = 0
  let hi = 0xffffff
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tooLow(mid)) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Raw 24-bit values that compensate to the given temperature and pressure. */
export function bmp388Raw(temperatureC: number, pressurePa: number): { adcT: number; adcP: number } {
  const adcT = search((adc) => bmp388Compensate(adc, 0).temperatureC < temperatureC)
  // With these coefficients a higher pressure gives a lower raw value.
  const adcP = search((adc) => bmp388Compensate(adcT, adc).pressurePa > pressurePa)
  return { adcT, adcP }
}

export interface Bmp388Settings {
  /** 0 sleep, 1 and 2 forced, 3 normal. */
  mode: number
  pressEn: boolean
  tempEn: boolean
  /** 0-5 = oversampling x1, x2, x4, x8, x16, x32. */
  osrP: number
  osrT: number
  /** IIR filter setting: 0 off, 1-7 = coefficient 1, 3, 7, 15, 31, 63, 127. */
  filter: number
  /** Output data rate of normal mode: 200 Hz / 2^odrSel. */
  odrSel: number
  drdyPress: boolean
  drdyTemp: boolean
  /** Data-ready interrupt: enabled in INT_CTRL, and its bit in INT_STATUS. */
  drdyEn: boolean
  drdyInt: boolean
  fifo: boolean
  adcP: number
  adcT: number
}

const raw24 = (mem: Uint8Array, at: number): number => mem[at] | (mem[at + 1] << 8) | (mem[at + 2] << 16)

export function decodeBmp388(mem: Uint8Array): Bmp388Settings {
  const pwr = mem[BMP388_REG.PWR_CTRL]
  const osr = mem[BMP388_REG.OSR]
  const status = mem[BMP388_REG.STATUS]
  return {
    mode: (pwr & MODE_MASK) >> 4,
    pressEn: (pwr & PRESS_EN) !== 0,
    tempEn: (pwr & TEMP_EN) !== 0,
    // The codes above x32 are not in the datasheet; they are taken as x32.
    osrP: Math.min(5, osr & 7),
    osrT: Math.min(5, (osr >> 3) & 7),
    filter: (mem[BMP388_REG.CONFIG] >> 1) & 7,
    // 4.3.18: "Allowed values are 0..17. Other values are saturated at 17."
    odrSel: Math.min(17, mem[BMP388_REG.ODR] & 0x1f),
    drdyPress: (status & STATUS_DRDY_PRESS) !== 0,
    drdyTemp: (status & STATUS_DRDY_TEMP) !== 0,
    drdyEn: (mem[BMP388_REG.INT_CTRL] & INT_CTRL_DRDY_EN) !== 0,
    drdyInt: (mem[BMP388_REG.INT_STATUS] & INT_STATUS_DRDY) !== 0,
    fifo: (mem[BMP388_REG.FIFO_CONFIG_1] & 0x01) !== 0,
    adcP: raw24(mem, BMP388_REG.PRESS),
    adcT: raw24(mem, BMP388_REG.TEMP)
  }
}

const le24 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]

/**
 * STATUS and the data registers after a measurement of the given channels: cmd_rdy and the data-ready bit of
 * every channel measured, then pressure and temperature, 24 bits each, low byte first.
 */
function measurement(temperatureC: number, pressurePa: number, s: Bmp388Settings, pressEn: boolean, tempEn: boolean): number[] {
  const raw = bmp388Raw(temperatureC, pressurePa)
  // Without the IIR filter the resolution follows the oversampling: 16 bits at x1 up to 21 bits at x32.
  const quantise = (adc: number, osr: number): number => {
    const dropped = s.filter > 0 ? 0 : 8 - osr
    return (adc >> dropped) << dropped
  }
  const p = pressEn ? quantise(raw.adcP, s.osrP) : SKIPPED
  const t = tempEn ? quantise(raw.adcT, s.osrT) : SKIPPED
  return [STATUS_CMD_RDY | (pressEn ? STATUS_DRDY_PRESS : 0) | (tempEn ? STATUS_DRDY_TEMP : 0), ...le24(p), ...le24(t)]
}

/**
 * Measurement time (3.9.2) for the oversampling in OSR and the channels enabled in PWR_CTRL. With no channel
 * enabled yet it is the time for both: that is what a first forced measurement, which enables them with its start,
 * is going to take.
 */
export function bmp388MeasureUs(mem: Uint8Array): number {
  const s = decodeBmp388(mem)
  const both = !s.pressEn && !s.tempEn
  return 234 + (s.pressEn || both ? 392 + 2000 * 2 ** s.osrP : 0) + (s.tempEn || both ? 313 + 2000 * 2 ** s.osrT : 0)
}

/**
 * Forced mode 01: after the measurement time the prepared STATUS and data go to 0x03-0x09 in one piece, the mode
 * returns to sleep and, while drdy_en is set, the data-ready bit of INT_STATUS is set.
 */
export const BMP388_MEASURE: MeasureRule = {
  trigger: { register: BMP388_REG.PWR_CTRL, mask: MODE_MASK, value: MODE_FORCED },
  // Oversampling after power-on: pressure x4, temperature x1.
  delayUs: 234 + 392 + 2000 * 4 + 313 + 2000,
  clear: { register: BMP388_REG.PWR_CTRL, mask: MODE_MASK },
  set: { register: BMP388_REG.INT_STATUS, mask: INT_STATUS_DRDY },
  setIf: { register: BMP388_REG.INT_CTRL, mask: INT_CTRL_DRDY_EN },
  copy: { to: BMP388_REG.STATUS, from: BMP388_NEXT, length: BMP388_NEXT_SIZE }
}

/** What a read clears: the data-ready bit of a channel with its data registers, por_detected and INT_STATUS with themselves. */
export const BMP388_READ_CLEAR: ReadClearRule[] = [
  { first: BMP388_REG.PRESS, last: BMP388_REG.PRESS + 2, target: BMP388_REG.STATUS, mask: STATUS_DRDY_PRESS },
  { first: BMP388_REG.TEMP, last: BMP388_REG.TEMP + 2, target: BMP388_REG.STATUS, mask: STATUS_DRDY_TEMP },
  { first: BMP388_REG.EVENT, last: BMP388_REG.EVENT, target: BMP388_REG.EVENT, mask: 0x01 },
  { first: BMP388_REG.INT_STATUS, last: BMP388_REG.INT_STATUS, target: BMP388_REG.INT_STATUS, mask: 0xff }
]

/**
 * Soft reset, the part of it that cannot wait for the app: sleep mode with both channels off (which also calls a
 * measurement in progress off), data-ready and interrupt status cleared. Bit 1 tells 0xB6 from fifo_flush (0xB0).
 */
export const BMP388_WRITE_CLEAR: WriteClearRule[] = [
  { register: BMP388_REG.CMD, mask: 0x02, target: BMP388_REG.PWR_CTRL, targetMask: 0xff },
  { register: BMP388_REG.CMD, mask: 0x02, target: BMP388_REG.STATUS, targetMask: STATUS_DRDY_PRESS | STATUS_DRDY_TEMP },
  { register: BMP388_REG.CMD, mask: 0x02, target: BMP388_REG.INT_STATUS, targetMask: 0xff }
]

/** Default values of the registers the master can write (table 24). */
const RESET_VALUES: [number, number][] = [
  [BMP388_REG.FIFO_WTM, 0x01],
  [BMP388_REG.FIFO_WTM + 1, 0x00],
  [BMP388_REG.FIFO_CONFIG_1, 0x02],
  [BMP388_REG.FIFO_CONFIG_2, 0x02],
  [BMP388_REG.INT_CTRL, 0x02],
  [BMP388_REG.IF_CONF, 0x00],
  [BMP388_REG.PWR_CTRL, 0x00],
  [BMP388_REG.OSR, 0x02],
  [BMP388_REG.ODR, 0x00],
  [BMP388_REG.CONFIG, 0x00]
]
const reset = (offset: number): number[] => [RESET_VALUES.find(([o]) => o === offset)![1]]

const POWER_ON_DATA = [STATUS_CMD_RDY, ...le24(SKIPPED), ...le24(SKIPPED)]

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - a command in CMD: for 0xB6 the registers go back to their default values (the bridge has already taken the
 *    sensor to sleep) and por_detected is set; then CMD is cleared, which ends the command. fifo_flush and
 *    commands the datasheet does not list are only cleared.
 *  - the result of the next forced measurement (mode 01, finished by the bridge) is kept ready at BMP388_NEXT, for
 *    the channels that are enabled, or for both while none is.
 *  - sleep mode: the data registers keep the last measurement; a channel that turns out not to be enabled but has
 *    its data-ready bit set was prepared in vain and is set back to "not measured".
 *  - forced mode 10: one measurement by the app itself, then back to sleep.
 *  - normal mode: the data registers follow the conditions set in the app, with the data-ready bits set again
 *    whenever the flight controller has read them.
 * STATUS and the six data bytes are always written in one piece, so the flight controller never reads a mix of two
 * measurements.
 */
export function bmp388Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const command = mem[BMP388_REG.CMD]
  if (command !== 0) {
    const writes: I2cMemoryWrite[] = []
    if (command === CMD_SOFT_RESET) {
      for (const [offset, value] of RESET_VALUES) if (mem[offset] !== value) writes.push({ offset, bytes: [value] })
      if (!same(mem, BMP388_REG.STATUS, POWER_ON_DATA)) writes.push({ offset: BMP388_REG.STATUS, bytes: POWER_ON_DATA })
      if (mem[BMP388_REG.ERR_REG] !== 0) writes.push({ offset: BMP388_REG.ERR_REG, bytes: [0x00] })
      if (!same(mem, BMP388_REG.EVENT, [0x01, 0x00])) writes.push({ offset: BMP388_REG.EVENT, bytes: [0x01, 0x00] })
    }
    // Last: CMD back at 0x00 is what ends the command.
    writes.push({ offset: BMP388_REG.CMD, bytes: [0x00] })
    return writes
  }
  const s = decodeBmp388(mem)
  const temperatureC = params.temperatureC ?? 25
  const pressurePa = (params.pressureHpa ?? 1013.25) * 100
  const writes: I2cMemoryWrite[] = []
  const none = !s.pressEn && !s.tempEn
  const next = measurement(temperatureC, pressurePa, s, s.pressEn || none, s.tempEn || none)
  if (!same(mem, BMP388_NEXT, next)) writes.push({ offset: BMP388_NEXT, bytes: next })
  if (s.mode === 1) return writes // the bridge is measuring
  if (s.mode === 0) {
    if ((s.drdyPress && !s.pressEn) || (s.drdyTemp && !s.tempEn)) {
      const status = mem[BMP388_REG.STATUS] & ~((s.pressEn ? 0 : STATUS_DRDY_PRESS) | (s.tempEn ? 0 : STATUS_DRDY_TEMP))
      writes.push({ offset: BMP388_REG.STATUS, bytes: [status, ...le24(s.pressEn ? s.adcP : SKIPPED), ...le24(s.tempEn ? s.adcT : SKIPPED)] })
    }
    return writes
  }
  const data = measurement(temperatureC, pressurePa, s, s.pressEn, s.tempEn)
  if (!same(mem, BMP388_REG.STATUS, data)) {
    writes.push({ offset: BMP388_REG.STATUS, bytes: data })
    if (s.drdyEn && !s.drdyInt && (s.pressEn || s.tempEn)) writes.push({ offset: BMP388_REG.INT_STATUS, bytes: [mem[BMP388_REG.INT_STATUS] | INT_STATUS_DRDY] })
  }
  if (s.mode !== 3) writes.push({ offset: BMP388_REG.PWR_CTRL, bytes: [mem[BMP388_REG.PWR_CTRL] & ~MODE_MASK] })
  return writes
}

export const BMP388_REGISTERS: I2cRegisterDef[] = [
  { name: 'CHIP_ID', offset: BMP388_REG.CHIP_ID, size: 1, access: 'ro', reset: [BMP388_CHIP_ID], description: 'Chip id: 0x50' },
  { name: 'ERR_REG', offset: BMP388_REG.ERR_REG, size: 1, access: 'ro', description: 'fatal_err (bit 0), cmd_err (bit 1), conf_err (bit 2); not simulated' },
  { name: 'STATUS', offset: BMP388_REG.STATUS, size: 1, access: 'ro', reset: [STATUS_CMD_RDY], description: 'cmd_rdy (bit 4), drdy_press (bit 5), drdy_temp (bit 6)' },
  { name: 'DATA_0-2', offset: BMP388_REG.PRESS, size: 3, access: 'ro', reset: le24(SKIPPED), description: 'Raw pressure, 24 bits, low byte first' },
  { name: 'DATA_3-5', offset: BMP388_REG.TEMP, size: 3, access: 'ro', reset: le24(SKIPPED), description: 'Raw temperature, 24 bits, low byte first' },
  { name: 'SENSORTIME', offset: BMP388_REG.SENSORTIME, size: 3, access: 'ro', description: 'Sensor time, 24 bits (not simulated)' },
  { name: 'EVENT', offset: BMP388_REG.EVENT, size: 1, access: 'ro', reset: [0x01], description: 'por_detected (bit 0): set after power-up and soft reset, cleared by reading' },
  { name: 'INT_STATUS', offset: BMP388_REG.INT_STATUS, size: 1, access: 'ro', description: 'fwm_int (bit 0), ffull_int (bit 1), drdy (bit 3); cleared by reading' },
  { name: 'FIFO_LENGTH', offset: BMP388_REG.FIFO_LENGTH, size: 2, access: 'ro', description: 'Bytes in the FIFO (not simulated: always 0)' },
  { name: 'FIFO_DATA', offset: BMP388_REG.FIFO_DATA, size: 1, access: 'ro', description: 'FIFO read data (not simulated)' },
  { name: 'FIFO_WTM', offset: BMP388_REG.FIFO_WTM, size: 1, access: 'rw', reset: reset(BMP388_REG.FIFO_WTM), description: 'FIFO watermark, bits 7-0' },
  { name: 'FIFO_WTM_1', offset: BMP388_REG.FIFO_WTM + 1, size: 1, access: 0x01, reset: reset(BMP388_REG.FIFO_WTM + 1), description: 'FIFO watermark, bit 8' },
  { name: 'FIFO_CONFIG_1', offset: BMP388_REG.FIFO_CONFIG_1, size: 1, access: 0x1f, reset: reset(BMP388_REG.FIFO_CONFIG_1), description: 'fifo_mode (bit 0), fifo_stop_on_full, fifo_time_en, fifo_press_en, fifo_temp_en (kept, the FIFO is not simulated)' },
  { name: 'FIFO_CONFIG_2', offset: BMP388_REG.FIFO_CONFIG_2, size: 1, access: 0x1f, reset: reset(BMP388_REG.FIFO_CONFIG_2), description: 'fifo_subsampling (bits 0-2), data_select (bits 3-4)' },
  { name: 'INT_CTRL', offset: BMP388_REG.INT_CTRL, size: 1, access: 0x5f, reset: reset(BMP388_REG.INT_CTRL), description: 'int_od (bit 0), int_level, int_latch, fwtm_en, ffull_en (bit 4), drdy_en (bit 6)' },
  { name: 'IF_CONF', offset: BMP388_REG.IF_CONF, size: 1, access: 0x07, reset: reset(BMP388_REG.IF_CONF), description: 'spi3 (bit 0), i2c_wdt_en, i2c_wdt_sel' },
  { name: 'PWR_CTRL', offset: BMP388_REG.PWR_CTRL, size: 1, access: PRESS_EN | TEMP_EN | MODE_MASK, reset: reset(BMP388_REG.PWR_CTRL), description: 'press_en (bit 0), temp_en (bit 1), mode (bits 4-5): 0 sleep, 1 and 2 forced, 3 normal' },
  { name: 'OSR', offset: BMP388_REG.OSR, size: 1, access: 0x3f, reset: reset(BMP388_REG.OSR), description: 'osr_p (bits 0-2), osr_t (bits 3-5): 0-5 = ×1, ×2, ×4, ×8, ×16, ×32' },
  { name: 'ODR', offset: BMP388_REG.ODR, size: 1, access: 0x1f, reset: reset(BMP388_REG.ODR), description: 'odr_sel: 200 Hz / 2^value in normal mode, 0-17' },
  { name: 'CONFIG', offset: BMP388_REG.CONFIG, size: 1, access: 0x0e, reset: reset(BMP388_REG.CONFIG), description: 'iir_filter (bits 1-3): coefficient 0 (off), 1, 3, 7, 15, 31, 63, 127' },
  { name: 'calibration data', offset: BMP388_REG.CALIB, size: 21, access: 'ro', reset: bmp388CalibrationBytes(), description: 'Trimming coefficients NVM_PAR_T1-T3, NVM_PAR_P1-P11 (example values)' },
  { name: 'CMD', offset: BMP388_REG.CMD, size: 1, access: 'rw', description: '0xB6 soft reset, 0xB0 fifo_flush; reads 0x00' },
  { name: '(next result)', offset: BMP388_NEXT, size: BMP388_MEM_SIZE - BMP388_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x03-0x09 when a forced measurement ends' }
]

const OVERSAMPLING = ['×1', '×2', '×4', '×8', '×16', '×32']
const MODES = ['sleep', 'forced', 'forced', 'normal']
const FILTERS = ['off', '1', '3', '7', '15', '31', '63', '127']

/** What the flight controller has configured and what it currently reads, in words. */
export function describeBmp388(mem: Uint8Array): [string, string][] {
  const s = decodeBmp388(mem)
  const command = mem[BMP388_REG.CMD]
  const value = s.adcT === SKIPPED ? null : bmp388Compensate(s.adcT, s.adcP === SKIPPED ? 0 : s.adcP)
  const periodMs = 5 * 2 ** s.odrSel
  return [
    ['Mode', command === CMD_SOFT_RESET ? 'soft reset' : command === CMD_FIFO_FLUSH ? 'fifo_flush' : s.mode === 3 ? 'normal (new data whenever the app looks, not at the output data rate)' : MODES[s.mode]],
    ['Pressure', s.pressEn ? `on, oversampling ${OVERSAMPLING[s.osrP]}` : `off (oversampling ${OVERSAMPLING[s.osrP]})`],
    ['Temperature', s.tempEn ? `on, oversampling ${OVERSAMPLING[s.osrT]}` : `off (oversampling ${OVERSAMPLING[s.osrT]})`],
    ['IIR filter coefficient', s.filter ? `${FILTERS[s.filter]} (not simulated)` : 'off'],
    ['Output data rate (normal mode)', `${200 / 2 ** s.odrSel} Hz, every ${periodMs >= 1000 ? `${periodMs / 1000} s` : `${periodMs} ms`} (not simulated)`],
    ['Measurement time', `${(bmp388MeasureUs(mem) / 1000).toFixed(2)} ms`],
    ['Data ready pressure · temperature', `${s.drdyPress ? 'yes' : 'no'} · ${s.drdyTemp ? 'yes' : 'no'}`],
    ['Data-ready interrupt', s.drdyEn ? (s.drdyInt ? 'enabled, status set' : 'enabled') : 'not enabled'],
    ['FIFO', s.fifo ? 'enabled: not simulated' : 'off'],
    ['Raw temperature', s.adcT === SKIPPED ? 'not measured (0x800000)' : `${s.adcT}`],
    ['Raw pressure', s.adcP === SKIPPED ? 'not measured (0x800000)' : `${s.adcP}`],
    ['The flight controller computes', value ? `${value.temperatureC.toFixed(2)} °C${s.adcP === SKIPPED ? '' : ` · ${(value.pressurePa / 100).toFixed(2)} hPa`}` : 'nothing yet']
  ]
}
