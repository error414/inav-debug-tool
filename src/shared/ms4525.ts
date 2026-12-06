import type { I2cMemoryWrite } from './i2cDevices'

/**
 * TE Connectivity MS4525DO differential pressure sensor, the usual I2C airspeed sensor (MS4525DO-DS5AI001DP:
 * output type A, +-1 psi, address 0x28).
 *
 * It has no registers. Every read returns the latest sample from its first byte:
 *   byte 0: status (bits 7-6), pressure bits 13-8      byte 1: pressure bits 7-0
 *   byte 2: temperature bits 10-3                      byte 3: temperature bits 2-0 in bits 7-5
 * Status 00 = fresh sample, 10 = this sample was fetched before (stale), 11 = fault. The same protocol is used by
 * Honeywell HSC / SSC / ABP sensors.
 * Pressure, output type A: counts = 10 % of 16383 at Pmin, 90 % at Pmax. Temperature: 0-2047 = -50 to 150 degC.
 *
 * The bridge answers the reads and adds the stale status on its own (device kind "sample"); the app only keeps the
 * sample up to date.
 */

/** Memory image of a sample device: what the bridge needs, then the sample (see firmware/src/device.h). */
export const SAMPLE_STALE_MASK = 0
export const SAMPLE_PERIOD = 2
export const SAMPLE_DATA = 4

export const MS4525_MEM_SIZE = SAMPLE_DATA + 4
/** The sensor makes a new sample about every 0.5 ms. */
export const MS4525_UPDATE_US = 500
const STATUS_STALE = 0x80

const COUNTS = 16383
const P_MIN_PSI = -1
const P_MAX_PSI = 1
export const PA_PER_PSI = 6894.757
/** Air density flight controllers use to turn pressure into indicated airspeed, kg/m3. */
const AIR_DENSITY = 1.225

/**
 * Raw 14-bit pressure for a differential pressure in pascals, counted the way flight controller drivers (PX4,
 * ArduPilot, INAV) do: positive when the pressure of the airflow is higher, which with the usual plumbing is a
 * negative pressure in the datasheet's transfer function, i.e. fewer counts.
 */
export function ms4525PressureRaw(pressurePa: number): number {
  const psi = -pressurePa / PA_PER_PSI
  const counts = 0.1 * COUNTS + ((psi - P_MIN_PSI) * 0.8 * COUNTS) / (P_MAX_PSI - P_MIN_PSI)
  return Math.max(0, Math.min(COUNTS, Math.round(counts)))
}

export function ms4525TemperatureRaw(temperatureC: number): number {
  return Math.max(0, Math.min(2047, Math.round(((temperatureC + 50) * 2047) / 200)))
}

/** What a driver computes from a sample. */
export function decodeMs4525(mem: Uint8Array): { status: number; pressureRaw: number; temperatureRaw: number; pressurePa: number; temperatureC: number } {
  const d = mem.subarray(SAMPLE_DATA, SAMPLE_DATA + 4)
  const pressureRaw = ((d[0] & 0x3f) << 8) | d[1]
  const temperatureRaw = (d[2] << 3) | (d[3] >> 5)
  const psi = ((pressureRaw - 0.1 * COUNTS) * (P_MAX_PSI - P_MIN_PSI)) / (0.8 * COUNTS) + P_MIN_PSI
  return { status: d[0] >> 6, pressureRaw, temperatureRaw, pressurePa: -psi * PA_PER_PSI, temperatureC: (200 * temperatureRaw) / 2047 - 50 }
}

/** Indicated airspeed for a dynamic pressure, m/s; negative pressure gives 0. */
export const airspeedMs = (pressurePa: number): number => Math.sqrt((2 * Math.max(0, pressurePa)) / AIR_DENSITY)

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)

/** Keeps the sample (and the settings of the bridge in front of it) in step with the conditions set in the app. */
export function ms4525Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const p = ms4525PressureRaw(params.pressurePa ?? 0)
  const t = ms4525TemperatureRaw(params.temperatureC ?? 25)
  // One piece: the flight controller never reads the pressure of one sample with the temperature of another.
  const image = [STATUS_STALE, 0, MS4525_UPDATE_US & 0xff, MS4525_UPDATE_US >> 8, p >> 8, p & 0xff, t >> 3, (t & 7) << 5]
  return same(mem, 0, image) ? [] : [{ offset: 0, bytes: image }]
}

export function describeMs4525(mem: Uint8Array): [string, string][] {
  const s = decodeMs4525(mem)
  const speed = airspeedMs(s.pressurePa)
  return [
    ['Sample', Array.from(mem.subarray(SAMPLE_DATA, SAMPLE_DATA + 4), (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')],
    ['Raw pressure', `${s.pressureRaw} of 16383`],
    ['Raw temperature', `${s.temperatureRaw} of 2047`],
    ['Status', 'fresh on the first read, stale when read again within 0.5 ms'],
    ['The flight controller computes', `${s.pressurePa.toFixed(1)} Pa · ${s.temperatureC.toFixed(1)} °C`],
    ['Indicated airspeed', `${speed.toFixed(1)} m/s (${(speed * 3.6).toFixed(0)} km/h)`]
  ]
}
