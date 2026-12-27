import type { MeasureRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * STMicroelectronics VL53L1X time-of-flight ranging sensor.
 *
 * Datasheet DS12385: address 0x52 on the wire (0x29), up to 400 kHz, 16-bit register index (MSB first) with auto
 * increment, multi-byte values MSB first, boot time 1.2 ms, ranges up to 4 m, and the reference registers
 * 0x010F = 0xEA (model id), 0x0110 = 0xCC (module type), 0x0111 = 0x10 (mask revision). As with the VL53L0X, ST
 * documents its driver and not the registers. The rest of this file follows ST's Ultra Lite Driver (ULD) as INAV
 * has it (drivers/rangefinder/rangefinder_vl53l1x.c):
 *  - the driver writes its default configuration to 0x2D-0x87 and whatever else it likes; everything is kept and
 *    read back, which is what it needs to find the distance mode (0x4B) and the timing budget (0x5E) again;
 *  - 0x40 in SYSTEM__MODE_START (0x87) starts ranging on a timer, 0x00 stops it. A ranging is due every
 *    inter-measurement period: the 32-bit value at 0x6C, which the driver computes as milliseconds x 1.075 x the
 *    low ten bits of RESULT__OSC_CALIBRATE_VAL (0xDE). A period shorter than the timing budget cannot be kept, so
 *    the budget counts then;
 *  - when a ranging is over, bit 0 of GPIO__TIO_HV_STATUS (0x31) is set and the results are in 0x89-0x97, the
 *    distance in millimetres at 0x96 / 0x97;
 *  - writing 0x01 to SYSTEM__INTERRUPT_CLEAR (0x86) takes bit 0 of 0x31 back.
 * All of that is done by the bridge, on time (firmware 0.13 for the ranging that repeats). The app keeps the result
 * of the next ranging ready (the distance set by the user) and tells the bridge the period.
 * A sensor taken offline in the app is unplugged, not switched off: it goes on ranging, and when it is back the
 * driver, which does not write 0x87 again, finds the ready bit as before (firmware 0.17; up to 0.16 the ranging
 * stopped for good, with 0x40 still in 0x87).
 *
 * Values no document gives and the drivers only read are examples, marked "example" below: the oscillator
 * calibration value, the firmware status and the result bytes next to the distance.
 * The app follows the flight controller with a delay of about 50 ms: a new period counts from the first ranging
 * after that delay.
 * Not simulated: the interrupt polarity (bit 4 of 0x30 set makes the driver take bit 0 of 0x31 the other way round;
 * the default configuration leaves it 0), the power-on values of the configuration registers (they read 0x00 until
 * the driver has written them), single and back-to-back ranging (other values of 0x87), the stream count, distance
 * thresholds, the region of interest, calibration, soft reset, a new I2C address written to 0x01, GPIO1.
 */

export const VL53L1X_MODEL_ID = 0xea
/** Registers 0x0000-0x017F for the master, then what the bridge needs: the result of the next ranging. */
export const VL53L1X_NEXT = 0x180
/** RESULT__RANGE_STATUS (0x89) to the distance (0x96 / 0x97). */
export const VL53L1X_RESULT_SIZE = 15
export const VL53L1X_MEM_SIZE = 0x200
/** Datasheet: the longest distance the part measures. */
export const VL53L1X_MAX_RANGE_MM = 4000
/** A ranging every 100 ms until the registers say something else: the period of ST's default configuration. */
export const VL53L1X_DEFAULT_PERIOD_US = 100_000

export const VL53L1X_REG = {
  GPIO_HV_MUX_CTRL: 0x30,
  GPIO_TIO_HV_STATUS: 0x31,
  PHASECAL_CONFIG_TIMEOUT_MACROP: 0x4b,
  RANGE_CONFIG_TIMEOUT_MACROP_A: 0x5e,
  SYSTEM_INTERMEASUREMENT_PERIOD: 0x6c,
  SYSTEM_INTERRUPT_CLEAR: 0x86,
  SYSTEM_MODE_START: 0x87,
  RESULT_RANGE_STATUS: 0x89,
  RESULT_RANGE: 0x96,
  RESULT_OSC_CALIBRATE_VAL: 0xde,
  FIRMWARE_SYSTEM_STATUS: 0xe5,
  IDENTIFICATION_MODEL_ID: 0x10f
} as const

const MODE_TIMED = 0x40
const DATA_READY = 0x01
const ACTIVE_LOW = 0x10
/**
 * Example: with it the inter-measurement period of ST's default configuration (0x0F89) is 100 ms. The driver
 * computes with whatever it reads here.
 */
const OSC_CALIBRATE = 37
/** Example: bit 0 set tells ST's driver the part has booted. */
const FIRMWARE_BOOTED = 0x03
/** RESULT__RANGE_STATUS of a good ranging; ST's driver reports it as 0, "no error". */
const RANGE_VALID = 9
/**
 * Result words next to the distance, as ST's driver takes them apart: effective SPAD count (8.8 fixed point), signal
 * and ambient rate (x 8 = kcps), sigma (14.2 fixed point, mm), phase. Example values of a good target; INAV only
 * reads the distance.
 */
const SPAD_COUNT = 16 << 8
const SIGNAL_RATE = 0x0400
const AMBIENT_RATE = 0x0010
const SIGMA = 4 << 2
const PHASE = 0

/** Timing budget in milliseconds for the value ST's driver writes to 0x5E, in short and in long distance mode. */
const TIMING_BUDGET_MS: Record<number, number> = {
  0x001d: 15,
  0x0051: 20,
  0x001e: 20,
  0x00d6: 33,
  0x0060: 33,
  0x01ae: 50,
  0x00ad: 50,
  0x02e1: 100,
  0x01cc: 100,
  0x03e1: 200,
  0x02d9: 200,
  0x0591: 500,
  0x048f: 500
}

export const VL53L1X_REGISTERS: I2cRegisterDef[] = [
  { name: 'GPIO_HV_MUX__CTRL', offset: VL53L1X_REG.GPIO_HV_MUX_CTRL, size: 1, access: 'rw', description: 'Bit 4: interrupt active low (not simulated)' },
  { name: 'GPIO__TIO_HV_STATUS', offset: VL53L1X_REG.GPIO_TIO_HV_STATUS, size: 1, access: 0xff & ~DATA_READY, description: 'Bit 0: a new result is ready' },
  { name: 'PHASECAL_CONFIG__TIMEOUT_MACROP', offset: VL53L1X_REG.PHASECAL_CONFIG_TIMEOUT_MACROP, size: 1, access: 'rw', description: 'By it the driver knows the distance mode: 0x14 short, 0x0A long' },
  { name: 'RANGE_CONFIG__TIMEOUT_MACROP_A', offset: VL53L1X_REG.RANGE_CONFIG_TIMEOUT_MACROP_A, size: 2, access: 'rw', description: 'By it the driver knows the timing budget, e.g. 0x0060 = 33 ms in long mode' },
  { name: 'SYSTEM__INTERMEASUREMENT_PERIOD', offset: VL53L1X_REG.SYSTEM_INTERMEASUREMENT_PERIOD, size: 4, access: 'rw', description: 'Time between two rangings: milliseconds × 1.075 × the oscillator calibration value, MSB first' },
  { name: 'SYSTEM__INTERRUPT_CLEAR', offset: VL53L1X_REG.SYSTEM_INTERRUPT_CLEAR, size: 1, access: 'rw', description: 'Writing bit 0 clears bit 0 of GPIO__TIO_HV_STATUS' },
  { name: 'SYSTEM__MODE_START', offset: VL53L1X_REG.SYSTEM_MODE_START, size: 1, access: 'rw', description: '0x40 ranging on a timer, 0x00 stopped' },
  { name: 'RESULT__RANGE_STATUS', offset: VL53L1X_REG.RESULT_RANGE_STATUS, size: 13, access: 'ro', description: 'Status (9 = valid), report status, stream count, then (MSB first) SPAD count at 0x8C, signal rate at 0x8E, ambient rate at 0x90, sigma at 0x92, phase at 0x94' },
  { name: 'RESULT__FINAL_RANGE_MM', offset: VL53L1X_REG.RESULT_RANGE, size: 2, access: 'ro', description: 'RESULT__FINAL_CROSSTALK_CORRECTED_RANGE_MM_SD0: distance in millimetres, MSB first' },
  { name: 'RESULT__OSC_CALIBRATE_VAL', offset: VL53L1X_REG.RESULT_OSC_CALIBRATE_VAL, size: 2, access: 'ro', reset: [OSC_CALIBRATE >> 8, OSC_CALIBRATE & 0xff], description: 'The driver scales the inter-measurement period with its low 10 bits (example value)' },
  { name: 'FIRMWARE__SYSTEM_STATUS', offset: VL53L1X_REG.FIRMWARE_SYSTEM_STATUS, size: 1, access: 'ro', reset: [FIRMWARE_BOOTED], description: 'Bit 0: booted (example value)' },
  { name: 'IDENTIFICATION__MODEL_ID', offset: VL53L1X_REG.IDENTIFICATION_MODEL_ID, size: 1, access: 'ro', reset: [VL53L1X_MODEL_ID], description: 'Reference register of the datasheet: 0xEA' },
  { name: 'IDENTIFICATION__MODULE_TYPE', offset: 0x110, size: 1, access: 'ro', reset: [0xcc], description: 'Reference register of the datasheet: 0xCC' },
  { name: 'IDENTIFICATION__MASK_REVISION', offset: 0x111, size: 1, access: 'ro', reset: [0x10], description: 'Reference register of the datasheet: 0x10' },
  { name: '(next result)', offset: VL53L1X_NEXT, size: VL53L1X_MEM_SIZE - VL53L1X_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x89-0x97 when a ranging ends' }
]

/** Ranging on a timer: every period the next result appears in one piece and the data-ready bit is set. */
export const VL53L1X_MEASURE: MeasureRule = {
  trigger: { register: VL53L1X_REG.SYSTEM_MODE_START, mask: 0xff, value: MODE_TIMED },
  delayUs: VL53L1X_DEFAULT_PERIOD_US,
  clear: { register: VL53L1X_REG.GPIO_TIO_HV_STATUS, mask: 0x00 },
  set: { register: VL53L1X_REG.GPIO_TIO_HV_STATUS, mask: DATA_READY },
  copy: { to: VL53L1X_REG.RESULT_RANGE_STATUS, from: VL53L1X_NEXT, length: VL53L1X_RESULT_SIZE },
  repeat: true
}

/** Writing bit 0 of SYSTEM__INTERRUPT_CLEAR takes the data-ready bit back. */
export const VL53L1X_WRITE_CLEAR: WriteClearRule[] = [{ register: VL53L1X_REG.SYSTEM_INTERRUPT_CLEAR, mask: 0x01, target: VL53L1X_REG.GPIO_TIO_HV_STATUS, targetMask: DATA_READY }]

const u16 = (mem: Uint8Array, at: number): number => (mem[at] << 8) | mem[at + 1]
const u32 = (mem: Uint8Array, at: number): number => mem[at] * 0x1000000 + ((mem[at + 1] << 16) | (mem[at + 2] << 8) | mem[at + 3])

export interface Vl53l1xSettings {
  ranging: boolean
  modeStart: number
  /** Null when 0x4B holds neither of the two values of ST's driver. */
  distanceMode: 'short' | 'long' | null
  /** Null when 0x5E holds none of the values of ST's driver. */
  timingBudgetMs: number | null
  /** What the register at 0x6C means with the oscillator calibration value; 0 when nothing was written. */
  interMeasurementMs: number
  activeLow: boolean
  dataReady: boolean
  /** False until the first ranging has ended. */
  measured: boolean
  rangeMm: number
}

export function decodeVl53l1x(mem: Uint8Array): Vl53l1xSettings {
  const phasecal = mem[VL53L1X_REG.PHASECAL_CONFIG_TIMEOUT_MACROP]
  const pll = u16(mem, VL53L1X_REG.RESULT_OSC_CALIBRATE_VAL) & 0x3ff
  return {
    ranging: mem[VL53L1X_REG.SYSTEM_MODE_START] === MODE_TIMED,
    modeStart: mem[VL53L1X_REG.SYSTEM_MODE_START],
    distanceMode: phasecal === 0x14 ? 'short' : phasecal === 0x0a ? 'long' : null,
    timingBudgetMs: TIMING_BUDGET_MS[u16(mem, VL53L1X_REG.RANGE_CONFIG_TIMEOUT_MACROP_A)] ?? null,
    interMeasurementMs: pll ? u32(mem, VL53L1X_REG.SYSTEM_INTERMEASUREMENT_PERIOD) / (pll * 1.075) : 0,
    activeLow: (mem[VL53L1X_REG.GPIO_HV_MUX_CTRL] & ACTIVE_LOW) !== 0,
    dataReady: (mem[VL53L1X_REG.GPIO_TIO_HV_STATUS] & DATA_READY) !== 0,
    measured: mem[VL53L1X_REG.RESULT_RANGE_STATUS] !== 0,
    rangeMm: u16(mem, VL53L1X_REG.RESULT_RANGE)
  }
}

/**
 * Time from one ranging to the next for what the registers hold: the inter-measurement period, or the timing budget
 * where that is longer; 100 ms while neither has been written.
 */
export function vl53l1xPeriodUs(mem: Uint8Array): number {
  const s = decodeVl53l1x(mem)
  const ms = Math.max(s.interMeasurementMs, s.timingBudgetMs ?? 0)
  if (ms <= 0) return VL53L1X_DEFAULT_PERIOD_US
  // Registers full of nonsense must neither stop the sensor for minutes nor make it measure without a pause.
  return Math.round(Math.min(10_000, Math.max(1, ms)) * 1000)
}

/** Distance register for a distance: whole millimetres, at most what the part measures. */
export function vl53l1xRangeRaw(distanceMm: number): number {
  return Math.max(0, Math.min(VL53L1X_MAX_RANGE_MM, Math.round(distanceMm)))
}

/** The fifteen result registers 0x89-0x97 for a distance. */
export function vl53l1xResult(distanceMm: number): number[] {
  const range = vl53l1xRangeRaw(distanceMm)
  const words = [SPAD_COUNT, SIGNAL_RATE, AMBIENT_RATE, SIGMA, PHASE, range]
  return [RANGE_VALID, 0, 0, ...words.flatMap((w) => [w >> 8, w & 0xff])]
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/** The app's part of the sensor: the result of the next ranging follows the distance set in the app. */
export function vl53l1xBehaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const next = vl53l1xResult(params.distanceMm ?? 0)
  return same(mem, VL53L1X_NEXT, next) ? [] : [{ offset: VL53L1X_NEXT, bytes: next }]
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeVl53l1x(mem: Uint8Array): [string, string][] {
  const s = decodeVl53l1x(mem)
  return [
    ['Ranging', s.ranging ? 'on a timer (0x40)' : s.modeStart === 0 ? 'stopped' : `mode 0x${s.modeStart.toString(16).toUpperCase().padStart(2, '0')}, not simulated`],
    ['Distance mode', s.distanceMode ?? 'not set'],
    ['Timing budget', s.timingBudgetMs === null ? 'not set' : `${s.timingBudgetMs} ms`],
    ['Inter-measurement period', s.interMeasurementMs > 0 ? `${s.interMeasurementMs.toFixed(1)} ms` : 'not set'],
    ['A ranging every', `${(vl53l1xPeriodUs(mem) / 1000).toFixed(1)} ms`],
    ['New result', s.activeLow ? 'interrupt set to active low: not simulated' : s.dataReady ? 'ready, interrupt not cleared yet' : 'no'],
    ['Distance register', s.measured ? `${s.rangeMm} mm` : 'nothing measured yet'],
    ['The flight controller reads', s.measured ? `${Math.floor(s.rangeMm / 10)} cm` : 'nothing yet']
  ]
}
