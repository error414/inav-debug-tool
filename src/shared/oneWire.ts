import type { I2cParamDef, I2cParamGenerator } from './i2cDevices'

/**
 * 1-Wire devices behind a simulated 1-Wire master (DS2482).
 *
 * The bridge firmware (0.19) does the 1-Wire protocol itself, slot by slot: reset and presence, the ROM commands
 * (search 0xF0, alarm search 0xEC, read 0x33, match 0x55, skip 0xCC) and the function commands of a thermometer
 * with a scratchpad: Convert T 0x44, read scratchpad 0xBE, write scratchpad 0x4E, copy scratchpad 0x48, recall
 * 0xB8, read power supply 0xB4. What makes such a thermometer a DS18B20 is described here and sent to the bridge
 * as numbers: the family code, the scratchpad after power-on, what a conversion gives and how long it takes,
 * which bytes write scratchpad takes and which bits of them exist.
 *
 * A new thermometer of that kind (DS18S20, DS1822, MAX31820, ...) is one more entry in ONE_WIRE_TYPES and needs no
 * new firmware. A 1-Wire device that works differently (a switch, a memory, a battery monitor) needs its function
 * commands in the firmware first.
 */

/** Dallas / Maxim CRC-8, x^8 + x^5 + x^4 + 1, as in ROM codes and scratchpads. */
export function owCrc8(bytes: ArrayLike<number>): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    let b = bytes[i] & 0xff
    for (let bit = 0; bit < 8; bit++) {
      const mix = (crc ^ b) & 1
      crc >>= 1
      if (mix) crc ^= 0x8c
      b >>= 1
    }
  }
  return crc
}

/** A serial number is 48 bits, written here as 12 hex digits, most significant first. */
export const validSerial = (serial: string): boolean => /^[0-9a-fA-F]{12}$/.test(serial)

/** The 64-bit ROM code in the order it is sent: family code, serial number (low byte first), CRC. */
export function owRom(family: number, serial: string): number[] {
  const rom = [family & 0xff]
  for (let i = 5; i >= 0; i--) rom.push(parseInt(serial.slice(i * 2, i * 2 + 2), 16) || 0)
  rom.push(owCrc8(rom))
  return rom
}

const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0')

/** A ROM code the way it is usually printed: CRC first, family code last. */
export const owRomText = (rom: ArrayLike<number>): string => Array.from(rom, hex).reverse().join(' ')

export function randomSerial(): string {
  let s = ''
  // Real parts have small numbers in the upper bytes; 0000 there looks like one.
  for (let i = 0; i < 8; i++) s += Math.floor(Math.random() * 16).toString(16)
  return `0000${s}`.toUpperCase()
}

/** A kind of 1-Wire thermometer with a scratchpad. */
export interface OneWireType {
  id: string
  name: string
  description: string
  icon: string
  /** First byte of the ROM code. */
  family: number
  params: I2cParamDef[]
  /** What the EEPROM holds when the part is new: TH, TL and, where there is one, the configuration register. */
  eeprom: [number, number, number]
  /** Bytes write scratchpad takes (they go to the scratchpad from byte 2 on), 2 or 3. */
  writeLen: number
  /** Of the third of them, the configuration register: the bits that can be written, and the ones that are always set. */
  cfgMask: number
  cfgFixed: number
  /** The temperature word shifted right by this is what TH and TL are compared with (whole degrees). */
  tempShift: number
  /** Time copy scratchpad takes, ms. */
  eepromMs: number
  /** The first eight bytes of the scratchpad after power-on, for what the EEPROM holds. */
  powerOn: (eeprom: ArrayLike<number>) => number[]
  /**
   * What the next conversion gives, for the conditions set by the user and the scratchpad as it is now (the
   * resolution is in it): bytes 0, 1, 6 and 7 of the scratchpad, and the time the conversion takes.
   */
  next: (params: Record<string, number>, scratchpad: ArrayLike<number>) => { bytes: [number, number, number, number]; convUs: number }
  /** The temperature a driver gets out of a scratchpad, in °C. */
  temperature: (scratchpad: ArrayLike<number>) => number
  /** The scratchpad in words. */
  describe: (scratchpad: ArrayLike<number>) => [string, string][]
}

const int8 = (b: number): number => (b << 24) >> 24

/**
 * DS18B20, after its datasheet (Dallas / Maxim DS18B20): family code 0x28; the temperature in sixteenths of a degree
 * as a signed 16-bit word, low byte first; 9 to 12 bits as R1 / R0 (bits 6 and 5) of the configuration register
 * say, the bits below the resolution read 0; a conversion takes up to 93.75, 187.5, 375 or 750 ms; 85 °C in the
 * scratchpad after power-on; 12 bits from the factory; -55 to 125 °C.
 * Assumed: the conversion takes the maximum time; TH = 75 and TL = 70 in a new part and the reserved bytes 5, 6 and
 * 7 read 0xFF, 0x0C and 0x10 (what the parts usually hold; this revision of the datasheet names no values).
 */
const DS18B20: OneWireType = {
  id: 'ds18b20',
  name: 'DS18B20',
  description: 'Digital thermometer, 9 to 12 bits, -55 to 125 °C.',
  icon: 'device_thermostat',
  family: 0x28,
  params: [{ key: 'temperature', label: 'Temperature', unit: '°C', min: -55, max: 125, step: 0.0625, initial: 21.5 }],
  eeprom: [0x4b, 0x46, 0x7f],
  writeLen: 3,
  cfgMask: 0x60,
  cfgFixed: 0x1f,
  tempShift: 4,
  eepromMs: 10,
  powerOn: (eeprom) => [0x50, 0x05, eeprom[0], eeprom[1], (eeprom[2] & 0x60) | 0x1f, 0xff, 0x0c, 0x10],
  next: (params, scratchpad) => {
    const resolution = (scratchpad[4] >> 5) & 3
    const t = Math.max(-55, Math.min(125, params.temperature ?? 0))
    const raw = Math.round(t * 16) & ~((1 << (3 - resolution)) - 1)
    return { bytes: [raw & 0xff, (raw >> 8) & 0xff, 0x0c, 0x10], convUs: 750_000 >> (3 - resolution) }
  },
  temperature: (scratchpad) => (((scratchpad[0] | (scratchpad[1] << 8)) << 16) >> 16) / 16,
  describe: (scratchpad) => {
    const resolution = (scratchpad[4] >> 5) & 3
    return [
      ['Temperature register', `${DS18B20.temperature(scratchpad)} °C`],
      ['Resolution', `${9 + resolution} bits, a conversion takes ${750 / (1 << (3 - resolution))} ms`],
      ['Alarm limits', `TL ${int8(scratchpad[3])} °C, TH ${int8(scratchpad[2])} °C`]
    ]
  }
}

export const ONE_WIRE_TYPES: OneWireType[] = [DS18B20]

export const oneWireType = (id: string): OneWireType | undefined => ONE_WIRE_TYPES.find((t) => t.id === id)

/** The most 1-Wire devices one simulated master has room for. */
export const MAX_ONE_WIRE_DEVICES = 16

/** A 1-Wire device placed on a line of a simulated 1-Wire master. */
export interface OneWireDeviceConfig {
  id: string
  type: string
  /** Place in the table of the bridge, 0-15. A device keeps it, so the others are not disturbed when one goes. */
  slot: number
  /** The 1-Wire line of the master it hangs on: 0, or 0-7 on an eight-channel master. */
  channel: number
  /** 48-bit serial number, 12 hex digits; the ROM code is the family code, this and their CRC. */
  serial: string
  /** False: taken off the line, as if unplugged. Plugged in again it starts like after power-on. */
  connected: boolean
  /** Powered from the data line: it says so when asked, and cannot signal the end of a conversion. */
  parasite: boolean
  params: Record<string, number>
  /** Conditions that change in time by themselves, by parameter key; the others keep the value in `params`. */
  generators?: Record<string, I2cParamGenerator>
}

/** The conditions of a 1-Wire device with missing or out-of-range values replaced. */
export function oneWireParams(type: OneWireType, device: OneWireDeviceConfig): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of type.params) {
    const value = device.params?.[p.key]
    out[p.key] = typeof value === 'number' && Number.isFinite(value) ? Math.min(p.max, Math.max(p.min, value)) : p.initial
  }
  return out
}

let nextOneWireId = 1
/** A new device on `channel`, in the first free place and with a serial number nobody on this master has. Null when the master is full. */
export function newOneWireDevice(type: OneWireType, existing: OneWireDeviceConfig[], channel: number): OneWireDeviceConfig | null {
  let slot = 0
  while (existing.some((d) => d.slot === slot)) slot++
  if (slot >= MAX_ONE_WIRE_DEVICES) return null
  let serial = randomSerial()
  while (existing.some((d) => d.serial.toUpperCase() === serial)) serial = randomSerial()
  return { id: `ow-${Date.now().toString(36)}-${nextOneWireId++}`, type: type.id, slot, channel, serial, connected: true, parasite: false, params: Object.fromEntries(type.params.map((p) => [p.key, p.initial])) }
}

/** Problems with the 1-Wire devices of a master with `channels` lines. */
export function validateOneWire(devices: OneWireDeviceConfig[], channels: number, maxDevices = MAX_ONE_WIRE_DEVICES): string | null {
  if (devices.length > maxDevices) return maxDevices === 1 ? 'This simulated 1-Wire master takes one 1-Wire device' : `A simulated 1-Wire master has room for ${maxDevices} devices`
  const slots = new Set<number>()
  const roms = new Set<string>()
  for (const d of devices) {
    const type = oneWireType(d.type)
    if (!type) return `Unknown 1-Wire device type ${d.type}`
    if (!Number.isInteger(d.slot) || d.slot < 0 || d.slot >= MAX_ONE_WIRE_DEVICES || slots.has(d.slot)) return `1-Wire device ${d.serial}: its place in the table (${d.slot}) is taken or does not exist`
    slots.add(d.slot)
    if (!Number.isInteger(d.channel) || d.channel < 0 || d.channel >= channels) return `1-Wire device ${d.serial}: this master has no line IO${d.channel}`
    if (!validSerial(d.serial)) return `"${d.serial}" is not a 1-Wire serial number (12 hex digits)`
    const rom = `${type.family}:${d.serial.toUpperCase()}`
    if (roms.has(rom)) return `Two 1-Wire devices share the serial number ${d.serial.toUpperCase()}`
    roms.add(rom)
  }
  return null
}
