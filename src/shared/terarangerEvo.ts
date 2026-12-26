import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * Terabee TeraRanger Evo single point distance sensor (Evo 60m, 40m, 15m, 3m) on its I2C / UART backboard.
 *
 * Written from the "User Manual for TeraRanger Evo single point distance sensors and backboards" (Terabee 2021),
 * chapter 4.3, and from nothing else; no driver was looked at:
 *  - 400 kHz, 7-bit address 0x31, 3.3 V logic, 10 kOhm pull-ups on the backboard;
 *  - the master writes a one-byte command, the answer is in the next read:
 *      0x00 TRIGGER READING   after a wait of about 500 us three bytes: the latest distance in millimetres as a
 *                             16-bit word, then a CRC8 checksum
 *      0x01 WHO_AM_I          the device responds with 0xA1
 *      0xA2 CHANGE_BASE_ADDR  followed by the new address (0x02-0x7F); kept over a power cycle, the sensor is back
 *                             on the bus with it after a second
 *  - the sensor is free running: the distance is updated at the end of every measurement and can be read at any time;
 *  - distance 0x0001: unable to measure; 0x0000: target too close (below the minimum distance); 0xFFFF: target too
 *    far away (above the maximum distance).
 *
 * What the manual leaves open, and what is taken here:
 *  - the byte order: MSB first, from "01CRC (first distance byte set to zero and the second to one)";
 *  - the CRC8: polynomial 0x07, initial value 0, no reflection. The manual names no polynomial, but it prints two
 *    UART frames with their checksum (00 11 01 45 and 00 11 02 4C), and of all polynomials and initial values only
 *    this pair gives both;
 *  - what the CRC of an I2C answer covers: the two distance bytes (the UART frame has it over "the previous 3 bytes",
 *    its header included; an I2C answer has no header);
 *  - whether WHO_AM_I is followed by a checksum, what a read longer than the answer returns, and what commands that
 *    are not in the table do: here the bytes after 0xA1 read 0, a longer read starts the answer over, and an unknown
 *    command is acknowledged and answered with zeros;
 *  - the minimum and maximum distance of the four versions and how often they measure: the limits are conditions of
 *    the simulated sensor, the maximum of the Evo 60m by default.
 *
 * The bridge needs nothing new for it: a command byte is a register address with three bytes of memory behind it
 * (register r is memory 3r to 3r + 2), which is how it does the registers of an LM75. The app keeps the answer to
 * TRIGGER READING at the distance set by the user, all three bytes in one piece.
 * Not simulated: the new address is kept and shown but the device stays where it was put, and the 500 us after the
 * trigger are not enforced - an answer read sooner is the same latest distance.
 */

/** Bytes of memory behind every command byte. */
export const EVO_REGISTER_BYTES = 3
/** Every command byte has its own three bytes, so that none of them reads the answer of another. */
export const EVO_MEM_SIZE = 256 * EVO_REGISTER_BYTES
export const EVO_ADDRESS = 0x31
export const EVO_WHO_AM_I = 0xa1

export const EVO_CMD = { TRIGGER_READING: 0x00, WHO_AM_I: 0x01, CHANGE_BASE_ADDR: 0xa2 } as const
/** Memory index of the first byte behind a command. */
const at = (command: number): number => command * EVO_REGISTER_BYTES

export const EVO_UNABLE = 0x0001
export const EVO_TOO_CLOSE = 0x0000
export const EVO_TOO_FAR = 0xffff
/** The longest of the four versions. */
export const EVO_MAX_RANGE_MM = 60000

/** CRC-8, polynomial 0x07 (x^8 + x^2 + x + 1), initial value 0, MSB first; see the top of the file. */
export function evoCrc8(bytes: ArrayLike<number>): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] & 0xff
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff
  }
  return crc
}

export const EVO_REGISTERS: I2cRegisterDef[] = [
  { name: 'TRIGGER READING (0x00)', offset: at(EVO_CMD.TRIGGER_READING), size: 3, access: 'ro', description: 'Answer: distance in millimetres, MSB first, then CRC8. 0x0000 too close, 0x0001 unable to measure, 0xFFFF too far' },
  { name: 'WHO_AM_I (0x01)', offset: at(EVO_CMD.WHO_AM_I), size: 1, access: 'ro', reset: [EVO_WHO_AM_I], description: 'Answer: 0xA1' },
  { name: 'CHANGE_BASE_ADDR (0xA2)', offset: at(EVO_CMD.CHANGE_BASE_ADDR), size: 1, access: 'rw', description: 'The new address the master sent after the command; the simulated sensor does not take it over' }
]

/**
 * The distance word for the conditions of the sensor: no usable signal, a target closer than the sensor can
 * measure, one further than it reaches, or the distance in whole millimetres.
 */
export function evoDistanceRaw(params: Record<string, number>): number {
  if ((params.unable ?? 0) >= 0.5) return EVO_UNABLE
  const mm = Math.round(params.distanceMm ?? 0)
  // 0 and 1 are not distances on this sensor, 0xFFFF neither.
  if (mm < Math.max(2, params.minRangeMm ?? 0)) return EVO_TOO_CLOSE
  if (mm > Math.min(EVO_TOO_FAR - 1, params.maxRangeMm ?? EVO_MAX_RANGE_MM)) return EVO_TOO_FAR
  return mm
}

/** The three bytes the sensor answers TRIGGER READING with. */
export function evoAnswer(raw: number): number[] {
  const word = [(raw >> 8) & 0xff, raw & 0xff]
  return [...word, evoCrc8(word)]
}

export interface EvoReading {
  raw: number
  crcOk: boolean
  state: 'distance' | 'unable' | 'tooClose' | 'tooFar'
  /** Base address the master asked for with CHANGE_BASE_ADDR; null while it has not. */
  newAddress: number | null
}

/** What a driver gets out of the answer to TRIGGER READING. */
export function decodeEvo(mem: Uint8Array): EvoReading {
  const a = mem.subarray(at(EVO_CMD.TRIGGER_READING), at(EVO_CMD.TRIGGER_READING) + 3)
  const raw = (a[0] << 8) | a[1]
  return {
    raw,
    crcOk: evoCrc8(a.subarray(0, 2)) === a[2],
    state: raw === EVO_UNABLE ? 'unable' : raw === EVO_TOO_CLOSE ? 'tooClose' : raw === EVO_TOO_FAR ? 'tooFar' : 'distance',
    newAddress: mem[at(EVO_CMD.CHANGE_BASE_ADDR)] || null
  }
}

/** The app's part of the sensor: the answer to TRIGGER READING follows the conditions set in the app. */
export function evoBehaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const answer = evoAnswer(evoDistanceRaw(params))
  // One piece: the flight controller never reads the distance of one measurement with the checksum of another.
  return answer.every((b, i) => mem[at(EVO_CMD.TRIGGER_READING) + i] === b) ? [] : [{ offset: at(EVO_CMD.TRIGGER_READING), bytes: answer }]
}

const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0')

/** A distance word in words. */
export function evoReadingText(raw: number): string {
  if (raw === EVO_UNABLE) return 'unable to measure (0x0001)'
  if (raw === EVO_TOO_CLOSE) return 'target too close (0x0000)'
  if (raw === EVO_TOO_FAR) return 'target too far away (0xFFFF)'
  return `${raw} mm`
}

/** What the sensor answers and what the flight controller has asked of it, in words. */
export function describeEvo(mem: Uint8Array): [string, string][] {
  const s = decodeEvo(mem)
  const answer = mem.subarray(at(EVO_CMD.TRIGGER_READING), at(EVO_CMD.TRIGGER_READING) + 3)
  return [
    ['Answer to TRIGGER READING', Array.from(answer, hex).join(' ')],
    ['The flight controller reads', evoReadingText(s.raw)],
    ['Answer to WHO_AM_I', `0x${hex(mem[at(EVO_CMD.WHO_AM_I)])}`],
    ['CHANGE_BASE_ADDR', s.newAddress === null ? 'not sent' : `0x${hex(s.newAddress)} asked for; the simulated sensor stays at its address`]
  ]
}
