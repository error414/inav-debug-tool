import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { BRIDGE_DEFAULT_BAUD, I2C_HOLD_LINES, MAX_DELAY_US, MAX_FAULT_OF, MAX_SDA_DELAY_NS, type BridgeHold, type I2cTiming } from '@shared/i2cBridge'
import { deviceFaults, deviceType, deviceTypesByGroup, hexAddress, I2C_DEVICE_TYPES, newI2cDevice, validFaultRate, type I2cDeviceConfig, type I2cDeviceType, type I2cSimSettings } from '@shared/i2cDevices'
import { decodeDs2482 } from '@shared/ds2482'
import { ONE_WIRE_TYPES, newOneWireDevice, oneWireParams, oneWireType, owRom, owRomText, validSerial, type OneWireDeviceConfig } from '@shared/oneWire'
import type { I2cSimulator } from './i2cSim'

/**
 * The I2C device simulator for callers without the window: scripts and AI agents, through the MCP server.
 * It drives the same I2cSimulator the window does, so the device models behave exactly as they do there, and
 * what is changed here shows in the window.
 */

const TIMING_KEYS = ['addrStretchUs', 'writeStretchUs', 'readStretchUs', 'busyAfterWriteUs', 'powerOnUs', 'sdaDelayNs'] as const
const TIMING_ARGS: Record<string, (typeof TIMING_KEYS)[number]> = {
  addr_stretch_us: 'addrStretchUs',
  write_stretch_us: 'writeStretchUs',
  read_stretch_us: 'readStretchUs',
  busy_after_write_us: 'busyAfterWriteUs',
  power_on_us: 'powerOnUs',
  sda_delay_ns: 'sdaDelayNs'
}
const timingOut = (t: I2cTiming): Record<string, number> => Object.fromEntries(Object.entries(TIMING_ARGS).map(([arg, key]) => [arg, t[key]]))

export type DeviceRef = string | number

export interface ConnectArgs {
  serial_port?: string
  baud_rate?: number
  tcp_host?: string
  tcp_port?: number
  trace?: boolean
  listen_only?: boolean
}

export interface DeviceArgs {
  online?: boolean
  timing?: Record<string, number>
  params?: Record<string, number>
  no_answer?: { count: number; of: number }
  one_wire?: OneWireArg[]
  one_wire_shorted?: number[]
}

/** A 1-Wire device on a line of a 1-Wire master. */
export interface OneWireArg {
  type?: string
  channel?: number
  serial?: string
  connected?: boolean
  parasite?: boolean
  params?: Record<string, number>
}

const hex = (bytes: ArrayLike<number>): string => Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
const ms = (us: number): number => Math.round(us) / 1000

function parseAddress(ref: DeviceRef): number | null {
  if (typeof ref === 'number') return Number.isInteger(ref) ? ref : null
  const text = ref.trim()
  return /^(0x[0-9a-f]+|\d+)$/i.test(text) ? Number(text) : null
}

function holdOut(hold: BridgeHold | null): unknown {
  if (!hold) return null
  return {
    state: { idle: 'idle', waitingForBus: 'waiting_for_idle_bus', waitingForDevice: 'waiting_for_device', active: 'active' }[hold.state],
    lines: hold.lines,
    sda_level: hold.sdaHigh === null ? null : hold.sdaHigh ? 'high' : 'low',
    scl_level: hold.sclHigh === null ? null : hold.sclHigh ? 'high' : 'low',
    holds_begun: hold.count,
    ...(hold.state === 'active' ? { held_for_ms: ms(hold.durationUs) } : { last_hold_ms: hold.count ? ms(hold.durationUs) : null }),
    scl_pulses_by_master: hold.sclPulses,
    sda_falling_edges_by_master: hold.sdaFalls
  }
}

export class I2cRemote {
  constructor(private i2c: I2cSimulator) {}

  deviceTypes(): unknown {
    return deviceTypesByGroup().flatMap((g) => g.types).map((t) => ({
      type: t.id,
      group: t.group,
      name: t.name,
      description: t.description,
      addresses: t.addresses.map(hexAddress),
      default_timing: timingOut(t.timing),
      params: (t.params ?? []).map((p) => ({ key: p.key, label: p.label, unit: p.unit, min: p.min, max: p.max, initial: p.initial })),
      ...(t.oneWire
        ? {
            one_wire_lines: t.oneWire.channels,
            one_wire_max_devices: t.oneWire.maxDevices,
            one_wire_device_types: ONE_WIRE_TYPES.map((o) => ({ type: o.id, name: o.name, description: o.description, family_code: `0x${o.family.toString(16).toUpperCase()}`, params: o.params.map((p) => ({ key: p.key, label: p.label, unit: p.unit, min: p.min, max: p.max, initial: p.initial })) }))
          }
        : {})
    }))
  }

  status(): unknown {
    const s = this.i2c.status()
    const settings = this.i2c.currentSettings()
    const live = new Map(s.devices.map((d) => [d.id, d]))
    return {
      running: s.running,
      link: s.link,
      ready: s.ready,
      error: s.error,
      connection: s.running && settings ? settings.link : null,
      bridge: s.bridge ? { firmware: s.bridge.firmware, hardware: s.bridge.chip === 1 ? 'ESP32' : 'PC simulator of the bridge', sda_pin: s.bridge.sdaPin, scl_pin: s.bridge.sclPin, baud: s.bridge.baud, max_devices: s.bridge.maxDevices } : null,
      recording_bus_log: s.bus?.traceOn ?? false,
      listen_only: s.bus?.listenOnly ?? false,
      bus: s.bus ? { starts: s.bus.starts, addresses_nobody_answered: s.bus.addrNacks, stalled_transactions: s.bus.timeouts, dropped_log_entries: s.bus.traceDropped, bridge_uptime_ms: s.bus.uptimeMs } : null,
      line_hold: s.bridge && s.bridge.firmwareMinor < 14 ? 'needs bridge firmware 0.14' : holdOut(s.hold),
      bus_log_last_id: this.i2c.lastLogId(),
      devices: this.i2c.devices().map((d) => {
        const stats = live.get(d.id)
        return {
          address: hexAddress(d.address),
          type: d.type,
          online: d.online,
          timing: timingOut(d.timing),
          params: d.params ?? {},
          ...(d.generators && Object.keys(d.generators).length ? { generators: d.generators } : {}),
          no_answer: deviceFaults(d).noAnswer,
          ...(deviceType(d.type)?.oneWire ? { one_wire: this.oneWireOut(d), one_wire_shorted: Array.from({ length: 8 }, (_, n) => n).filter((n) => (d.oneWireShorted ?? 0) & (1 << n)) } : {}),
          on_the_bus: !!stats,
          stats: stats ? { transactions: stats.transactions, bytes_written: stats.bytesWritten, bytes_read: stats.bytesRead, busy_nacks: stats.busyNacks, fault_nacks: stats.faultNacks, measuring: stats.measuring, measurement_triggers_while_measuring: stats.measureOverlaps, memory_generation: stats.seq } : null
        }
      })
    }
  }

  async connect(args: ConnectArgs): Promise<unknown> {
    const tcp = args.tcp_port !== undefined || args.tcp_host !== undefined
    if (tcp === !!args.serial_port) throw new Error('Give either serial_port (the ESP32) or tcp_port (the PC simulator of the bridge, firmware/host/tcp-bridge.mjs serves it on 5770)')
    const link: I2cSimSettings['link'] = tcp ? { kind: 'tcp', host: args.tcp_host ?? '127.0.0.1', port: args.tcp_port ?? 5770 } : { kind: 'serial', path: args.serial_port!, baudRate: args.baud_rate ?? BRIDGE_DEFAULT_BAUD }
    const now = this.i2c.status()
    const current = this.i2c.currentSettings()
    if (now.running && current) {
      if (JSON.stringify(current.link) !== JSON.stringify(link)) throw new Error(`The simulator is already running on ${JSON.stringify(current.link)}. Use i2c_disconnect first.`)
      await this.i2c.whenReady(15000)
      if (args.trace !== undefined) this.i2c.setTrace(args.trace)
      return { note: 'The simulator was already connected to this bridge; its devices were kept.', ...(this.status() as object) }
    }
    this.i2c.start({ link, trace: args.trace ?? true, listenOnly: args.listen_only ?? false }, this.i2c.devices())
    try {
      await this.i2c.whenReady(15000)
    } catch (e) {
      // Not left retrying in the background: the caller decides what to try next.
      this.i2c.stop()
      throw e
    }
    return this.status()
  }

  disconnect(): unknown {
    this.i2c.stop()
    return this.status()
  }

  private find(ref: DeviceRef): I2cDeviceConfig {
    const devices = this.i2c.devices()
    const address = parseAddress(ref)
    const found = devices.find((d) => (address !== null ? d.address === address : d.id === ref || d.type === ref))
    if (!found) throw new Error(`No simulated device ${typeof ref === 'number' ? hexAddress(ref) : ref}. Devices: ${devices.map((d) => `${hexAddress(d.address)} ${d.type}`).join(', ') || 'none'}`)
    return found
  }

  /** The 1-Wire devices of a master, with what they hold in the bridge right now. */
  private oneWireOut(d: I2cDeviceConfig): unknown[] {
    const memory = this.i2c.memory().find((m) => m.id === d.id)
    const state = memory ? decodeDs2482(memory.data) : null
    return (d.oneWire ?? []).map((o) => {
      const type = oneWireType(o.type)
      const rom = type ? owRom(type.family, o.serial) : []
      const live = state?.slaves.find((s) => s.slot === o.slot && s.rom.every((b, i) => b === rom[i]))
      return {
        type: o.type,
        channel: o.channel,
        serial: o.serial,
        rom: owRomText(rom),
        connected: o.connected,
        parasite: o.parasite,
        params: type ? oneWireParams(type, o) : o.params,
        ...(o.generators && Object.keys(o.generators).length ? { generators: o.generators } : {}),
        ...(live && type ? { scratchpad: hex(live.scratchpad.slice(0, 8)), scratchpad_temperature: type.temperature(live.scratchpad), converting: live.converting, alarm: live.alarm, conversions: live.conversions } : {})
      }
    })
  }

  /** The 1-Wire devices a tool call asks for. One that is already there (same type and serial number) stays the device it is. */
  private oneWire(master: I2cDeviceConfig, type: I2cDeviceType, args: OneWireArg[]): OneWireDeviceConfig[] {
    const channels = type.oneWire!.channels
    const max = type.oneWire!.maxDevices
    const room = max === 1 ? `The simulated ${type.name} takes one 1-Wire device` : `A simulated 1-Wire master has room for ${max} devices`
    if (args.length > max) throw new Error(room)
    const old = master.oneWire ?? []
    const kept = args.map((a) => old.find((o) => o.type === (a.type ?? ONE_WIRE_TYPES[0].id) && a.serial !== undefined && o.serial.toUpperCase() === a.serial.toUpperCase()))
    const out: OneWireDeviceConfig[] = kept.filter((o): o is OneWireDeviceConfig => !!o).map((o) => structuredClone(o))
    args.forEach((a, i) => {
      const owType = oneWireType(a.type ?? ONE_WIRE_TYPES[0].id)
      if (!owType) throw new Error(`Unknown 1-Wire device type "${a.type}". Types: ${ONE_WIRE_TYPES.map((t) => t.id).join(', ')}`)
      const channel = a.channel ?? kept[i]?.channel ?? 0
      if (!Number.isInteger(channel) || channel < 0 || channel >= channels) throw new Error(`${type.name} has ${channels === 1 ? 'one 1-Wire line, channel 0' : `the 1-Wire lines 0 to ${channels - 1}`}`)
      if (a.serial !== undefined && !validSerial(a.serial)) throw new Error(`"${a.serial}" is not a 1-Wire serial number: 48 bits as 12 hex digits`)
      let device = kept[i] ? out.find((o) => o.id === kept[i]!.id)! : newOneWireDevice(owType, out, channel)
      if (!device) throw new Error(room)
      if (!kept[i]) out.push(device)
      else device = Object.assign(device, { channel })
      if (a.serial !== undefined) device.serial = a.serial.toUpperCase()
      if (a.connected !== undefined) device.connected = a.connected
      if (a.parasite !== undefined) device.parasite = a.parasite
      for (const [key, value] of Object.entries(a.params ?? {})) {
        const def = owType.params.find((p) => p.key === key)
        if (!def) throw new Error(`${owType.name} has no parameter "${key}". Parameters: ${owType.params.map((p) => `${p.key} (${p.min} to ${p.max} ${p.unit})`).join(', ')}`)
        if (!Number.isFinite(value) || value < def.min || value > def.max) throw new Error(`${key} must be ${def.min} to ${def.max} ${def.unit}`)
        device.params = { ...device.params, [key]: value }
        // A fixed value replaces a function that was moving the parameter.
        if (device.generators) delete device.generators[key]
      }
    })
    if (new Set(out.map((o) => `${o.type}:${o.serial}`)).size !== out.length) throw new Error('Two 1-Wire devices share a serial number')
    return out
  }

  /** Applies the optional settings of a tool call to a device, checking each against what the type allows. */
  private configure(device: I2cDeviceConfig, type: I2cDeviceType, args: DeviceArgs): I2cDeviceConfig {
    const next = structuredClone(device)
    if (args.online !== undefined) next.online = args.online
    for (const [arg, value] of Object.entries(args.timing ?? {})) {
      const key = TIMING_ARGS[arg]
      if (!key) throw new Error(`Unknown timing field "${arg}". Fields: ${Object.keys(TIMING_ARGS).join(', ')}`)
      const max = key === 'sdaDelayNs' ? MAX_SDA_DELAY_NS : MAX_DELAY_US
      if (!Number.isFinite(value) || value < 0 || value > max) throw new Error(`${arg} must be 0 to ${max}`)
      next.timing[key] = Math.round(value)
    }
    for (const [key, value] of Object.entries(args.params ?? {})) {
      const def = (type.params ?? []).find((p) => p.key === key)
      if (!def) throw new Error(`${type.name} has no parameter "${key}". Parameters: ${(type.params ?? []).map((p) => `${p.key} (${p.min} to ${p.max} ${p.unit})`).join(', ') || 'none'}`)
      if (!Number.isFinite(value) || value < def.min || value > def.max) throw new Error(`${key} must be ${def.min} to ${def.max} ${def.unit}`)
      next.params = { ...next.params, [key]: value }
      // A fixed value replaces a function that was moving the parameter.
      if (next.generators) delete next.generators[key]
    }
    if (args.no_answer) {
      if (!validFaultRate(args.no_answer)) throw new Error(`no_answer: count out of "of", with 0 <= count <= of <= ${MAX_FAULT_OF}; count 0 switches the fault off`)
      next.faults = { ...next.faults, noAnswer: { ...args.no_answer } }
    }
    if (args.one_wire !== undefined || args.one_wire_shorted !== undefined) {
      if (!type.oneWire) throw new Error(`${type.name} is not a 1-Wire master: only ${I2C_DEVICE_TYPES.filter((t) => t.oneWire).map((t) => t.id).join(', ')} take 1-Wire devices`)
      if (args.one_wire) next.oneWire = this.oneWire(next, type, args.one_wire)
      if (args.one_wire_shorted) {
        if (args.one_wire_shorted.some((n) => !Number.isInteger(n) || n < 0 || n >= type.oneWire!.channels)) throw new Error(`one_wire_shorted: line numbers, 0 to ${type.oneWire.channels - 1}`)
        next.oneWireShorted = args.one_wire_shorted.reduce((mask, n) => mask | (1 << n), 0)
      }
    }
    return next
  }

  async addDevice(args: DeviceArgs & { type: string; address?: DeviceRef }): Promise<unknown> {
    const type = deviceType(args.type)
    if (!type) throw new Error(`Unknown device type "${args.type}". Types: ${I2C_DEVICE_TYPES.map((t) => t.id).join(', ')}`)
    const devices = this.i2c.devices()
    let device = newI2cDevice(type, devices.map((d) => d.address))
    if (args.address !== undefined) {
      const address = parseAddress(args.address)
      if (address === null) throw new Error(`"${args.address}" is not an I2C address`)
      device.address = address
    }
    device = this.configure(device, type, args)
    await this.i2c.applyDevices([...devices, device])
    return this.deviceReport(device.id)
  }

  async removeDevice(args: { device: DeviceRef }): Promise<unknown> {
    const device = this.find(args.device)
    await this.i2c.applyDevices(this.i2c.devices().filter((d) => d.id !== device.id))
    return { removed: hexAddress(device.address), devices_left: this.i2c.devices().map((d) => `${hexAddress(d.address)} ${d.type}`) }
  }

  async setDevice(args: DeviceArgs & { device: DeviceRef }): Promise<unknown> {
    const device = this.find(args.device)
    const next = this.configure(device, deviceType(device.type)!, args)
    await this.i2c.applyDevices(this.i2c.devices().map((d) => (d.id === device.id ? next : d)))
    return this.deviceReport(device.id)
  }

  private deviceReport(id: string): unknown {
    const all = this.status() as { ready: boolean; error: string | null; devices: unknown[] }
    const index = this.i2c.devices().findIndex((d) => d.id === id)
    return { device: all.devices[index], simulator_ready: all.ready, ...(all.ready ? {} : { note: 'The simulator is not connected: the device goes on the bus with i2c_connect.' }), ...(all.error ? { error: all.error } : {}) }
  }

  async holdLines(args: { lines: (typeof I2C_HOLD_LINES)[number]; duration_ms?: number; after_device?: DeviceRef }): Promise<unknown> {
    const after = args.after_device === undefined ? undefined : this.find(args.after_device).id
    const s = await this.i2c.holdLines(args.lines, args.duration_ms === undefined ? 0 : Math.round(args.duration_ms * 1000), after)
    return { line_hold: holdOut(s.hold), ...(args.duration_ms === undefined ? { note: 'Held until i2c_release_lines.' } : {}) }
  }

  async releaseLines(): Promise<unknown> {
    return { line_hold: holdOut((await this.i2c.releaseHold()).hold) }
  }

  setRecording(on: boolean): unknown {
    this.i2c.setTrace(on)
    return { recording_bus_log: on, bus_log_last_id: this.i2c.lastLogId() }
  }

  busLog(args: { after_id?: number; limit?: number; device?: DeviceRef }): unknown {
    const limit = Math.max(1, Math.min(2000, args.limit ?? 200))
    let address: number | null = null
    if (args.device !== undefined) {
      address = parseAddress(args.device)
      if (address === null) address = this.find(args.device).address
    }
    const { entries } = this.i2c.busLog(args.after_id ?? 0, Number.MAX_SAFE_INTEGER)
    // Line holds belong to the whole bus, so they stay in the log of one device.
    const wanted = address === null ? entries : entries.filter((e) => e.record.hold || e.record.address === address)
    const shown = wanted.slice(0, limit)
    const s = this.i2c.status()
    return {
      recording: s.bus?.traceOn ?? false,
      ...(s.ready && !s.bus?.traceOn ? { note: 'Recording is off, the log does not grow: use i2c_set_recording.' } : {}),
      dropped_entries: s.bus?.traceDropped ?? 0,
      records: shown.map(({ record: r, wallMs }) => {
        const head = { id: r.id, time: new Date(wallMs).toISOString(), bridge_ms: ms(r.timeUs) }
        if (r.hold) return { ...head, event: r.hold.begin ? 'line_hold_begins' : 'line_hold_ends', lines: r.hold.lines, ...(r.hold.durationUs !== undefined ? { held_for_ms: ms(r.hold.durationUs) } : {}) }
        return {
          ...head,
          address: hexAddress(r.address),
          direction: r.read ? 'read' : 'write',
          answered: r.acked,
          ...(r.foreign ? { answered_by_other_device: true } : {}),
          bytes: hex(r.bytes),
          ...(!r.read && r.acked && r.lastNacked ? { last_byte_refused: true } : {}),
          end: r.end === 'restart' ? 'repeated_start' : r.end === 'timeout' ? 'bus_stalled' : r.end
        }
      }),
      // Pass this as after_id to get what comes next.
      last_id: shown.length < wanted.length ? shown[shown.length - 1].record.id : this.i2c.lastLogId(),
      more: shown.length < wanted.length
    }
  }

  readMemory(args: { device: DeviceRef; offset?: number; length?: number }): unknown {
    const device = this.find(args.device)
    const type = deviceType(device.type)!
    const snapshot = this.i2c.memory().find((m) => m.id === device.id)
    if (!snapshot) throw new Error('The memory of the device has not been read from the bridge (yet). Is the simulator connected?')
    const offset = args.offset ?? 0
    const length = Math.min(args.length ?? 256, snapshot.data.length - offset)
    if (!Number.isInteger(offset) || offset < 0 || length <= 0) throw new Error(`offset must be 0 to ${snapshot.data.length - 1}`)
    const registers = type.registers.filter((r) => r.offset >= offset && r.offset + r.size <= offset + length).map((r) => ({ name: r.name, offset: r.offset, value: hex(snapshot.data.subarray(r.offset, r.offset + r.size)) }))
    return { address: hexAddress(device.address), type: device.type, memory_generation: snapshot.seq, memory_size: snapshot.data.length, offset, bytes: hex(snapshot.data.subarray(offset, offset + length)), ...(registers.length ? { registers } : {}) }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------------------------------------------

export const I2C_INSTRUCTIONS = `I2C device simulator mode (tools i2c_*): an ESP32 "bridge" wired to the I2C bus of the flight controller pretends to be I2C devices (sensors, displays).
Typical flow: i2c_list_device_types, i2c_connect (serial port of the ESP32, or tcp_port of the PC simulator of the bridge), i2c_add_device,
then i2c_status for the counters and i2c_get_bus_log for what the flight controller said on the bus (pass last_id back as after_id).
1-Wire: add a ds2482_100 or ds2482_800 with one_wire (the thermometers on its lines); i2c_status shows what each of them holds.
Faults to test a driver with: i2c_set_device (clock stretching and busy times in timing, no_answer), i2c_hold_lines (SDA / SCL stuck low between transactions).
The device list is the one the window of the app shows; changes made here appear there. A serial port can be open in one program only.`

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
type Guard = <A>(fn: (args: A) => Promise<ToolResult> | ToolResult) => (args: A) => Promise<ToolResult>

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] })

const deviceRef = z.union([z.string(), z.number().int()]).describe('A simulated device: its I2C address (13, "0x0D") or, when there is only one of the kind, its type id ("qmc5883l")')
const timingSchema = z
  .record(z.string(), z.number())
  .describe(`Timing fields to change, the others keep their value: ${Object.keys(TIMING_ARGS).join(', ')}. Microseconds, 0 to 10000000 (sda_delay_ns: nanoseconds, up to 100000). addr_stretch_us holds SCL low before the address is acknowledged: a transfer that stops making progress.`)
const paramsSchema = z.record(z.string(), z.number()).describe('Conditions the device measures, by key from i2c_list_device_types, e.g. {"fieldX": 25.5}')
const oneWireSchema = z
  .array(
    z.object({
      type: z.string().optional().describe(`1-Wire device type: ${ONE_WIRE_TYPES.map((t) => t.id).join(', ')} (default ${ONE_WIRE_TYPES[0].id})`),
      channel: z.number().int().optional().describe('The 1-Wire line of the master: 0, or 0-7 on a DS2482-800 (default 0)'),
      serial: z.string().optional().describe('48-bit serial number as 12 hex digits; the ROM code is family code + serial + CRC. Default: a random one.'),
      connected: z.boolean().optional().describe('false: off the line (default true)'),
      parasite: z.boolean().optional().describe('Parasite powered (default false)'),
      params: z.record(z.string(), z.number()).optional().describe('What it measures, e.g. {"temperature": 23.5}')
    })
  )
  .describe('For a 1-Wire master (ds2482_100, ds2482_800): the complete list of 1-Wire devices on its lines; it replaces the list before. A device given with the serial number it already has stays as it is (scratchpad, EEPROM) and only what is given changes.')
const oneWireShortedSchema = z.array(z.number().int()).describe('For a 1-Wire master: the lines shorted to ground, e.g. [0]; [] for none')
const noAnswerSchema = z.object({ count: z.number().int(), of: z.number().int() }).describe('"No answer" fault: the address is not acknowledged at random, count times out of "of". count 0 switches it off, count = of makes it permanent.')

export function registerI2cReadTools(server: McpServer, remote: I2cRemote, guard: Guard): void {
  server.registerTool(
    'i2c_list_device_types',
    { title: 'I2C device types', description: 'The kinds of I2C device the simulator can put on the bus, group by group (display, baro, mag, airspeed, rangefinder, temperature, io, onewire), with their addresses, default timing and the parameters (measured conditions) that can be set.', inputSchema: {}, annotations: { readOnlyHint: true } },
    guard(() => ok(remote.deviceTypes()))
  )
  server.registerTool(
    'i2c_status',
    {
      title: 'I2C simulator status',
      description: 'Connection to the bridge and its firmware version, counters of the bus (starts, unanswered addresses, stalled transactions), the line hold with the levels of SDA and SCL, and every simulated device with its settings and counters.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    guard(() => ok(remote.status()))
  )
  server.registerTool(
    'i2c_get_bus_log',
    {
      title: 'I2C bus log',
      description:
        'Transactions the bridge saw on the bus, oldest first, with timestamps: address, direction, bytes, whether anybody answered; also where a line hold began and ended. Pass the returned last_id as after_id to read on from there. Recording must be on (i2c_connect switches it on).',
      inputSchema: {
        after_id: z.number().int().optional().describe('Only records after this id. Default: from the oldest record kept.'),
        limit: z.number().int().optional().describe('At most this many records (default 200, up to 2000)'),
        device: deviceRef.optional().describe('Only this address (line holds are always included). An address nobody simulates works too.')
      },
      annotations: { readOnlyHint: true }
    },
    guard((args: { after_id?: number; limit?: number; device?: DeviceRef }) => ok(remote.busLog(args)))
  )
  server.registerTool(
    'i2c_read_memory',
    {
      title: 'Memory of a simulated I2C device',
      description: 'The registers of a simulated device as the bridge has them now, including what the flight controller wrote. Hex bytes, and the named registers inside the range.',
      inputSchema: { device: deviceRef, offset: z.number().int().optional().describe('First byte (default 0)'), length: z.number().int().optional().describe('Bytes (default 256)') },
      annotations: { readOnlyHint: true }
    },
    guard((args: { device: DeviceRef; offset?: number; length?: number }) => ok(remote.readMemory(args)))
  )
}

export function registerI2cWriteTools(server: McpServer, remote: I2cRemote, guard: Guard): void {
  server.registerTool(
    'i2c_connect',
    {
      title: 'Connect the I2C simulator to a bridge',
      description:
        'Starts the I2C device simulator on a bridge: the ESP32 on a serial port (see list_serial_ports), or the PC simulator of the bridge over TCP. Returns the status with the firmware version of the bridge. The devices added before stay and go on the bus. Fails with the reason when the bridge does not answer or the serial port is open in another program.',
      inputSchema: {
        serial_port: z.string().optional().describe('Serial port of the ESP32, e.g. "COM5" or "/dev/ttyUSB0"'),
        baud_rate: z.number().int().optional().describe('Default 921600 (BRIDGE_BAUD of the firmware)'),
        tcp_port: z.number().int().optional().describe('TCP port of the PC simulator of the bridge (tcp-bridge.mjs: 5770)'),
        tcp_host: z.string().optional().describe('Default 127.0.0.1'),
        trace: z.boolean().optional().describe('Record the bus log (default true)'),
        listen_only: z.boolean().optional().describe('The bridge answers nothing and only watches the real devices on the bus (default false)')
      }
    },
    guard(async (args: ConnectArgs) => ok(await remote.connect(args)))
  )
  server.registerTool(
    'i2c_disconnect',
    { title: 'Stop the I2C simulator', description: 'Takes the simulated devices off the bus, releases a held line and closes the port. The device list is kept.', inputSchema: {} },
    guard(() => ok(remote.disconnect()))
  )
  server.registerTool(
    'i2c_add_device',
    {
      title: 'Add a simulated I2C device',
      description: 'Puts a device of a type from i2c_list_device_types on the bus, with the default timing and parameters of the type unless given.',
      inputSchema: {
        type: z.string().describe('Type id, e.g. "qmc5883l"'),
        address: z.union([z.string(), z.number().int()]).optional().describe('7-bit I2C address (13, "0x0D"). Default: the first address of the type that is free.'),
        online: z.boolean().optional().describe('false: configured but not answering (default true)'),
        timing: timingSchema.optional(),
        params: paramsSchema.optional(),
        no_answer: noAnswerSchema.optional(),
        one_wire: oneWireSchema.optional(),
        one_wire_shorted: oneWireShortedSchema.optional()
      }
    },
    guard(async (args: DeviceArgs & { type: string; address?: DeviceRef }) => ok(await remote.addDevice(args)))
  )
  server.registerTool(
    'i2c_remove_device',
    { title: 'Remove a simulated I2C device', description: 'Takes a device off the bus and out of the device list.', inputSchema: { device: deviceRef } },
    guard(async (args: { device: DeviceRef }) => ok(await remote.removeDevice(args)))
  )
  server.registerTool(
    'i2c_set_device',
    {
      title: 'Change a simulated I2C device',
      description:
        'Changes a device while it runs: online / offline, timing (clock stretching, busy time), parameters (what it measures) and the rate of the "no answer" fault. Only what is given changes. Offline is the device unplugged from the bus, not switched off: its address is not acknowledged, its registers stay and a measurement goes on (bridge firmware 0.17; older firmware stops the measurement). A timing change waits for the end of the transaction in progress, also one that is being stretched.',
      inputSchema: { device: deviceRef, online: z.boolean().optional(), timing: timingSchema.optional(), params: paramsSchema.optional(), no_answer: noAnswerSchema.optional(), one_wire: oneWireSchema.optional(), one_wire_shorted: oneWireShortedSchema.optional() }
    },
    guard(async (args: DeviceArgs & { device: DeviceRef }) => ok(await remote.setDevice(args)))
  )
  server.registerTool(
    'i2c_hold_lines',
    {
      title: 'Hold I2C bus lines low',
      description:
        'Bus fault: the bridge pulls SDA, SCL or both low while no transaction is running, like a device that hangs, and keeps them low whatever the master does. It begins as soon as the bus is idle (after the STOP of a transaction in progress). The flight controller sees a busy bus; i2c_status then shows the clock pulses it makes to free it. Needs bridge firmware 0.14.',
      inputSchema: {
        lines: z.enum(['sda', 'scl', 'both']),
        duration_ms: z.number().optional().describe('1 to 10000 ms. Omit to hold until i2c_release_lines.'),
        after_device: deviceRef.optional().describe('Begin right after the next transaction this simulated device answers, instead of at once')
      }
    },
    guard(async (args: { lines: (typeof I2C_HOLD_LINES)[number]; duration_ms?: number; after_device?: DeviceRef }) => ok(await remote.holdLines(args)))
  )
  server.registerTool(
    'i2c_release_lines',
    { title: 'Release held I2C bus lines', description: 'Ends the line hold, or takes back one that has not begun. Returns how long it lasted and what the master did meanwhile.', inputSchema: {} },
    guard(async () => ok(await remote.releaseLines()))
  )
  server.registerTool(
    'i2c_set_recording',
    { title: 'Record the I2C bus log', description: 'Switches the recording of bus transactions on or off while the simulator runs.', inputSchema: { on: z.boolean() } },
    guard((args: { on: boolean }) => ok(remote.setRecording(args.on)))
  )
}
