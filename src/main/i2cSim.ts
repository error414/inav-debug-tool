import { BRIDGE_PROTOCOL_VERSION, BridgeClient, BridgeError, Cmd, decodeHold, encodeDeviceAdd, encodeFault, encodeFrame, encodeHold, encodeMeasure, encodePaging, encodeReadClear, encodeRegWidth, encodeSetTiming, encodeWriteClear, HOLD_RELEASE, I2cFault, I2cKind, MAX_DELAY_US, MemSpace, MIN_HOLD_US, Status, statusText, TraceDecoder, type BridgeHold, type BridgeInfo, type BridgeStats, type I2cHoldLines, type I2cTraceRecord } from '@shared/i2cBridge'
import {
  buildResetImage,
  buildWriteMask,
  deviceFaults,
  deviceParamsAt,
  deviceType,
  hasGenerators,
  idleI2cStatus,
  nonDefaultRuns,
  validateDevices,
  type I2cDeviceConfig,
  type I2cMemorySnapshot,
  type I2cSimSettings,
  type I2cSimStatus
} from '@shared/i2cDevices'
import { connectLink, type Link } from './link'

const RECONNECT_MS = 700
const POLL_MS = 40
/** A dev board resets when its port is opened and needs a moment to boot. */
const HELLO_ATTEMPTS = 25
const TRACE_FLUSH_MS = 100

const FAULTS_NEED_FIRMWARE = (firmware: string): string => `Simulated faults need bridge firmware 0.5 or newer (this one is ${firmware}). Flash the firmware from the firmware folder.`

const LISTEN_NEEDS_FIRMWARE = (firmware: string): string => `Listening without answering needs bridge firmware 0.10 or newer (this one is ${firmware}). Flash the firmware from the firmware folder.`

const HOLD_NEEDS_FIRMWARE = (firmware: string): string => `Holding a bus line needs bridge firmware 0.14 or newer (this one is ${firmware}). Flash the firmware from the firmware folder.`

/**
 * Up to firmware 0.16 the bridge dropped the measurement of a device that went offline or online and kept its
 * registers: a sensor in a continuous mode never measured again unless the master set it up again.
 */
const OFFLINE_KEEPS_MEASURING = 17
const OFFLINE_STOPPED_MEASURING = (name: string, firmware: string): string =>
  `${name} is back on the bus, but bridge firmware before 0.17 (this one is ${firmware}) stopped its measurement when it went offline: a continuous measurement stays stopped until the flight controller starts it again. Flash the firmware from the firmware folder.`

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** A serial port belongs to one program at a time; the system only says "access denied". */
const linkError = (reason: string): string =>
  /access (is )?denied|EBUSY|EACCES|resource busy|cannot lock|permission denied/i.test(reason) ? `${reason}. The port is already open in another program: a serial monitor, the INAV Configurator, or another screen of this app.` : reason

/** Records kept for whoever asks later (the MCP server). */
const LOG_KEEP = 20000

/** A record of the bus log with the time of day the bridge saw it. */
export interface I2cLogEntry {
  record: I2cTraceRecord
  wallMs: number
}

export interface I2cSimEvents {
  status(status: I2cSimStatus): void
  memory(snapshot: I2cMemorySnapshot): void
  trace(records: I2cTraceRecord[]): void
  /** The device list was changed from somewhere else than the window (the MCP server). */
  devices?(devices: I2cDeviceConfig[]): void
}

/**
 * Virtual I2C devices. The devices themselves live in the bridge (an ESP32 wired to the flight controller's I2C bus);
 * this class describes them to the bridge, mirrors their memory for the UI and passes on memory writes from the app.
 */
export class I2cSimulator {
  private settings: I2cSimSettings | null = null
  /** What the user wants on the bus. */
  private wanted: I2cDeviceConfig[] = []
  /** What the bridge has been told. */
  private applied = new Map<string, I2cDeviceConfig>()
  private lastSeq = new Map<number, number>()
  /** Measurement time the bridge currently has, per address, for devices where it follows the registers. */
  private measureUs = new Map<number, number>()
  /** The measure rule the bridge has for a device whose type works it out from the registers, as JSON. */
  private measureRules = new Map<number, string>()
  /** Memory size the bridge gave each device; older firmware keeps less for some kinds. */
  private memSize = new Map<number, number>()
  private snapshots = new Map<string, I2cMemorySnapshot>()

  private running = false
  private generation = 0
  private link: Link | null = null
  private abortLink: (() => void) | null = null
  private linkState: I2cSimStatus['link'] = 'off'
  private error: string | null = null
  private client: BridgeClient | null = null
  private bridge: BridgeInfo | null = null
  private stats: BridgeStats | null = null
  private ready = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private polling = false
  private syncing: Promise<void> = Promise.resolve()
  private decoder: TraceDecoder | null = null
  private traceBuffer: I2cTraceRecord[] = []
  private traceTimer: NodeJS.Timeout | null = null
  private hold: BridgeHold | null = null
  private log: I2cLogEntry[] = []
  /** Record ids run on over reconnects, so that "everything after id n" keeps its meaning. */
  private traceId = 0
  /** Time of day minus the clock of the bridge, in ms: the smallest value seen, i.e. the record that travelled fastest. */
  private clockOffsetMs: number | null = null

  constructor(private events: I2cSimEvents) {}

  status(): I2cSimStatus {
    if (!this.running) return { ...idleI2cStatus, error: this.error }
    let bus: I2cSimStatus['bus'] = null
    let devices: I2cSimStatus['devices'] = []
    if (this.stats) {
      const { devices: perDevice, ...rest } = this.stats
      bus = rest
      devices = perDevice.flatMap((d) => {
        const config = [...this.applied.values()].find((c) => c.address === d.address)
        return config ? [{ ...d, id: config.id }] : []
      })
    }
    return { running: true, link: this.linkState, ready: this.ready, error: this.error, bridge: this.bridge, bus, devices, hold: this.hold }
  }

  /** The devices the simulator is asked to have on the bus. */
  devices(): I2cDeviceConfig[] {
    return structuredClone(this.wanted)
  }

  currentSettings(): I2cSimSettings | null {
    return this.settings
  }

  /** Resolves once the bridge is configured and simulating; fails with the reason when that takes too long. */
  async whenReady(timeoutMs: number): Promise<I2cSimStatus> {
    const began = Date.now()
    const deadline = began + timeoutMs
    for (;;) {
      if (this.ready) return this.status()
      if (!this.running) throw new Error(this.error ?? 'The simulator is not running')
      // A port that cannot be opened is tried again and again; a few seconds of that are answer enough.
      const hopeless = this.linkState === 'reconnecting' && this.error !== null && Date.now() - began > 2500
      if (hopeless || Date.now() > deadline) throw new Error(this.error ?? 'The bridge did not answer in time')
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  /**
   * Like setDevices(), for callers outside the window: tells the window, waits until the bridge has the
   * devices and fails when it does not take them.
   */
  async applyDevices(devices: I2cDeviceConfig[]): Promise<I2cSimStatus> {
    const problem = validateDevices(devices)
    if (problem) throw new Error(problem)
    this.wanted = devices
    this.events.devices?.(structuredClone(devices))
    const client = this.client
    if (!this.ready || !client) return this.status()
    const run = this.syncing.then(() => (client === this.client ? this.sync(client) : undefined))
    this.syncing = run.catch((e) => {
      this.error = errText(e)
      this.events.status(this.status())
    })
    await run
    return this.status()
  }

  /**
   * Pulls bus lines low, as a device that hangs does: for `durationUs`, or with 0 until releaseHold(). It begins
   * when the bus is idle, so between two transactions; with `afterDeviceId` after the next transaction that
   * device answers. Bridge firmware 0.14.
   */
  async holdLines(lines: I2cHoldLines, durationUs: number, afterDeviceId?: string): Promise<I2cSimStatus> {
    const client = this.client
    if (!client || !this.bridge || !this.ready) throw new Error('The simulator is not connected to the bridge')
    if (this.bridge.firmwareMinor < 14) throw new Error(HOLD_NEEDS_FIRMWARE(this.bridge.firmware))
    if (this.stats?.listenOnly) throw new Error('A bridge that only listens never drives a line. Switch "Listen only" off first.')
    if (!Number.isFinite(durationUs) || (durationUs !== 0 && (durationUs < MIN_HOLD_US || durationUs > MAX_DELAY_US))) throw new Error('A line is held for 1 ms to 10 s, or until it is released')
    const after = afterDeviceId === undefined ? undefined : this.applied.get(afterDeviceId)
    if (afterDeviceId !== undefined && !after) throw new Error('The device is not on the simulated bus')
    this.hold = decodeHold((await client.request(Cmd.HOLD, encodeHold(lines, durationUs, after?.address))).data)
    const status = this.status()
    this.events.status(status)
    return status
  }

  /** Lets go of the held lines, or takes back a hold that has not begun. */
  async releaseHold(): Promise<I2cSimStatus> {
    const client = this.client
    if (!client || !this.bridge || !this.ready) throw new Error('The simulator is not connected to the bridge')
    if (this.bridge.firmwareMinor < 14) throw new Error(HOLD_NEEDS_FIRMWARE(this.bridge.firmware))
    this.hold = decodeHold((await client.request(Cmd.HOLD, HOLD_RELEASE)).data)
    const status = this.status()
    this.events.status(status)
    return status
  }

  /** Records of the bus log with an id above `afterId`, oldest first, at most `limit`. */
  busLog(afterId = 0, limit = 500): { entries: I2cLogEntry[]; lastId: number; more: boolean } {
    const all = this.log
    let from = all.length
    while (from > 0 && all[from - 1].record.id > afterId) from--
    const entries = all.slice(from, from + limit)
    return { entries, lastId: entries.length ? entries[entries.length - 1].record.id : Math.max(afterId, 0), more: from + limit < all.length }
  }

  /** Id of the newest record of the bus log; 0 when there is none. */
  lastLogId(): number {
    return this.traceId
  }

  start(settings: I2cSimSettings, devices: I2cDeviceConfig[]): I2cSimStatus {
    this.stop()
    if (settings.link.kind === 'none') throw new Error('No bridge port selected')
    const problem = validateDevices(devices)
    if (problem) throw new Error(problem)
    this.settings = settings
    this.wanted = devices
    this.running = true
    this.generation++
    this.error = null
    this.open()
    return this.status()
  }

  stop(): I2cSimStatus {
    // Take the devices off the bus: with the app gone nobody would see what the flight controller writes to them.
    const farewell = this.link !== null && this.ready
    if (farewell) this.link?.write(encodeFrame(Cmd.RESET, 0))
    this.running = false
    this.generation++
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    const abort = this.abortLink
    this.abortLink = null
    // Give the RESET a moment to leave the serial port before it closes.
    if (abort && farewell) setTimeout(abort, 120)
    else abort?.()
    this.dropSession()
    this.linkState = 'off'
    const status = this.status()
    this.events.status(status)
    return status
  }

  /** Replaces the device list; while running the bridge is brought in line with it. */
  setDevices(devices: I2cDeviceConfig[]): I2cSimStatus {
    const problem = validateDevices(devices)
    if (problem) {
      // Keep simulating the last valid set; the UI shows the problem next to the device.
      return this.status()
    }
    this.wanted = devices
    if (this.ready) this.queueSync()
    return this.status()
  }

  /** Latest copy of the memory of every device on the bus. */
  memory(): I2cMemorySnapshot[] {
    return [...this.snapshots.values()].filter((s) => this.applied.has(s.id))
  }

  /** Switches the bus trace on or off, also while running. */
  setTrace(on: boolean): I2cSimStatus {
    if (this.settings) this.settings = { ...this.settings, trace: on }
    if (this.client && this.ready) void this.client.request(Cmd.TRACE, Uint8Array.of(on ? 1 : 0)).catch(() => undefined)
    return this.status()
  }

  /**
   * Listen only on or off, also while running. Before the devices of the app go back on the bus the real ones
   * have to be gone from it: two devices answering on one address is the user's to avoid.
   */
  async setListenOnly(on: boolean): Promise<I2cSimStatus> {
    if (this.settings) this.settings = { ...this.settings, listenOnly: on }
    if (this.client && this.ready && this.bridge) {
      if (this.bridge.firmwareMinor < 10) {
        if (on) this.error = LISTEN_NEEDS_FIRMWARE(this.bridge.firmware)
      } else {
        try {
          await this.client.request(Cmd.LISTEN, Uint8Array.of(on ? 1 : 0))
          if (this.stats) this.stats = { ...this.stats, listenOnly: on }
        } catch (e) {
          this.error = errText(e)
        }
      }
      this.events.status(this.status())
    }
    return this.status()
  }

  /** Changes device memory behind the back of the I2C master, atomically per `maxAtomicWrite` bytes. */
  async writeMemory(id: string, offset: number, data: Uint8Array): Promise<void> {
    const device = this.applied.get(id)
    if (!this.client || !this.bridge || !this.ready || !device) throw new Error('The device is not on the simulated bus')
    await this.client.writeMemory(device.address, offset, data, this.bridge.maxAtomicWrite)
  }

  // ---- link ----

  private dropSession(): void {
    this.client?.close()
    this.client = null
    this.link = null
    this.ready = false
    this.bridge = null
    this.stats = null
    this.applied.clear()
    this.lastSeq.clear()
    this.snapshots.clear()
    this.decoder = null
    if (this.pollTimer) clearTimeout(this.pollTimer)
    if (this.traceTimer) clearTimeout(this.traceTimer)
    this.pollTimer = this.traceTimer = null
    this.traceBuffer = []
    this.polling = false
    this.hold = null
    this.clockOffsetMs = null
  }

  private open(): void {
    const settings = this.settings
    if (!this.running || !settings || settings.link.kind === 'none') return
    const gen = this.generation
    if (this.linkState !== 'reconnecting') this.linkState = 'connecting'
    this.abortLink = connectLink(settings.link, {
      onOpen: (link) => {
        if (gen !== this.generation) return link.close()
        this.link = link
        this.linkState = 'open'
        const client = new BridgeClient((bytes) => this.link?.write(bytes))
        client.onEvent = (frame) => {
          if (frame.cmd !== Cmd.EVT_TRACE || !this.decoder) return
          this.pushTrace(this.decoder.feed(frame.payload))
        }
        this.client = client
        this.events.status(this.status())
        void this.setup(client, gen)
      },
      onData: (data) => {
        if (gen === this.generation) this.client?.feed(data)
      },
      onLost: (reason) => {
        if (gen !== this.generation) return
        const wasOpen = this.linkState === 'open'
        this.dropSession()
        this.linkState = 'reconnecting'
        if (reason) this.error = linkError(reason)
        else if (wasOpen) this.error = 'Connection to the bridge closed'
        this.events.status(this.status())
        this.reconnectTimer = setTimeout(() => this.open(), RECONNECT_MS)
      }
    })
  }

  /** Finds the bridge, wipes whatever it simulated before and loads the current devices. */
  private async setup(client: BridgeClient, gen: number): Promise<void> {
    try {
      let info: BridgeInfo | null = null
      for (let attempt = 0; attempt < HELLO_ATTEMPTS && !info; attempt++) {
        if (gen !== this.generation || client !== this.client) return
        info = await client.hello().catch(() => null)
      }
      if (gen !== this.generation || client !== this.client) return
      if (!info) throw new Error('No answer from the bridge. Is the ESP32 flashed with the bridge firmware and the baud rate the same as in the firmware?')
      if (info.protocol !== BRIDGE_PROTOCOL_VERSION) throw new Error(`The bridge firmware speaks protocol ${info.protocol}, this app needs ${BRIDGE_PROTOCOL_VERSION}. Flash the firmware from the firmware folder.`)
      this.bridge = info
      this.decoder = new TraceDecoder(info.ticksPerUs)
      await client.request(Cmd.RESET)
      this.applied.clear()
      this.lastSeq.clear()
      // Before the first device goes on the bus: a bridge that should only listen must not answer even once.
      if (this.settings?.listenOnly) {
        if (info.firmwareMinor < 10) throw new Error(LISTEN_NEEDS_FIRMWARE(info.firmware))
        await client.request(Cmd.LISTEN, Uint8Array.of(1))
      }
      await this.sync(client)
      await client.request(Cmd.TRACE, Uint8Array.of(this.settings?.trace ? 1 : 0))
      if (gen !== this.generation || client !== this.client) return
      this.ready = true
      this.error = null
      this.events.status(this.status())
      this.schedulePoll(client, gen)
    } catch (e) {
      if (gen !== this.generation || client !== this.client) return
      // Start over through the reconnect path: the board may simply not have booted yet.
      this.error = errText(e)
      const abort = this.abortLink
      this.abortLink = null
      abort?.()
      this.dropSession()
      this.linkState = 'reconnecting'
      this.events.status(this.status())
      this.reconnectTimer = setTimeout(() => this.open(), RECONNECT_MS * 3)
    }
  }

  // ---- devices ----

  private queueSync(): void {
    const client = this.client
    if (!client) return
    this.syncing = this.syncing
      .then(() => (client === this.client ? this.sync(client) : undefined))
      .catch((e) => {
        this.error = errText(e)
        this.events.status(this.status())
      })
  }

  /** Makes the bridge simulate exactly `wanted`. */
  private async sync(client: BridgeClient): Promise<void> {
    const wanted = this.wanted
    const wantedIds = new Set(wanted.map((d) => d.id))
    // Removals first, so an address can move from one device to another.
    for (const [id, old] of [...this.applied]) {
      const next = wanted.find((d) => d.id === id)
      if (wantedIds.has(id) && next && next.address === old.address && next.type === old.type) continue
      await this.betweenTransactions(client, Cmd.DEV_REMOVE, Uint8Array.of(old.address))
      this.applied.delete(id)
      this.lastSeq.delete(old.address)
    }
    let stopped: string | null = null
    for (const d of wanted) {
      const old = this.applied.get(d.id)
      if (!old) {
        await this.addDevice(client, d)
      } else {
        if (JSON.stringify(old.timing) !== JSON.stringify(d.timing)) await this.betweenTransactions(client, Cmd.DEV_SET_TIMING, encodeSetTiming(d.address, d.timing))
        if (JSON.stringify(deviceFaults(old)) !== JSON.stringify(deviceFaults(d))) await this.sendFaults(client, d)
        if (old.online !== d.online) {
          // Offline is off the bus, not off the supply: the bridge keeps the registers and goes on measuring.
          await this.betweenTransactions(client, Cmd.DEV_ONLINE, Uint8Array.of(d.address, d.online ? 1 : 0))
          const type = deviceType(d.type)
          if (d.online && type?.measure && this.bridge && this.bridge.firmwareMinor < OFFLINE_KEEPS_MEASURING) stopped = OFFLINE_STOPPED_MEASURING(type.name, this.bridge.firmware)
        }
        // New conditions: look at the device memory again, its behaviour may have something to do.
        if (JSON.stringify([old.params, old.generators, old.oneWire, old.oneWireShorted]) !== JSON.stringify([d.params, d.generators, d.oneWire, d.oneWireShorted])) this.lastSeq.delete(d.address)
      }
      this.applied.set(d.id, structuredClone(d))
    }
    // The device is back on the bus as asked; what an old bridge did to it meanwhile is for the user to know.
    if (stopped) throw new Error(stopped)
  }

  private async sendFaults(client: BridgeClient, d: I2cDeviceConfig): Promise<void> {
    const { noAnswer } = deviceFaults(d)
    if (this.bridge && this.bridge.firmwareMinor < 5) {
      // Older firmware has no faults: nothing to switch off, and nothing to switch on with.
      if (noAnswer.count === 0) return
      throw new Error(FAULTS_NEED_FIRMWARE(this.bridge.firmware))
    }
    await this.betweenTransactions(client, Cmd.DEV_FAULT, encodeFault(d.address, I2cFault.NO_ANSWER, noAnswer.count, noAnswer.of))
  }

  /**
   * A change the bridge makes between two transactions. While a device stretches the clock there is no such
   * moment for as long as the stretch lasts (up to 10 s), and the bridge answers "the bus did not go idle":
   * this keeps asking until the transaction is over. That is what setting a stretch back to 0 runs into.
   */
  private async betweenTransactions(client: BridgeClient, cmd: number, payload: Uint8Array): Promise<void> {
    const deadline = Date.now() + MAX_DELAY_US / 1000 + 5000
    for (;;) {
      const r = await client.raw(cmd, payload)
      if (r.status === Status.OK) return
      if (r.status !== Status.BUSY || Date.now() > deadline || client !== this.client) throw new BridgeError(`Bridge: ${statusText(r.status)}`, r.status)
    }
  }

  private async addDevice(client: BridgeClient, d: I2cDeviceConfig): Promise<void> {
    const type = deviceType(d.type)
    const bridge = this.bridge
    if (!type || !bridge) throw new Error(`Unknown device type ${d.type}`)
    if (type.kind === I2cKind.DS2482 && bridge.firmwareMinor < 19) throw new Error(`${type.name} needs bridge firmware 0.19 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if (type.kind >= bridge.kinds) throw new Error(`The bridge firmware is too old to simulate ${type.name}`)
    if (type.memSize > bridge.maxMemory) throw new Error(`${type.name} needs more memory than the bridge offers`)
    if (type.writePairs && bridge.firmwareMinor < 2) throw new Error(`${type.name} needs bridge firmware 0.2 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if ((type.readClear || type.measure) && bridge.firmwareMinor < 3) throw new Error(`${type.name} needs bridge firmware 0.3 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if ((type.pageRegister !== undefined || type.writeClear) && bridge.firmwareMinor < 7) throw new Error(`${type.name} needs bridge firmware 0.7 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if (type.measure?.clearAtStart && bridge.firmwareMinor < 8) throw new Error(`${type.name} needs bridge firmware 0.8 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if (type.registerBytes && type.registerBytes > 1 && bridge.firmwareMinor < 9) throw new Error(`${type.name} needs bridge firmware 0.9 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if ((type.measure?.repeat || type.measure?.overrunMask) && bridge.firmwareMinor < 13) throw new Error(`${type.name} needs bridge firmware 0.13 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    if (type.measureRule && bridge.firmwareMinor < 18) throw new Error(`${type.name} needs bridge firmware 0.18 or newer (this one is ${bridge.firmware}). Flash the firmware from the firmware folder.`)
    const faulty = deviceFaults(d).noAnswer.count > 0
    if (faulty && bridge.firmwareMinor < 5) throw new Error(FAULTS_NEED_FIRMWARE(bridge.firmware))
    const added = await client.request(Cmd.DEV_ADD, encodeDeviceAdd({ address: d.address, kind: type.kind, regAddrBytes: type.regAddrBytes, autoIncrement: type.autoIncrement, writePairs: type.writePairs, memSize: type.memSize, timing: d.timing }))
    this.memSize.set(d.address, added.data.length >= 2 ? Math.min(type.memSize, added.data[0] | (added.data[1] << 8)) : type.memSize)
    // The device is still off the bus: describe which registers the master may write and what they hold after reset.
    if (type.kind === I2cKind.REGMAP) {
      for (const run of nonDefaultRuns(buildWriteMask(type), 0xff, bridge.maxAtomicWrite)) await client.writeMemory(d.address, run.offset, run.bytes, bridge.maxAtomicWrite, MemSpace.WRITE_MASK)
      for (const run of nonDefaultRuns(buildResetImage(type), 0x00, bridge.maxAtomicWrite)) await client.writeMemory(d.address, run.offset, run.bytes, bridge.maxAtomicWrite)
    }
    if (type.pageRegister !== undefined) await client.request(Cmd.DEV_PAGING, encodePaging(d.address, type.pageRegister))
    if (type.registerBytes && type.registerBytes > 1) await client.request(Cmd.DEV_REG_WIDTH, encodeRegWidth(d.address, type.registerBytes))
    if (type.readClear) await client.request(Cmd.DEV_READ_CLEAR, encodeReadClear(d.address, type.readClear))
    if (type.writeClear) await client.request(Cmd.DEV_WRITE_CLEAR, encodeWriteClear(d.address, type.writeClear))
    if (type.measure) {
      await client.request(Cmd.DEV_MEASURE, encodeMeasure(d.address, type.measure))
      this.measureUs.set(d.address, type.measure.delayUs)
      this.measureRules.set(d.address, JSON.stringify(type.measure))
    }
    // What the device itself would have ready at power-on, so the first transaction already finds it.
    if (type.behaviour) {
      for (const w of type.behaviour(deviceParamsAt(type, d, Date.now()), buildResetImage(type), d)) await client.writeMemory(d.address, w.offset, Uint8Array.from(w.bytes), bridge.maxAtomicWrite)
    }
    if (faulty) await this.sendFaults(client, d)
    if (d.online) await client.request(Cmd.DEV_ONLINE, Uint8Array.of(d.address, 1))
  }

  // ---- mirror ----

  private schedulePoll(client: BridgeClient, gen: number): void {
    this.pollTimer = setTimeout(() => void this.poll(client, gen), POLL_MS)
  }

  private async poll(client: BridgeClient, gen: number): Promise<void> {
    if (gen !== this.generation || client !== this.client || this.polling) return
    this.polling = true
    try {
      await this.syncing
      const stats = await client.stats()
      if (gen !== this.generation || client !== this.client) return
      this.stats = stats
      if (this.bridge && this.bridge.firmwareMinor >= 14) {
        this.hold = await client.hold()
        if (gen !== this.generation || client !== this.client) return
      }
      for (const d of stats.devices) {
        const config = [...this.applied.values()].find((c) => c.address === d.address)
        const type = config && deviceType(config.type)
        if (!config || !type) continue
        if (this.lastSeq.get(d.address) === d.seq) {
          // Nothing happened to the memory, but conditions that follow a function have moved on.
          const known = this.snapshots.get(config.id)
          if (type.behaviour && this.bridge && known && hasGenerators(type, config)) {
            for (const w of type.behaviour(deviceParamsAt(type, config, Date.now()), known.data, config)) await client.writeMemory(d.address, w.offset, Uint8Array.from(w.bytes), this.bridge.maxAtomicWrite)
            if (gen !== this.generation || client !== this.client) return
          }
          continue
        }
        // One request for the whole memory: a single consistent picture, never a mix of two frames.
        const mem = await client.readMemory(d.address, 0, this.memSize.get(d.address) ?? type.memSize, this.lastSeq.get(d.address))
        if (gen !== this.generation || client !== this.client) return
        if (!mem) continue
        this.lastSeq.set(d.address, mem.seq)
        const snapshot: I2cMemorySnapshot = { id: config.id, address: d.address, seq: mem.seq, data: mem.data }
        this.snapshots.set(config.id, snapshot)
        this.events.memory(snapshot)
        // The device reacts to what the master wrote (or to new conditions). Its writes change the memory again,
        // so the next round comes back here until the behaviour has nothing left to do.
        if (type.behaviour && this.bridge) {
          for (const w of type.behaviour(deviceParamsAt(type, config, Date.now()), mem.data, config)) await client.writeMemory(d.address, w.offset, Uint8Array.from(w.bytes), this.bridge.maxAtomicWrite)
          if (gen !== this.generation || client !== this.client) return
        }
        // The master changed what decides how long a measurement takes (oversampling): tell the bridge.
        if (type.measure && type.measureDelayUs) {
          const delayUs = type.measureDelayUs(mem.data)
          if (delayUs !== this.measureUs.get(d.address)) {
            await client.request(Cmd.DEV_MEASURE, encodeMeasure(d.address, { ...type.measure, delayUs }))
            if (gen !== this.generation || client !== this.client) return
            this.measureUs.set(d.address, delayUs)
          }
        }
        // The master changed what the measurement itself is (another continuous mode, suspend): tell the bridge.
        // It starts a measurement whose trigger value is in the register already.
        if (type.measure && type.measureRule) {
          const rule = type.measureRule(mem.data)
          const key = JSON.stringify(rule)
          if (key !== this.measureRules.get(d.address)) {
            await client.request(Cmd.DEV_MEASURE, encodeMeasure(d.address, rule))
            if (gen !== this.generation || client !== this.client) return
            this.measureRules.set(d.address, key)
          }
        }
      }
      if (this.error && this.ready) this.error = null
      this.events.status(this.status())
    } catch (e) {
      if (gen !== this.generation || client !== this.client) return
      // A lost answer is not the end; a dead link is reported by the link itself.
      this.error = errText(e)
      this.events.status(this.status())
    } finally {
      this.polling = false
      if (gen === this.generation && client === this.client) this.schedulePoll(client, gen)
    }
  }

  private pushTrace(records: I2cTraceRecord[]): void {
    if (!records.length) return
    const offset = Date.now() - records[records.length - 1].timeUs / 1000
    if (this.clockOffsetMs === null || offset < this.clockOffsetMs) this.clockOffsetMs = offset
    for (const record of records) {
      record.id = ++this.traceId
      this.log.push({ record, wallMs: this.clockOffsetMs + record.timeUs / 1000 })
    }
    if (this.log.length > LOG_KEEP) this.log.splice(0, this.log.length - LOG_KEEP)
    this.traceBuffer.push(...records)
    if (this.traceTimer) return
    this.traceTimer = setTimeout(() => {
      this.traceTimer = null
      const batch = this.traceBuffer
      this.traceBuffer = []
      this.events.trace(batch)
    }, TRACE_FLUSH_MS)
  }
}
