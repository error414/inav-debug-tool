import type { MeasureRule, ReadClearRule, WriteClearRule } from './i2cBridge'
import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * AKM AK8963 3-axis magnetometer: the compass inside an InvenSense MPU-9250, and a part of its own (AK8963C).
 *
 * Only the magnetometer of the MPU-9250 is simulated, the way the flight controller sees it on the I2C bus: a device
 * of its own at 0x0C. In the real MPU-9250 the AK8963 sits on the auxiliary bus of the gyro / accelerometer (0x68)
 * and shows on the main bus only while that one has BYPASS_EN set in INT_PIN_CFG (0x37); there is no 0x68 here, the
 * compass is simply there. INAV drives it with `mag_hardware = AK8963` (drivers/compass/compass_ak8963.c). Its other
 * driver, `MPU9250`, talks to the compass through the I2C master of an MPU-9250 on SPI and cannot be served from here.
 *
 * AK8963 datasheet (written from memory of it and of the open-source drivers, not checked against the document):
 *  - address 0x0C (CAD0 / CAD1 of the AK8963C select 0x0C-0x0F), 100 / 400 kHz;
 *  - power-down after power-on. Single measurement mode (MODE = 0001 in CNTL1): one measurement, 7.2 ms typical,
 *    then the result is in HXL-HZH, DRDY is set and the mode is power-down again;
 *  - output of 14 bits (0.6 uT/LSB, -8190 to 8190) or 16 bits (0.15 uT/LSB, -32760 to 32760) by the BIT bit of
 *    CNTL1, two's complement, low byte first; ST2 says with BITM which of the two a result is in;
 *  - the field the part can measure is +-4912 uT; when |X| + |Y| + |Z| reaches that, HOFL in ST2 says the result is
 *    not valid;
 *  - reading a measurement data register or ST2 clears DRDY and DOR;
 *  - ASAX / ASAY / ASAZ: sensitivity adjustment of each axis from the fuse ROM. The driver corrects what it reads:
 *    Hadj = H x ((ASA - 128) x 0.5 / 128 + 1);
 *  - SRST in CNTL2 resets all registers and clears itself.
 * The bridge keeps the registers and does what has to happen on time: the measurement and its end, DRDY cleared by
 * a read, and the part of the soft reset that cannot wait (power-down, status cleared). The app keeps the result of
 * the next measurement ready - the field set by the user, taken back through the sensitivity adjustment so that the
 * driver arrives at that field - and finishes the soft reset.
 * The app follows the flight controller with a delay of about 50 ms. A measurement started sooner than that after
 * BIT was changed ends in the scale of before (INAV's first one: it sets 16 bits and starts in one write); the app
 * then puts the same result into the data registers in the scale that was asked for.
 *
 * Examples, not from the datasheet: the sensitivity adjustment values (every part has its own) and INFO.
 * Assumed: the fuse ROM registers read the same in every mode (the datasheet only says to read them in fuse ROM
 * access mode; INAV does).
 * Not simulated: the continuous modes (8 Hz, 100 Hz) and the external trigger mode - nothing is measured in them -,
 * the self test (mode 1000 and the SELF bit), DOR (it cannot happen in single measurement mode), the data lock
 * between reading a data register and ST2, the wrap of the register pointer (0x00-0x0C and 0x10-0x12 on the part;
 * here it simply runs on), I2CDIS, the 100 us the datasheet asks for between two modes, the DRDY pin and noise.
 */

/** 256 registers, then what the bridge needs: the result of the next measurement at AK8963_NEXT. */
export const AK8963_MEM_SIZE = 512
export const AK8963_NEXT = 0x100
/** HXL-HZH and the ST2 that comes with them (HOFL, BITM): registers 0x03-0x09. */
export const AK8963_NEXT_SIZE = 7
export const AK8963_DEVICE_ID = 0x48
/** Datasheet: single measurement time, typical. */
export const AK8963_MEASURE_US = 7200
/** Datasheet: the measuring range, and the sum of the three axes from which a result is flagged with HOFL. */
export const AK8963_RANGE_UT = 4912
export const AK8963_UT_PER_LSB = { bits14: 0.6, bits16: 0.15 } as const
/** Example: fuse ROM values of the order real parts have. X, Y, Z. */
export const AK8963_ASA = [176, 177, 165] as const

export const AK8963_REG = {
  WIA: 0x00,
  INFO: 0x01,
  ST1: 0x02,
  DATA: 0x03,
  ST2: 0x09,
  CNTL1: 0x0a,
  CNTL2: 0x0b,
  ASTC: 0x0c,
  TS1: 0x0d,
  I2CDIS: 0x0f,
  ASA: 0x10
} as const

const ST1_DRDY = 0x01
const ST1_DOR = 0x02
const ST2_HOFL = 0x08
const ST2_BITM = 0x10
const CNTL1_MODE = 0x0f
const CNTL1_BIT = 0x10
const MODE_POWER_DOWN = 0x00
const MODE_SINGLE = 0x01
const CNTL2_SRST = 0x01
const ASTC_SELF = 0x40
/** Example: what the AK8963 of an MPU-9250 has here; the datasheet calls it device information for AKM. */
const INFO = 0x9a

const MODES: Record<number, string> = {
  [MODE_POWER_DOWN]: 'power-down',
  [MODE_SINGLE]: 'single measurement in progress',
  0x02: 'continuous 1 (8 Hz), not simulated',
  0x06: 'continuous 2 (100 Hz), not simulated',
  0x04: 'external trigger, not simulated',
  0x08: 'self test, not simulated',
  0x0f: 'fuse ROM access'
}

export const AK8963_REGISTERS: I2cRegisterDef[] = [
  { name: 'WIA', offset: AK8963_REG.WIA, size: 1, access: 'ro', reset: [AK8963_DEVICE_ID], description: 'Device ID of AKM: 0x48' },
  { name: 'INFO', offset: AK8963_REG.INFO, size: 1, access: 'ro', reset: [INFO], description: 'Device information for AKM (example value)' },
  { name: 'ST1', offset: AK8963_REG.ST1, size: 1, access: 'ro', description: 'DRDY (bit 0), DOR (bit 1)' },
  { name: 'HX', offset: AK8963_REG.DATA, size: 2, access: 'ro', description: 'X axis, signed, low byte first' },
  { name: 'HY', offset: AK8963_REG.DATA + 2, size: 2, access: 'ro', description: 'Y axis, signed, low byte first' },
  { name: 'HZ', offset: AK8963_REG.DATA + 4, size: 2, access: 'ro', description: 'Z axis, signed, low byte first' },
  { name: 'ST2', offset: AK8963_REG.ST2, size: 1, access: 'ro', description: 'HOFL (bit 3): sensor overflow, the result is not valid; BITM (bit 4): the result has 16 bits' },
  { name: 'CNTL1', offset: AK8963_REG.CNTL1, size: 1, access: CNTL1_MODE | CNTL1_BIT, reset: [0x00], description: 'MODE (bits 0-3): 0 power-down, 1 single measurement, 2 / 6 continuous, 4 external trigger, 8 self test, 15 fuse ROM access; BIT (bit 4): 0 = 14 bits, 1 = 16 bits' },
  { name: 'CNTL2', offset: AK8963_REG.CNTL2, size: 1, access: CNTL2_SRST, reset: [0x00], description: 'SRST (bit 0): soft reset' },
  { name: 'ASTC', offset: AK8963_REG.ASTC, size: 1, access: ASTC_SELF, reset: [0x00], description: 'SELF (bit 6): magnetic field for the self test (not simulated)' },
  { name: 'TS1 / TS2', offset: AK8963_REG.TS1, size: 2, access: 'ro', description: 'Test registers of AKM; not to be used' },
  { name: 'I2CDIS', offset: AK8963_REG.I2CDIS, size: 1, access: 'rw', reset: [0x00], description: 'Writing 0x1B switches the I2C interface of the part off (kept, not simulated)' },
  { name: 'ASAX', offset: AK8963_REG.ASA, size: 1, access: 'ro', reset: [AK8963_ASA[0]], description: 'Sensitivity adjustment of the X axis from the fuse ROM (example value)' },
  { name: 'ASAY', offset: AK8963_REG.ASA + 1, size: 1, access: 'ro', reset: [AK8963_ASA[1]], description: 'Sensitivity adjustment of the Y axis from the fuse ROM (example value)' },
  { name: 'ASAZ', offset: AK8963_REG.ASA + 2, size: 1, access: 'ro', reset: [AK8963_ASA[2]], description: 'Sensitivity adjustment of the Z axis from the fuse ROM (example value)' },
  { name: '(next result)', offset: AK8963_NEXT, size: AK8963_MEM_SIZE - AK8963_NEXT, access: 'ro', description: 'Not a register of the part: what the bridge moves to 0x03-0x09 when a measurement ends' }
]

/** Datasheet: DRDY and DOR return to 0 "when any one of ST2 register or measurement data register (HXL to HZH) is read". */
export const AK8963_READ_CLEAR: ReadClearRule[] = [{ first: AK8963_REG.DATA, last: AK8963_REG.ST2, target: AK8963_REG.ST1, mask: ST1_DRDY | ST1_DOR }]

/**
 * Soft reset, the part of it that cannot wait for the app: CNTL1 back to 0 (power-down and 14 bits, which also
 * calls a measurement in progress off) and the status cleared.
 */
export const AK8963_WRITE_CLEAR: WriteClearRule[] = [AK8963_REG.CNTL1, AK8963_REG.ST1].map((target) => ({ register: AK8963_REG.CNTL2, mask: CNTL2_SRST, target, targetMask: 0xff }))

/**
 * Single measurement mode: after the measurement time the next result goes to HXL-ST2 in one piece, the mode
 * returns to power-down and DRDY is set.
 */
export const AK8963_MEASURE: MeasureRule = {
  trigger: { register: AK8963_REG.CNTL1, mask: CNTL1_MODE, value: MODE_SINGLE },
  delayUs: AK8963_MEASURE_US,
  clear: { register: AK8963_REG.CNTL1, mask: CNTL1_MODE },
  set: { register: AK8963_REG.ST1, mask: ST1_DRDY },
  copy: { to: AK8963_REG.DATA, from: AK8963_NEXT, length: AK8963_NEXT_SIZE }
}

/** What the driver multiplies a reading with for a fuse ROM value: (ASA - 128) x 0.5 / 128 + 1. */
export const ak8963Adjustment = (asa: number): number => (asa + 128) / 256

/**
 * Register value of one axis for a field: what the sensor has to give so that the driver, after the sensitivity
 * adjustment, arrives at the field. Limited to the output range of the part.
 */
export function ak8963Raw(microTesla: number, sixteenBit: boolean, asa: number): number {
  const limit = sixteenBit ? 32760 : 8190
  const lsb = sixteenBit ? AK8963_UT_PER_LSB.bits16 : AK8963_UT_PER_LSB.bits14
  return Math.max(-limit, Math.min(limit, Math.round(microTesla / lsb / ak8963Adjustment(asa))))
}

const int16 = (mem: Uint8Array, at: number): number => ((mem[at] | (mem[at + 1] << 8)) << 16) >> 16

export interface Ak8963State {
  x: number
  y: number
  z: number
  mode: number
  /** BIT of CNTL1: what the next measurement gives. */
  sixteenBit: boolean
  /** BITM of ST2: what the result in the data registers is in. */
  dataSixteenBit: boolean
  dataReady: boolean
  overflow: boolean
  softReset: boolean
  selfTestField: boolean
  asa: number[]
}

export function decodeAk8963(mem: Uint8Array): Ak8963State {
  return {
    x: int16(mem, AK8963_REG.DATA),
    y: int16(mem, AK8963_REG.DATA + 2),
    z: int16(mem, AK8963_REG.DATA + 4),
    mode: mem[AK8963_REG.CNTL1] & CNTL1_MODE,
    sixteenBit: (mem[AK8963_REG.CNTL1] & CNTL1_BIT) !== 0,
    dataSixteenBit: (mem[AK8963_REG.ST2] & ST2_BITM) !== 0,
    dataReady: (mem[AK8963_REG.ST1] & ST1_DRDY) !== 0,
    overflow: (mem[AK8963_REG.ST2] & ST2_HOFL) !== 0,
    softReset: (mem[AK8963_REG.CNTL2] & CNTL2_SRST) !== 0,
    selfTestField: (mem[AK8963_REG.ASTC] & ASTC_SELF) !== 0,
    asa: [mem[AK8963_REG.ASA], mem[AK8963_REG.ASA + 1], mem[AK8963_REG.ASA + 2]]
  }
}

/** HXL-HZH and ST2 for a field, in the scale of 14 or 16 bits. */
export function ak8963Result(params: Record<string, number>, sixteenBit: boolean, asa: number[]): number[] {
  const field = [params.fieldX ?? 0, params.fieldY ?? 0, params.fieldZ ?? 0]
  const overflow = field.reduce((sum, ut) => sum + Math.abs(ut), 0) >= AK8963_RANGE_UT
  const raw = field.map((ut, axis) => ak8963Raw(ut, sixteenBit, asa[axis]))
  return [...raw.flatMap((v) => [v & 0xff, (v >> 8) & 0xff]), (overflow ? ST2_HOFL : 0) | (sixteenBit ? ST2_BITM : 0)]
}

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/**
 * The app's part of the sensor: nothing when the memory is already where it should be.
 *  - SRST set: the bridge has already taken the sensor to power-down; status, data, ASTC and I2CDIS go to their
 *    power-on values and the bit is cleared, which ends the reset.
 *  - the result of the next measurement follows the field set in the app, in the scale BIT asks for. The bridge
 *    moves it to the registers when a measurement ends.
 *  - a result that is waiting to be read in the other scale than BIT asks for was measured before the app knew of
 *    BIT: it is put right.
 */
export function ak8963Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[AK8963_REG.CNTL2] & CNTL2_SRST) {
    const zero = [0, 0, 0, 0, 0, 0, 0, 0]
    const writes: I2cMemoryWrite[] = same(mem, AK8963_REG.ST1, zero) ? [] : [{ offset: AK8963_REG.ST1, bytes: zero }]
    for (const offset of [AK8963_REG.CNTL1, AK8963_REG.ASTC, AK8963_REG.I2CDIS]) if (mem[offset] !== 0) writes.push({ offset, bytes: [0x00] })
    // Last: clearing SRST is what ends the reset.
    writes.push({ offset: AK8963_REG.CNTL2, bytes: [0x00] })
    return writes
  }
  const s = decodeAk8963(mem)
  const next = ak8963Result(params, s.sixteenBit, s.asa)
  const writes: I2cMemoryWrite[] = same(mem, AK8963_NEXT, next) ? [] : [{ offset: AK8963_NEXT, bytes: next }]
  if (s.dataReady && s.mode === MODE_POWER_DOWN && s.dataSixteenBit !== s.sixteenBit) writes.push({ offset: AK8963_REG.DATA, bytes: next })
  return writes
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeAk8963(mem: Uint8Array): [string, string][] {
  const s = decodeAk8963(mem)
  const lsb = s.dataSixteenBit ? AK8963_UT_PER_LSB.bits16 : AK8963_UT_PER_LSB.bits14
  const adjusted = [s.x, s.y, s.z].map((raw, axis) => raw * lsb * ak8963Adjustment(s.asa[axis]))
  const axis = (raw: number, ut: number): string => `${raw} = ${ut.toFixed(1)} µT after the adjustment`
  const total = Math.hypot(...adjusted)
  return [
    ['Mode', s.softReset ? 'soft reset' : (MODES[s.mode] ?? `reserved (${s.mode})`)],
    ['Output', s.sixteenBit ? '16 bits, 0.15 µT/LSB' : '14 bits, 0.6 µT/LSB'],
    ['Measurement time', `${AK8963_MEASURE_US / 1000} ms`],
    ['Data ready', s.dataReady ? 'yes, not read yet' : 'no'],
    ['Sensor overflow (HOFL)', s.overflow ? 'yes: the field is past the range, the result is not valid' : 'no'],
    ['Sensitivity adjustment X · Y · Z', s.asa.map((asa) => `${asa} (×${ak8963Adjustment(asa).toFixed(3)})`).join(' · ')],
    ['Self test field (SELF)', s.selfTestField ? 'on (not simulated)' : 'off'],
    ['X', axis(s.x, adjusted[0])],
    ['Y', axis(s.y, adjusted[1])],
    ['Z', axis(s.z, adjusted[2])],
    ['The flight controller reads', `${total.toFixed(1)} µT in total (${(total / 100).toFixed(3)} G)`]
  ]
}
