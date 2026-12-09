import type { I2cMemoryWrite, I2cRegisterDef } from './i2cDevices'

/**
 * LM75 digital temperature sensor (National / TI, Maxim / Analog Devices, NXP LM75A and many clones).
 *
 * Written from general knowledge of the part and from the INAV driver (drivers/temperature/lm75.c); the datasheet
 * could not be downloaded when this was written, so nothing here is checked against it:
 *  - address 1001 A2 A1 A0 (0x48-0x4F);
 *  - a pointer byte selects one of four registers: 0 temperature (read-only, 2 bytes), 1 configuration (1 byte),
 *    2 THYST and 3 TOS (2 bytes each, 75 and 80 degC after power-on); only the two low bits of the pointer count;
 *  - temperature, THYST and TOS: 9 bits two's complement, 0.5 degC per LSB, MSB first, in the top 9 of 16 bits;
 *  - configuration: shutdown (bit 0), OS comparator / interrupt mode (bit 1), OS polarity (bit 2), fault queue
 *    (bits 3-4: 1, 2, 4, 6 faults);
 *  - a conversion takes about 100 ms; in shutdown the temperature register keeps the last one.
 * INAV reads two bytes from register 0 and takes (int8)byte0 degC plus half a degree when bit 7 of byte1 is set.
 *
 * The bridge keeps the registers, two bytes of memory per pointer value (register r is memory 2r and 2r + 1), and
 * answers on its own. The app keeps the temperature register at the temperature set by the user.
 * Not simulated: the OS output, the 100 ms between conversions, and what the part sends when more bytes are read
 * than a register has (here: the second byte of the configuration register reads 0).
 */

/** Bytes of memory per pointer value. */
export const LM75_REGISTER_BYTES = 2
export const LM75_MEM_SIZE = 4 * LM75_REGISTER_BYTES

export const LM75_REG = { TEMP: 0, CONF: 1, THYST: 2, TOS: 3 } as const
/** Memory index of the first byte of a register. */
const at = (register: number): number => register * LM75_REGISTER_BYTES

const CONF_SHUTDOWN = 0x01
const CONF_INTERRUPT = 0x02
const CONF_POLARITY = 0x04
const FAULT_QUEUE = [1, 2, 4, 6]
const MIN_C = -55
const MAX_C = 125

/** The two register bytes for a temperature: half degrees in the top 9 bits. */
export function lm75Raw(temperatureC: number): number[] {
  const half = Math.round(Math.max(MIN_C, Math.min(MAX_C, temperatureC)) * 2) & 0x1ff
  return [half >> 1, (half & 1) << 7]
}

/** Degrees Celsius in two register bytes. */
export function lm75Temperature(msb: number, lsb: number): number {
  return ((msb << 24) >> 24) + (lsb & 0x80 ? 0.5 : 0)
}

export const LM75_REGISTERS: I2cRegisterDef[] = [
  { name: 'Temperature', offset: at(LM75_REG.TEMP), size: 2, access: 'ro', description: '9 bits, 0.5 °C per LSB, MSB first' },
  { name: 'Configuration', offset: at(LM75_REG.CONF), size: 1, access: 0x1f, reset: [0x00], description: 'Shutdown (bit 0), OS interrupt mode (bit 1), OS active high (bit 2), fault queue (bits 3-4)' },
  { name: 'THYST', offset: at(LM75_REG.THYST), size: 2, access: 'rw', reset: lm75Raw(75), description: 'Hysteresis temperature, 75 °C after power-on' },
  { name: 'TOS', offset: at(LM75_REG.TOS), size: 2, access: 'rw', reset: lm75Raw(80), description: 'Overtemperature shutdown threshold, 80 °C after power-on' }
]

export function decodeLm75(mem: Uint8Array): { temperatureC: number; shutdown: boolean; interruptMode: boolean; osActiveHigh: boolean; faultQueue: number; thystC: number; tosC: number } {
  const conf = mem[at(LM75_REG.CONF)]
  const temp = (register: number): number => lm75Temperature(mem[at(register)], mem[at(register) + 1])
  return {
    temperatureC: temp(LM75_REG.TEMP),
    shutdown: (conf & CONF_SHUTDOWN) !== 0,
    interruptMode: (conf & CONF_INTERRUPT) !== 0,
    osActiveHigh: (conf & CONF_POLARITY) !== 0,
    faultQueue: FAULT_QUEUE[(conf >> 3) & 3],
    thystC: temp(LM75_REG.THYST),
    tosC: temp(LM75_REG.TOS)
  }
}

/** The app's part of the sensor: while it is not shut down, the temperature register follows the temperature set in the app. */
export function lm75Behaviour(params: Record<string, number>, mem: Uint8Array): I2cMemoryWrite[] {
  if (mem[at(LM75_REG.CONF)] & CONF_SHUTDOWN) return []
  const raw = lm75Raw(params.temperatureC ?? 25)
  // Both bytes in one piece: the flight controller never reads the degrees of one conversion with the half of another.
  return mem[at(LM75_REG.TEMP)] === raw[0] && mem[at(LM75_REG.TEMP) + 1] === raw[1] ? [] : [{ offset: at(LM75_REG.TEMP), bytes: raw }]
}

/** What the flight controller has configured and what it currently reads, in words. */
export function describeLm75(mem: Uint8Array): [string, string][] {
  const s = decodeLm75(mem)
  const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0')
  return [
    ['Mode', s.shutdown ? 'shutdown (the last conversion stays)' : 'normal'],
    ['OS output', `${s.interruptMode ? 'interrupt' : 'comparator'} mode, active ${s.osActiveHigh ? 'high' : 'low'}, after ${s.faultQueue} fault${s.faultQueue > 1 ? 's' : ''} (not simulated)`],
    ['TOS · THYST', `${s.tosC.toFixed(1)} °C · ${s.thystC.toFixed(1)} °C`],
    ['Temperature register', `${hex(mem[0])} ${hex(mem[1])}`],
    ['The flight controller reads', `${s.temperatureC.toFixed(1)} °C`]
  ]
}
