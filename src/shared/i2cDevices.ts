import { I2cKind, NO_DELAYS, type BridgeDeviceStats, type BridgeInfo, type BridgeStats, type I2cTiming, type I2cTraceRecord } from './i2cBridge'
import type { FcLinkConfig } from './types'

/** `rw`, `ro`, or a mask of the bits the I2C master may change. */
export type RegisterAccess = 'rw' | 'ro' | number

export interface I2cRegisterDef {
  name: string
  offset: number
  /** Bytes; a multi-byte register is always read and written by the app as a whole. */
  size: number
  access: RegisterAccess
  /** Value after power-on, one number per byte. Missing bytes are 0. */
  reset?: number[]
  description?: string
}

/**
 * A kind of I2C device the bridge can pretend to be. A register-map device is described completely by this
 * definition (memory size, registers, timing); other kinds have their behaviour built into the bridge firmware.
 */
export interface I2cDeviceType {
  id: string
  name: string
  description: string
  icon: string
  kind: number
  /** 7-bit addresses the real part can be strapped to; the first one is the default. */
  addresses: number[]
  memSize: number
  regAddrBytes: 0 | 1 | 2
  autoIncrement: boolean
  /** Access of memory not covered by `registers`. */
  defaultAccess: RegisterAccess
  registers: I2cRegisterDef[]
  timing: I2cTiming
}

/** A device placed on the simulated bus. */
export interface I2cDeviceConfig {
  id: string
  type: string
  address: number
  online: boolean
  timing: I2cTiming
}

export const SSD1306_RAM_SIZE = 1024
export const SSD1306_STATE_OFFSET = 1024
export const SSD1306_MEM_SIZE = 1056

export const I2C_DEVICE_TYPES: I2cDeviceType[] = [
  {
    id: 'ssd1306',
    name: 'SSD1306 OLED 128×64',
    description: 'Monochrome OLED display controller. The bridge interprets its commands and keeps the display RAM; the app shows the picture.',
    icon: 'tv_displays',
    kind: I2cKind.SSD1306,
    addresses: [0x3c, 0x3d],
    memSize: SSD1306_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    // The SSD1306 never stretches the clock and is ready for the next transaction right away. After power-on the
    // datasheet asks for a reset pulse and stable VDD first, which takes a few milliseconds on real modules.
    timing: { ...NO_DELAYS }
  }
]

export const deviceType = (id: string): I2cDeviceType | undefined => I2C_DEVICE_TYPES.find((t) => t.id === id)

const accessMask = (access: RegisterAccess): number => (access === 'rw' ? 0xff : access === 'ro' ? 0x00 : access & 0xff)

/** Per-byte write mask for the I2C master, built from the register list. */
export function buildWriteMask(type: I2cDeviceType): Uint8Array {
  const mask = new Uint8Array(type.memSize).fill(accessMask(type.defaultAccess))
  for (const r of type.registers) {
    if (r.offset < 0 || r.offset + r.size > type.memSize) throw new Error(`${type.name}: register ${r.name} is outside of the device memory`)
    mask.fill(accessMask(r.access), r.offset, r.offset + r.size)
  }
  return mask
}

/** Memory contents after power-on, built from the register reset values. */
export function buildResetImage(type: I2cDeviceType): Uint8Array {
  const mem = new Uint8Array(type.memSize)
  for (const r of type.registers) {
    if (r.offset < 0 || r.offset + r.size > type.memSize) throw new Error(`${type.name}: register ${r.name} is outside of the device memory`)
    if (r.reset) mem.set(r.reset.slice(0, r.size), r.offset)
  }
  return mem
}

/** Runs of bytes that differ from `fill`, so only those have to be sent to the bridge. */
export function nonDefaultRuns(data: Uint8Array, fill: number, maxRun: number): { offset: number; bytes: Uint8Array }[] {
  const runs: { offset: number; bytes: Uint8Array }[] = []
  let i = 0
  while (i < data.length) {
    if (data[i] === fill) {
      i++
      continue
    }
    let end = i
    // A short gap is cheaper to send than a new frame.
    for (let j = i; j < data.length && j - i < maxRun; j++) {
      if (data[j] !== fill) end = j + 1
      else if (j - end >= 8) break
    }
    runs.push({ offset: i, bytes: data.slice(i, end) })
    i = end
  }
  return runs
}

let nextDeviceId = 1
export function newI2cDevice(type: I2cDeviceType, taken: number[]): I2cDeviceConfig {
  const address = type.addresses.find((a) => !taken.includes(a)) ?? type.addresses[0]
  return { id: `${Date.now().toString(36)}-${nextDeviceId++}`, type: type.id, address, online: true, timing: { ...type.timing } }
}

export const hexAddress = (address: number): string => `0x${address.toString(16).toUpperCase().padStart(2, '0')}`

/** Problems that would make the bridge refuse the device list. */
export function validateDevices(devices: I2cDeviceConfig[]): string | null {
  const seen = new Set<number>()
  for (const d of devices) {
    if (!deviceType(d.type)) return `Unknown device type ${d.type}`
    if (!Number.isInteger(d.address) || d.address < 0x08 || d.address > 0x77) return `${hexAddress(d.address)} is not a usable 7-bit I2C address (0x08-0x77)`
    if (seen.has(d.address)) return `Two devices share the address ${hexAddress(d.address)}`
    seen.add(d.address)
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// simulator service (main process <-> renderer)
// ---------------------------------------------------------------------------------------------------------------

export interface I2cSimSettings {
  /** Serial port of the ESP32, or TCP for the PC simulator of the bridge. */
  link: FcLinkConfig
  trace: boolean
}

export interface I2cDeviceStatus extends BridgeDeviceStats {
  id: string
}

export interface I2cSimStatus {
  running: boolean
  link: 'off' | 'connecting' | 'open' | 'reconnecting'
  /** Configured and simulating. False while the link is up but the bridge has not answered yet. */
  ready: boolean
  error: string | null
  bridge: BridgeInfo | null
  bus: Omit<BridgeStats, 'devices'> | null
  devices: I2cDeviceStatus[]
}

export const idleI2cStatus: I2cSimStatus = { running: false, link: 'off', ready: false, error: null, bridge: null, bus: null, devices: [] }

/** Consistent copy of the whole memory of one device. */
export interface I2cMemorySnapshot {
  id: string
  address: number
  seq: number
  data: Uint8Array
}

export type { I2cTraceRecord }
