import type { I2cDeviceConfig, I2cMemoryWrite } from './i2cDevices'
import { MAX_ONE_WIRE_DEVICES, oneWireParams, oneWireType, owRom, type OneWireDeviceConfig, type OneWireType } from './oneWire'

/**
 * Maxim DS2482-100 (one 1-Wire line) and DS2482-800 (eight lines): I2C to 1-Wire bridges, after their datasheets
 * (DS2482-100 19-4930 Rev 10, DS2482-800 19-4932 Rev 5).
 *
 * This device lives in the bridge firmware (kind DS2482, firmware 0.19): the flight controller asks for the result
 * of every 1-Wire command within a millisecond, and a ROM search depends bit by bit on the answer before, which the
 * app, some 50 ms behind, could not do. The firmware has the commands of the part (device reset 0xF0, set read
 * pointer 0xE1, write configuration 0xD2, channel select 0xC3, 1-Wire reset 0xB4, single bit 0x87, write byte 0xA5,
 * read byte 0x96, triplet 0x78), its registers (status, read data, configuration, channel selection), the time 1WB
 * stays set (a reset 1184 us, a slot 69.3 us; 146 and 10.5 us at overdrive speed), the bytes it does not
 * acknowledge (a command or code it does not know, a 1-Wire command while 1WB is set), and the 1-Wire devices on
 * its lines (see oneWire.ts). The app describes those devices to it and keeps what their next conversion gives.
 *
 * Simplified or not simulated: the active and the strong pullup do nothing on the simulated line (the SPU bit sets
 * and clears itself as in the datasheet), a parasite powered thermometer converts without a strong pullup, the
 * devices do not change speed (they answer at whatever speed the master uses), 1WB is not held by the bus for a
 * conversion, and the sleep mode of the DS2482-101 does not exist.
 *
 * Memory image, the same in firmware/src/device.h:
 */
export const DS2482_MEM_SIZE = 96 + MAX_ONE_WIRE_DEVICES * 40
export const DS2482 = {
  STATUS: 0,
  READ_DATA: 1,
  CONFIG: 2,
  CHANNEL: 3,
  POINTER: 4,
  /** From here three bytes of the app: number of lines, number of device records in use, lines shorted to ground. */
  CHANNELS: 5,
  SLAVES: 6,
  SHORTED: 7,
  RESETS: 8,
  SLOTS: 12,
  LAST_ROM: 16,
  LAST_FN: 17,
  SPU_ACTIVE: 18,
  /** One record per 1-Wire device. */
  SLAVE: 96,
  SLAVE_SIZE: 40
} as const

/** Fields of the record of a 1-Wire device. */
export const OWS = {
  FLAGS: 0,
  CHANNEL: 1,
  ROM: 2,
  PAD: 10,
  EEPROM: 19,
  NEXT: 22,
  WRITE_LEN: 26,
  CFG_MASK: 27,
  CFG_FIXED: 28,
  TEMP_SHIFT: 29,
  STATE: 30,
  EEPROM_MS: 31,
  CONV_US: 32,
  CONVERSIONS: 36
} as const

export const OWS_FLAG_PRESENT = 1
export const OWS_FLAG_PARASITE = 2
export const OWS_CONVERTING = 1
export const OWS_ALARM = 2
export const OWS_COPYING = 4

export const DS2482_STATUS = { BUSY: 0x01, PPD: 0x02, SD: 0x04, LL: 0x08, RST: 0x10, SBR: 0x20, TSB: 0x40, DIR: 0x80 } as const
export const DS2482_CONFIG = { APU: 0x01, SPU: 0x04, OVERDRIVE: 0x08 } as const

const same = (mem: Uint8Array, at: number, bytes: number[]): boolean => bytes.every((b, i) => mem[at + i] === b)
const u32 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]

/**
 * The app's part of a 1-Wire master with `channels` lines: the table of 1-Wire devices in the bridge follows the
 * list of the user. Nothing when the memory is already where it should be.
 *  - a device that is new in its place gets its whole record: ROM code, the scratchpad and EEPROM of power-on;
 *  - one that was off the line and is back starts like after power-on, with what its EEPROM holds;
 *  - for every device: on which line it is, whether it is there, and what its next conversion gives and how long
 *    it takes, for the temperature set by the user and the resolution the flight controller wrote;
 *  - last the number of records and the lines that are shorted, so the bridge never looks at half a record.
 * `paramsOf` gives the conditions of a 1-Wire device at this moment (they may follow a function in time).
 */
export function ds2482Behaviour(
  channels: number,
  mem: Uint8Array,
  device: I2cDeviceConfig | undefined,
  paramsOf: (type: OneWireType, device: OneWireDeviceConfig) => Record<string, number> = oneWireParams
): I2cMemoryWrite[] {
  const writes: I2cMemoryWrite[] = []
  const list: OneWireDeviceConfig[] = (device?.oneWire ?? []).filter((d) => oneWireType(d.type) && d.slot >= 0 && d.slot < MAX_ONE_WIRE_DEVICES)
  let count = 0
  for (let slot = 0; slot < MAX_ONE_WIRE_DEVICES; slot++) {
    const base = DS2482.SLAVE + slot * DS2482.SLAVE_SIZE
    const config = list.find((d) => d.slot === slot)
    if (!config) {
      // Nobody here (any more): off the line. The record stays, the bridge does not look at it.
      if (mem[base + OWS.FLAGS] & OWS_FLAG_PRESENT) writes.push({ offset: base + OWS.FLAGS, bytes: [0] })
      continue
    }
    count = slot + 1
    const type = oneWireType(config.type)!
    const params = paramsOf(type, config)
    const rom = owRom(type.family, config.serial)
    const flags = (config.connected ? OWS_FLAG_PRESENT : 0) | (config.parasite ? OWS_FLAG_PARASITE : 0)
    const head = [flags, Math.min(channels - 1, Math.max(0, config.channel))]
    const fixed = [type.writeLen, type.cfgMask, type.cfgFixed, type.tempShift]
    if (!same(mem, base + OWS.ROM, rom)) {
      const pad = type.powerOn(type.eeprom)
      const next = type.next(params, pad)
      writes.push({ offset: base, bytes: [...head, ...rom, ...pad, 0, ...type.eeprom, ...next.bytes, ...fixed, 0, type.eepromMs, ...u32(next.convUs), 0, 0, 0, 0] })
      continue
    }
    let pad = Array.from(mem.subarray(base + OWS.PAD, base + OWS.PAD + 8))
    if (config.connected && !(mem[base + OWS.FLAGS] & OWS_FLAG_PRESENT)) {
      // Plugged in again: power-on. Whatever it was doing is over, the scratchpad is back at its start.
      pad = type.powerOn(mem.subarray(base + OWS.EEPROM, base + OWS.EEPROM + 3))
      writes.push({ offset: base + OWS.PAD, bytes: pad })
      if (mem[base + OWS.STATE]) writes.push({ offset: base + OWS.STATE, bytes: [0] })
    }
    const next = type.next(params, pad)
    const result = [...next.bytes, ...fixed]
    if (!same(mem, base + OWS.NEXT, result)) writes.push({ offset: base + OWS.NEXT, bytes: result })
    const times = [type.eepromMs, ...u32(next.convUs)]
    if (!same(mem, base + OWS.EEPROM_MS, times)) writes.push({ offset: base + OWS.EEPROM_MS, bytes: times })
    if (!same(mem, base + OWS.FLAGS, head)) writes.push({ offset: base + OWS.FLAGS, bytes: head })
  }
  const header = [channels, count, (device?.oneWireShorted ?? 0) & ((1 << channels) - 1)]
  if (!same(mem, DS2482.CHANNELS, header)) writes.push({ offset: DS2482.CHANNELS, bytes: header })
  return writes
}

export interface Ds2482Slave {
  slot: number
  present: boolean
  parasite: boolean
  channel: number
  rom: number[]
  /** Nine bytes; the last one is the CRC of the last read. */
  scratchpad: number[]
  eeprom: number[]
  converting: boolean
  alarm: boolean
  copying: boolean
  conversions: number
}

export interface Ds2482State {
  status: number
  busy: boolean
  presence: boolean
  short: boolean
  lineHigh: boolean
  deviceReset: boolean
  readData: number
  config: number
  activePullup: boolean
  strongPullup: boolean
  overdrive: boolean
  channel: number
  /** The register a read returns: status, read data, channel selection or configuration. */
  pointer: 'status' | 'read data' | 'channel selection' | 'configuration'
  channels: number
  shorted: number
  resets: number
  slots: number
  lastRomCommand: number
  lastFunctionCommand: number
  slaves: Ds2482Slave[]
}

export function decodeDs2482(mem: Uint8Array): Ds2482State {
  const le32 = (at: number): number => (mem[at] | (mem[at + 1] << 8) | (mem[at + 2] << 16) | (mem[at + 3] << 24)) >>> 0
  const status = mem[DS2482.STATUS]
  const slaves: Ds2482Slave[] = []
  for (let slot = 0; slot < Math.min(MAX_ONE_WIRE_DEVICES, mem[DS2482.SLAVES]); slot++) {
    const base = DS2482.SLAVE + slot * DS2482.SLAVE_SIZE
    const state = mem[base + OWS.STATE]
    slaves.push({
      slot,
      present: (mem[base + OWS.FLAGS] & OWS_FLAG_PRESENT) !== 0,
      parasite: (mem[base + OWS.FLAGS] & OWS_FLAG_PARASITE) !== 0,
      channel: mem[base + OWS.CHANNEL],
      rom: Array.from(mem.subarray(base + OWS.ROM, base + OWS.ROM + 8)),
      scratchpad: Array.from(mem.subarray(base + OWS.PAD, base + OWS.PAD + 9)),
      eeprom: Array.from(mem.subarray(base + OWS.EEPROM, base + OWS.EEPROM + 3)),
      converting: (state & OWS_CONVERTING) !== 0,
      alarm: (state & OWS_ALARM) !== 0,
      copying: (state & OWS_COPYING) !== 0,
      conversions: mem[base + OWS.CONVERSIONS] | (mem[base + OWS.CONVERSIONS + 1] << 8)
    })
  }
  return {
    status,
    busy: (status & DS2482_STATUS.BUSY) !== 0,
    presence: (status & DS2482_STATUS.PPD) !== 0,
    short: (status & DS2482_STATUS.SD) !== 0,
    lineHigh: (status & DS2482_STATUS.LL) !== 0,
    deviceReset: (status & DS2482_STATUS.RST) !== 0,
    readData: mem[DS2482.READ_DATA],
    config: mem[DS2482.CONFIG],
    activePullup: (mem[DS2482.CONFIG] & DS2482_CONFIG.APU) !== 0,
    strongPullup: (mem[DS2482.CONFIG] & DS2482_CONFIG.SPU) !== 0,
    overdrive: (mem[DS2482.CONFIG] & DS2482_CONFIG.OVERDRIVE) !== 0,
    channel: mem[DS2482.CHANNEL] & 7,
    pointer: (['status', 'read data', 'channel selection', 'configuration'] as const)[mem[DS2482.POINTER] & 3],
    channels: mem[DS2482.CHANNELS],
    shorted: mem[DS2482.SHORTED],
    resets: le32(DS2482.RESETS),
    slots: le32(DS2482.SLOTS),
    lastRomCommand: mem[DS2482.LAST_ROM],
    lastFunctionCommand: mem[DS2482.LAST_FN],
    slaves
  }
}

const hex = (b: number): string => `0x${b.toString(16).toUpperCase().padStart(2, '0')}`
const ROM_COMMANDS: Record<number, string> = { 0xf0: 'search ROM', 0xec: 'alarm search', 0x33: 'read ROM', 0x55: 'match ROM', 0xcc: 'skip ROM' }
const FUNCTION_COMMANDS: Record<number, string> = { 0x44: 'Convert T', 0xbe: 'read scratchpad', 0x4e: 'write scratchpad', 0x48: 'copy scratchpad', 0xb8: 'recall EEPROM', 0xb4: 'read power supply' }

/** What the flight controller has done to the 1-Wire master, in words. */
export function describeDs2482(mem: Uint8Array): [string, string][] {
  const s = decodeDs2482(mem)
  const bits = [s.deviceReset && 'RST: reset, not configured since', s.presence && 'PPD: a device answered the last reset', s.short && 'SD: the line was shorted at the last reset', !s.lineHigh && 'LL: the line is low'].filter(Boolean)
  const command = (code: number, names: Record<number, string>): string => (code ? `${hex(code)} ${names[code] ?? '(nobody knows it)'}` : 'none yet')
  return [
    ['Status', `${hex(s.status)}${bits.length ? ` · ${bits.join(' · ')}` : ''}`],
    ['Configuration', `${hex(s.config)} · active pullup ${s.activePullup ? 'on' : 'off'} · strong pullup ${s.strongPullup ? 'on' : 'off'} · ${s.overdrive ? 'overdrive' : 'standard'} speed`],
    ...(s.channels > 1 ? ([['Selected line', `IO${s.channel}`]] as [string, string][]) : []),
    ['A read returns', `the ${s.pointer} register`],
    ['1-Wire resets', String(s.resets)],
    ['1-Wire time slots', String(s.slots)],
    ['Last ROM command', command(s.lastRomCommand, ROM_COMMANDS)],
    ['Last function command', command(s.lastFunctionCommand, FUNCTION_COMMANDS)]
  ]
}
