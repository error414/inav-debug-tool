import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * GY-US42 (GY-US42v2) ultrasonic rangefinder in its I2C mode.
 *
 * There is no datasheet for this module. What is known comes from two places that agree:
 *  - the open-source driver ArduPilot uses for it (AP_RangeFinder_MaxsonarI2CXL: the module speaks the protocol of
 *    the MaxBotix I2CXL sonars): 7-bit address 0x70; the master writes the one byte 0x51 ("take range reading"),
 *    and reads two bytes, the distance in centimetres, high byte first; ArduPilot does both every 100 ms, the read
 *    of the reading before, then the command for the next;
 *  - the article "Interfacing the GY-US42v2 sonar" (Yoctopuce): address 0x70, command 0x51 for a result in
 *    centimetres, two bytes as a big-endian word, a measurement takes 65 ms at most, 20 cm to 7.2 m, and the
 *    sequence that changes the address of an SRF02 does not work.
 * No code of INAV was used.
 *
 * Assumed, because nobody says:
 *  - what is read before the first command: 0;
 *  - a target closer than the minimum reads the minimum, one further than the maximum (or none) the maximum. Both
 *    limits are conditions of the simulated sensor, 20 cm and 720 cm by default (ArduPilot's manual calls 4 m the
 *    useful range);
 *  - what other command bytes do: they are acknowledged, and a read after them returns 0.
 *
 * The bridge needs nothing new for it: a command byte is a register address with two bytes of memory behind it
 * (register r is memory 2r and 2r + 1), the way it does a TeraRanger Evo. The app keeps the two bytes behind 0x51
 * at the distance set by the user, in one piece.
 * Not simulated: the 65 ms of a measurement - an answer read sooner is the same distance, and a read without a new
 * command returns the current distance, not the one of the last command; the serial and pulse modes of the module.
 */

export const US42_ADDRESS = 0x70
/** Bytes of memory behind every command byte. */
export const US42_REGISTER_BYTES = 2
export const US42_MEM_SIZE = 256 * US42_REGISTER_BYTES
export const US42_CMD_TAKE_RANGE_READING = 0x51
/** Memory index of the answer to "take range reading". */
export const US42_ANSWER = US42_CMD_TAKE_RANGE_READING * US42_REGISTER_BYTES
export const US42_MIN_CM = 20
export const US42_MAX_CM = 720

export const US42_REGISTERS: I2cRegisterDef[] = [
  { name: 'TAKE RANGE READING (0x51)', offset: US42_ANSWER, size: 2, access: 'ro', description: 'Answer: distance in centimetres, high byte first' }
]

/** The distance word for the conditions of the sensor: whole centimetres, kept between the two limits. */
export function us42DistanceRaw(params: Record<string, number>): number {
  const min = Math.max(0, Math.round(params.minRangeCm ?? US42_MIN_CM))
  const max = Math.min(0xffff, Math.round(params.maxRangeCm ?? US42_MAX_CM))
  return Math.max(min, Math.min(max, Math.round(params.distanceCm ?? 0)))
}

/** The distance in centimetres a driver gets out of the answer. */
export function decodeUs42(mem: Uint8Array): number {
  return (mem[US42_ANSWER] << 8) | mem[US42_ANSWER + 1]
}

/** The app's part of the sensor: the answer to 0x51 follows the conditions set in the app. */
export function us42Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  const raw = us42DistanceRaw(params)
  const answer = [(raw >> 8) & 0xff, raw & 0xff]
  // One piece: the flight controller never reads the high byte of one distance with the low byte of another.
  return answer.every((b, i) => mem[US42_ANSWER + i] === b) ? [] : [{ offset: US42_ANSWER, bytes: answer }]
}

const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0')

/** What the sensor answers, in words. */
export function describeUs42(mem: Uint8Array): [string, string][] {
  const cm = decodeUs42(mem)
  return [
    ['Answer to 0x51', `${hex(mem[US42_ANSWER])} ${hex(mem[US42_ANSWER + 1])}`],
    ['The flight controller reads', `${cm} cm (${(cm / 100).toFixed(2)} m)`]
  ]
}
