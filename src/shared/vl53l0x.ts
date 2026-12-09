import type { MeasureRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * STMicroelectronics VL53L0X time-of-flight ranging sensor.
 *
 * Datasheet DS11555 rev 6: address 0x52 on the wire (0x29), up to 400 kHz, 8-bit register index with auto
 * increment, multi-byte values MSB first, boot time 1.2 ms, typical timing budget 33 ms, and the reference
 * registers (0xC0 = 0xEE, 0xC1 = 0xAA, 0xC2 = 0x10, 0x51 = 0x0099, 0x61 = 0x0000). It does not describe any other
 * register: ST only documents its API. The rest of this file therefore follows what drivers do with the part, read
 * from the INAV driver (drivers/rangefinder/rangefinder_vl53l0x.c, a port of the Pololu library, itself derived
 * from ST's API):
 *  - register 0xFF selects a page of 256 registers; the driver uses pages 0, 1, 6 and 7;
 *  - bit 0 of SYSRANGE_START starts a single ranging and reads 0 again as soon as the part has taken the command
 *    (ST's API calls it "wait until start bit has been cleared" and only then waits for the data);
 *  - when the ranging is over the low bits of RESULT_INTERRUPT_STATUS are set and the range is in 0x1E / 0x1F, in millimetres;
 *  - writing 0x01 to SYSTEM_INTERRUPT_CLEAR takes the interrupt status back;
 *  - how long a ranging takes follows from the sequence steps and their timeouts, see vl53l0xBudgetUs.
 * All of that is done by the bridge, on time. The app keeps the result of the next ranging ready (the distance set
 * by the user) and tells the bridge how long a ranging takes.
 *
 * Values no document gives and the drivers only read are examples, marked "example" below: the stop variable, the
 * reference SPAD count and map, the strobe of the info read-out, and the result bytes next to the range.
 * The start bit has to clear at once, not with the result: INAV polls it every 33 ms, a ranging takes a little
 * longer, and after 65 s of uptime its time-out check gives up at the first poll that still finds the bit set
 * (a 16-bit cast of millis() in the driver) and starts over, for ever.
 * Not simulated: continuous ranging (back-to-back, timed), soft reset, a new I2C address written to 0x8A, GPIO1,
 * and reference calibration as something else than a ranging without a meaning.
 */

export const VL53L0X_MODEL_ID = 0xee
/** Register pages 0-7 for the master, then what the bridge needs: the result of the next ranging. */
export const VL53L0X_PAGES = 8
export const VL53L0X_NEXT = VL53L0X_PAGES * 256
export const VL53L0X_RESULT_SIZE = 12
export const VL53L0X_MEM_SIZE = VL53L0X_NEXT + 16
export const VL53L0X_PAGE_REGISTER = 0xff
/** With no target in sight the part is commonly seen to report about this many millimetres (not from the datasheet). */
export const VL53L0X_MAX_RANGE_MM = 8190
/** Datasheet: typical timing budget; used until the registers say something else. */
export const VL53L0X_DEFAULT_BUDGET_US = 33000

/** Memory index of a register on a page. */
const paged = (page: number, register: number): number => page * 256 + register

export const VL53L0X_REG = {
  SYSRANGE_START: 0x00,
  SYSTEM_SEQUENCE_CONFIG: 0x01,
  SYSTEM_INTERRUPT_CONFIG_GPIO: 0x0a,
  SYSTEM_INTERRUPT_CLEAR: 0x0b,
  RESULT_INTERRUPT_STATUS: 0x13,
  RESULT_RANGE_STATUS: 0x14,
  RESULT_RANGE: 0x1e,
  FINAL_RANGE_CONFIG_MIN_COUNT_RATE_RTN_LIMIT: 0x44,
  MSRC_CONFIG_TIMEOUT_MACROP: 0x46,
  PRE_RANGE_CONFIG_VCSEL_PERIOD: 0x50,
  PRE_RANGE_CONFIG_TIMEOUT_MACROP: 0x51,
  MSRC_CONFIG_CONTROL: 0x60,
  PRE_RANGE_CONFIG_SIGMA_THRESH: 0x61,
  FINAL_RANGE_CONFIG_VCSEL_PERIOD: 0x70,
  FINAL_RANGE_CONFIG_TIMEOUT_MACROP: 0x71,
  GPIO_HV_MUX_ACTIVE_HIGH: 0x84,
  VHV_CONFIG_PAD_SCL_SDA_EXTSUP_HV: 0x89,
  I2C_SLAVE_DEVICE_ADDRESS: 0x8a,
  GLOBAL_CONFIG_SPAD_ENABLES_REF: 0xb0,
  GLOBAL_CONFIG_REF_EN_START_SELECT: 0xb6,
  IDENTIFICATION_MODEL_ID: 0xc0,
  IDENTIFICATION_REVISION_ID: 0xc2,
  PAGE_SELECT: VL53L0X_PAGE_REGISTER,
  /** Page 1: read once by the driver and written back before every ranging. */
  STOP_VARIABLE: paged(1, 0x91),
  /** Page 7: the driver writes 0 and waits until it reads something else, then reads the SPAD info. */
  INFO_STROBE: paged(7, 0x83),
  /** Page 7: number of reference SPADs (bits 0-6) and their type (bit 7 = aperture). */
  SPAD_INFO: paged(7, 0x92)
} as const

const START_STOP = 0x01
/** SYSTEM_INTERRUPT_CONFIG_GPIO / RESULT_INTERRUPT_STATUS value "new sample ready" of ST's API. */
const NEW_SAMPLE_READY = 0x04
const INTERRUPT_BITS = 0x07
/** Example: the bit that tells the driver the info it asked for is there. It never reads 0, so nobody has to wait. */
const STROBE_DONE = 0x10
/** Example values, see the top of the file. */
const STOP_VARIABLE = 0x3c
const SPAD_INFO = 0x80 | 5
const SPAD_MAP = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
/**
 * Result bytes next to the range, as ST's API takes them apart: status byte with "range complete" (11) in bits 3-6
 * and the data-ready bit 0, effective SPAD count (8.8 fixed point), signal and ambient rate (9.7 fixed point, MCPS).
 * Example values of a good target; drivers such as INAV's only read the range.
 */
const RANGE_STATUS_VALID = (11 << 3) | 0x01
const SPAD_COUNT = 32 << 8
const SIGNAL_RATE = 2 << 7
const AMBIENT_RATE = 0

/** Sequence steps in SYSTEM_SEQUENCE_CONFIG. */
const STEP_MSRC = 0x04
const STEP_DSS = 0x08
const STEP_TCC = 0x10
const STEP_PRE_RANGE = 0x40
const STEP_FINAL_RANGE = 0x80

export const VL53L0X_REGISTERS: I2cRegisterDef[] = [
  { name: 'SYSRANGE_START', offset: VL53L0X_REG.SYSRANGE_START, size: 1, access: 'rw', description: 'Bit 0 starts a single ranging and reads 0 again at once' },
  { name: 'SYSTEM_SEQUENCE_CONFIG', offset: VL53L0X_REG.SYSTEM_SEQUENCE_CONFIG, size: 1, access: 'rw', description: 'Sequence steps: MSRC (bit 2), DSS (bit 3), TCC (bit 4), pre-range (bit 6), final range (bit 7)' },
  { name: 'SYSTEM_INTERRUPT_CONFIG_GPIO', offset: VL53L0X_REG.SYSTEM_INTERRUPT_CONFIG_GPIO, size: 1, access: 'rw', description: '4 = interrupt on a new sample' },
  { name: 'SYSTEM_INTERRUPT_CLEAR', offset: VL53L0X_REG.SYSTEM_INTERRUPT_CLEAR, size: 1, access: 'rw', description: 'Writing bit 0 clears RESULT_INTERRUPT_STATUS' },
  { name: 'RESULT_INTERRUPT_STATUS', offset: VL53L0X_REG.RESULT_INTERRUPT_STATUS, size: 1, access: 'ro', description: 'Bits 0-2 not 0: a new sample is ready' },
  { name: 'RESULT_RANGE_STATUS', offset: VL53L0X_REG.RESULT_RANGE_STATUS, size: 10, access: 'ro', description: 'Status, then (MSB first) SPAD count at 0x16, signal rate at 0x1A, ambient rate at 0x1C' },
  { name: 'RESULT_RANGE', offset: VL53L0X_REG.RESULT_RANGE, size: 2, access: 'ro', description: 'Range in millimetres, MSB first' },
  { name: 'FINAL_RANGE_MIN_COUNT_RATE_RTN_LIMIT', offset: VL53L0X_REG.FINAL_RANGE_CONFIG_MIN_COUNT_RATE_RTN_LIMIT, size: 2, access: 'rw', description: 'Signal rate limit, MCPS in 9.7 fixed point' },
  { name: 'MSRC_CONFIG_TIMEOUT_MACROP', offset: VL53L0X_REG.MSRC_CONFIG_TIMEOUT_MACROP, size: 1, access: 'rw', description: 'Timeout of MSRC, DSS and TCC in macro periods, minus 1' },
  { name: 'PRE_RANGE_CONFIG_VCSEL_PERIOD', offset: VL53L0X_REG.PRE_RANGE_CONFIG_VCSEL_PERIOD, size: 1, access: 'rw', description: 'Period in PCLK = (value + 1) × 2' },
  { name: 'PRE_RANGE_CONFIG_TIMEOUT_MACROP', offset: VL53L0X_REG.PRE_RANGE_CONFIG_TIMEOUT_MACROP, size: 2, access: 'rw', reset: [0x00, 0x99], description: 'Pre-range timeout: (low byte << high byte) + 1 macro periods. Reference register of the datasheet: 0x0099' },
  { name: 'MSRC_CONFIG_CONTROL', offset: VL53L0X_REG.MSRC_CONFIG_CONTROL, size: 1, access: 'rw', description: 'Limit checks switched off: MSRC (bit 1), pre-range (bit 4)' },
  { name: 'PRE_RANGE_CONFIG_SIGMA_THRESH', offset: VL53L0X_REG.PRE_RANGE_CONFIG_SIGMA_THRESH, size: 2, access: 'rw', reset: [0x00, 0x00], description: 'Reference register of the datasheet: 0x0000' },
  { name: 'FINAL_RANGE_CONFIG_VCSEL_PERIOD', offset: VL53L0X_REG.FINAL_RANGE_CONFIG_VCSEL_PERIOD, size: 1, access: 'rw', description: 'Period in PCLK = (value + 1) × 2' },
  { name: 'FINAL_RANGE_CONFIG_TIMEOUT_MACROP', offset: VL53L0X_REG.FINAL_RANGE_CONFIG_TIMEOUT_MACROP, size: 2, access: 'rw', description: 'Final range timeout (with the pre-range one added): (low byte << high byte) + 1 macro periods' },
  { name: 'GPIO_HV_MUX_ACTIVE_HIGH', offset: VL53L0X_REG.GPIO_HV_MUX_ACTIVE_HIGH, size: 1, access: 'rw', description: 'Interrupt polarity (bit 4)' },
  { name: 'VHV_CONFIG_PAD_SCL_SDA_EXTSUP_HV', offset: VL53L0X_REG.VHV_CONFIG_PAD_SCL_SDA_EXTSUP_HV, size: 1, access: 'rw', description: 'Bit 0: 2.8 V I/O' },
  { name: 'I2C_SLAVE_DEVICE_ADDRESS', offset: VL53L0X_REG.I2C_SLAVE_DEVICE_ADDRESS, size: 1, access: 'rw', reset: [0x29], description: 'A new address written here is not taken over by the simulated part' },
  { name: 'GLOBAL_CONFIG_SPAD_ENABLES_REF', offset: VL53L0X_REG.GLOBAL_CONFIG_SPAD_ENABLES_REF, size: 6, access: 'rw', reset: SPAD_MAP, description: 'Reference SPAD map (example: all good)' },
  { name: 'GLOBAL_CONFIG_REF_EN_START_SELECT', offset: VL53L0X_REG.GLOBAL_CONFIG_REF_EN_START_SELECT, size: 1, access: 'rw' },
  { name: 'IDENTIFICATION_MODEL_ID', offset: VL53L0X_REG.IDENTIFICATION_MODEL_ID, size: 1, access: 'ro', reset: [VL53L0X_MODEL_ID], description: 'Reference register of the datasheet: 0xEE' },
  { name: 'IDENTIFICATION 0xC1', offset: 0xc1, size: 1, access: 'ro', reset: [0xaa], description: 'Reference register of the datasheet: 0xAA' },
  { name: 'IDENTIFICATION_REVISION_ID', offset: VL53L0X_REG.IDENTIFICATION_REVISION_ID, size: 1, access: 'ro', reset: [0x10], description: 'Reference register of the datasheet: 0x10' },
  { name: 'PAGE_SELECT', offset: VL53L0X_REG.PAGE_SELECT, size: 1, access: 'rw', description: 'Register page; the same register on every page' },
  { name: 'STOP_VARIABLE', offset: VL53L0X_REG.STOP_VARIABLE, size: 1, access: 'rw', reset: [STOP_VARIABLE], description: 'Page 1. Read once by the driver, written back before every ranging (example value)' },
  { name: 'INFO_STROBE', offset: VL53L0X_REG.INFO_STROBE, size: 1, access: 0xff & ~STROBE_DONE, reset: [STROBE_DONE], description: 'Page 7. The driver writes 0 and waits for anything else: bit 4 always reads 1 (example)' },
  { name: 'SPAD_INFO', offset: VL53L0X_REG.SPAD_INFO, size: 1, access: 'ro', reset: [SPAD_INFO], description: 'Page 7. Reference SPAD count (bits 0-6), aperture type (bit 7) (example: 5, aperture)' },
  { name: '(next result)', offset: VL53L0X_NEXT, size: VL53L0X_MEM_SIZE - VL53L0X_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x14-0x1F when a ranging ends' }
]

/** A single ranging: the start bit clears at once; after the timing budget the result appears and the interrupt status is set. */
export const VL53L0X_MEASURE: MeasureRule = {
  trigger: { register: VL53L0X_REG.SYSRANGE_START, mask: START_STOP, value: START_STOP },
  delayUs: VL53L0X_DEFAULT_BUDGET_US,
  clear: { register: VL53L0X_REG.SYSRANGE_START, mask: START_STOP },
  set: { register: VL53L0X_REG.RESULT_INTERRUPT_STATUS, mask: NEW_SAMPLE_READY },
  copy: { to: VL53L0X_REG.RESULT_RANGE_STATUS, from: VL53L0X_NEXT, length: VL53L0X_RESULT_SIZE },
  clearAtStart: true
}

/** Writing bit 0 of SYSTEM_INTERRUPT_CLEAR takes the interrupt status back. */
export const VL53L0X_WRITE_CLEAR: WriteClearRule[] = [
  { register: VL53L0X_REG.SYSTEM_INTERRUPT_CLEAR, mask: 0x01, target: VL53L0X_REG.RESULT_INTERRUPT_STATUS, targetMask: INTERRUPT_BITS }
]

const u16 = (mem: Uint8Array, at: number): number => (mem[at] << 8) | mem[at + 1]

/** VCSEL period in PCLK from its register. */
const vcselPeriod = (register: number): number => (register + 1) << 1
/** One macro period in nanoseconds (2304 PLL periods of 1655 ps per PCLK). */
const macroPeriodNs = (pclk: number): number => Math.floor((2304 * pclk * 1655 + 500) / 1000)
const mclksToUs = (mclks: number, pclk: number): number => Math.floor((mclks * macroPeriodNs(pclk) + Math.floor(macroPeriodNs(pclk) / 2)) / 1000)
/** Timeout registers hold (LSByte << MSByte) + 1 macro periods, in 16 bits. */
function decodeTimeout(register: number): number {
  const shift = register >> 8
  return ((shift < 16 ? (register & 0xff) << shift : 0) & 0xffff) + 1
}

export interface Vl53l0xSettings {
  dataReady: boolean
  page: number
  steps: { tcc: boolean; dss: boolean; msrc: boolean; preRange: boolean; finalRange: boolean }
  preRangePclk: number
  finalRangePclk: number
  msrcUs: number
  preRangeUs: number
  finalRangeUs: number
  signalLimitMcps: number
  /** False until the first ranging has ended. */
  measured: boolean
  rangeMm: number
}

export function decodeVl53l0x(mem: Uint8Array): Vl53l0xSettings {
  const sequence = mem[VL53L0X_REG.SYSTEM_SEQUENCE_CONFIG]
  const steps = {
    tcc: (sequence & STEP_TCC) !== 0,
    dss: (sequence & STEP_DSS) !== 0,
    msrc: (sequence & STEP_MSRC) !== 0,
    preRange: (sequence & STEP_PRE_RANGE) !== 0,
    finalRange: (sequence & STEP_FINAL_RANGE) !== 0
  }
  const preRangePclk = vcselPeriod(mem[VL53L0X_REG.PRE_RANGE_CONFIG_VCSEL_PERIOD])
  const finalRangePclk = vcselPeriod(mem[VL53L0X_REG.FINAL_RANGE_CONFIG_VCSEL_PERIOD])
  const preRangeMclks = decodeTimeout(u16(mem, VL53L0X_REG.PRE_RANGE_CONFIG_TIMEOUT_MACROP))
  // The final range register holds the sum of both timeouts while the pre-range step is on.
  const finalRangeMclks = Math.max(0, decodeTimeout(u16(mem, VL53L0X_REG.FINAL_RANGE_CONFIG_TIMEOUT_MACROP)) - (steps.preRange ? preRangeMclks : 0))
  return {
    dataReady: (mem[VL53L0X_REG.RESULT_INTERRUPT_STATUS] & INTERRUPT_BITS) !== 0,
    page: mem[VL53L0X_REG.PAGE_SELECT],
    steps,
    preRangePclk,
    finalRangePclk,
    msrcUs: mclksToUs(mem[VL53L0X_REG.MSRC_CONFIG_TIMEOUT_MACROP] + 1, preRangePclk),
    preRangeUs: mclksToUs(preRangeMclks, preRangePclk),
    finalRangeUs: mclksToUs(finalRangeMclks, finalRangePclk),
    signalLimitMcps: u16(mem, VL53L0X_REG.FINAL_RANGE_CONFIG_MIN_COUNT_RATE_RTN_LIMIT) / 128,
    measured: mem[VL53L0X_REG.RESULT_RANGE_STATUS] !== 0,
    rangeMm: u16(mem, VL53L0X_REG.RESULT_RANGE)
  }
}

/**
 * Timing budget of one ranging for the sequence steps and timeouts in the registers, the way ST's API and the
 * drivers derived from it compute it: fixed overheads plus the timeout of every step that is switched on.
 * This is how long the simulated part takes from the start bit to the result.
 */
export function vl53l0xBudgetUs(mem: Uint8Array): number {
  const s = decodeVl53l0x(mem)
  let us = 1910 + 960
  if (s.steps.tcc) us += s.msrcUs + 590
  if (s.steps.dss) us += 2 * (s.msrcUs + 690)
  else if (s.steps.msrc) us += s.msrcUs + 660
  if (s.steps.preRange) us += s.preRangeUs + 660
  if (s.steps.finalRange) us += s.finalRangeUs + 550
  // Registers full of nonsense must not stop the sensor for minutes.
  return Math.min(us, 1_000_000)
}

/** Range register for a distance: whole millimetres, at most what the part reports with nothing in sight. */
export function vl53l0xRangeRaw(distanceMm: number): number {
  return Math.max(0, Math.min(VL53L0X_MAX_RANGE_MM, Math.round(distanceMm)))
}

/** The twelve result registers 0x14-0x1F for a distance. */
export function vl53l0xResult(distanceMm: number): number[] {
  const range = vl53l0xRangeRaw(distanceMm)
  return [RANGE_STATUS_VALID, 0, SPAD_COUNT >> 8, SPAD_COUNT & 0xff, 0, 0, SIGNAL_RATE >> 8, SIGNAL_RATE & 0xff, AMBIENT_RATE >> 8, AMBIENT_RATE & 0xff, range >> 8, range & 0xff]
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/** The app's part of the sensor: the result of the next ranging follows the distance set in the app. */
export function vl53l0xBehaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const next = vl53l0xResult(params.distanceMm ?? 0)
  return same(mem, VL53L0X_NEXT, next) ? [] : [{ offset: VL53L0X_NEXT, bytes: next }]
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeVl53l0x(mem: Uint8Array): [string, string][] {
  const s = decodeVl53l0x(mem)
  const steps = [s.steps.tcc && 'TCC', s.steps.dss && 'DSS', s.steps.msrc && 'MSRC', s.steps.preRange && 'pre-range', s.steps.finalRange && 'final range'].filter(Boolean)
  return [
    ['New sample', s.dataReady ? 'ready, interrupt not cleared yet' : 'no'],
    ['Sequence steps', steps.length ? steps.join(', ') : 'none'],
    ['Timing budget (time of a ranging)', `${(vl53l0xBudgetUs(mem) / 1000).toFixed(1)} ms`],
    ['VCSEL period pre-range · final range', `${s.preRangePclk} · ${s.finalRangePclk} PCLK`],
    ['Signal rate limit', `${s.signalLimitMcps.toFixed(2)} MCPS`],
    ['Register page', `${s.page}`],
    ['Range register', s.measured ? `${s.rangeMm} mm` : 'nothing measured yet'],
    ['The flight controller reads', s.measured ? `${Math.floor(s.rangeMm / 10)} cm` : 'nothing yet']
  ]
}
