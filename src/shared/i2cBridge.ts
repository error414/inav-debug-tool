/**
 * Wire protocol between the app and the I2C bridge (an ESP32 pretending to be I2C devices), see firmware/README.md.
 *
 *   A5 5A | cmd | seq | len u16 | payload | CRC-16/CCITT-FALSE over cmd..payload
 *
 * A response carries `cmd | 0x80`, the sequence number of the request and a status byte in front of its data.
 * Everything is little-endian.
 */

export const BRIDGE_PROTOCOL_VERSION = 1
export const BRIDGE_DEFAULT_BAUD = 921600

export const Cmd = {
  HELLO: 0x01,
  RESET: 0x02,
  GET_STATS: 0x04,
  TRACE: 0x05,
  /** Listen only (firmware 0.10): the bridge acknowledges nothing and only watches the bus. */
  LISTEN: 0x06,
  /** Line hold (firmware 0.14): the bridge pulls SDA, SCL or both low between two transactions. */
  HOLD: 0x07,
  DEV_ADD: 0x10,
  DEV_REMOVE: 0x11,
  DEV_SET_TIMING: 0x12,
  DEV_ONLINE: 0x13,
  DEV_READ_CLEAR: 0x14,
  DEV_MEASURE: 0x15,
  DEV_FAULT: 0x16,
  DEV_WRITE_CLEAR: 0x17,
  DEV_PAGING: 0x18,
  DEV_REG_WIDTH: 0x19,
  MEM_WRITE: 0x20,
  MEM_READ: 0x21,
  EVT_TRACE: 0x70
} as const

export const Status = {
  OK: 0,
  BAD_CMD: 1,
  BAD_ARG: 2,
  NO_DEVICE: 3,
  EXISTS: 4,
  NO_MEM: 5,
  BUSY: 6,
  NOT_MODIFIED: 7,
  RANGE: 8,
  HOLD: 9
} as const

const STATUS_TEXT: Record<number, string> = {
  1: 'unknown command',
  2: 'invalid argument',
  3: 'no such device',
  4: 'the address is already taken',
  5: 'out of memory or device slots',
  6: 'the I2C bus did not go idle',
  7: 'not modified',
  8: 'outside of the device memory',
  9: 'a bus line is already held, or a hold is waiting to begin'
}
export const statusText = (status: number): string => STATUS_TEXT[status] ?? `status ${status}`

/** SAMPLE (firmware 0.4): a sensor without registers, every read returns its latest sample. */
/** SH1106 and SH1107: bridge firmware 0.11. */
export const I2cKind = { REGMAP: 0, SSD1306: 1, PCF8574: 2, SAMPLE: 3, SH1106: 4, SH1107: 5, DS2482: 6 } as const
/** Faults a device shows on purpose (firmware 0.5). NO_ANSWER: the address is not acknowledged. */
export const I2cFault = { NO_ANSWER: 0 } as const
export const MAX_FAULT_OF = 0xffff
export const MemSpace = { MEMORY: 0, WRITE_MASK: 1 } as const
export const DEV_FLAG_AUTO_INCREMENT = 0x01
/** Register map: a write is a list of (register address, value) pairs. Bridge firmware 0.2 and newer. */
export const DEV_FLAG_WRITE_PAIRS = 0x02

/** How a simulated device behaves in time, taken from its datasheet. */
export interface I2cTiming {
  /** SCL held low before the address is acknowledged. */
  addrStretchUs: number
  /** SCL held low before every written byte is acknowledged. */
  writeStretchUs: number
  /** SCL held low before every byte the device sends. */
  readStretchUs: number
  /** After a write the device does not acknowledge its address for this long (EEPROM write cycle, conversion time). */
  busyAfterWriteUs: number
  /** Time between switching the device on and its first acknowledged address. */
  powerOnUs: number
  /** SCL falling edge to SDA change, for ACK and data bits. */
  sdaDelayNs: number
}

export const NO_DELAYS: I2cTiming = { addrStretchUs: 0, writeStretchUs: 0, readStretchUs: 0, busyAfterWriteUs: 0, powerOnUs: 0, sdaDelayNs: 0 }
export const MAX_DELAY_US = 10_000_000
export const MAX_SDA_DELAY_NS = 100_000

export interface BridgeInfo {
  protocol: number
  firmware: string
  firmwareMinor: number
  /** 0 = the PC simulator of the bridge, 1 = ESP32. */
  chip: number
  cpuMhz: number
  sdaPin: number
  sclPin: number
  maxPayload: number
  maxMemory: number
  maxDevices: number
  kinds: number
  baud: number
  ticksPerUs: number
  /** Largest memory write the bridge applies in one piece. */
  maxAtomicWrite: number
}

export interface BridgeDeviceStats {
  address: number
  online: boolean
  /** Generation of the device memory; changes whenever the I2C master or the PC writes it. */
  seq: number
  transactions: number
  bytesWritten: number
  bytesRead: number
  busyNacks: number
  /** Addresses not acknowledged because of a simulated fault. Always 0 before firmware 0.5. */
  faultNacks: number
  /**
   * Writes of the master that asked for a measurement while a single measurement was running: the register that
   * starts one written with something else than "stop". A driver that waits for its results keeps this at 0.
   * Always 0 before firmware 0.19.
   */
  measureOverlaps: number
  /** A measurement started by the master is running right now. Always false before firmware 0.19. */
  measuring: boolean
}

export interface BridgeStats {
  starts: number
  addrNacks: number
  timeouts: number
  traceDropped: number
  uptimeMs: number
  traceOn: boolean
  /** The bridge acknowledges nothing, its devices included, and only watches the bus. Always false before firmware 0.10. */
  listenOnly: boolean
  devices: BridgeDeviceStats[]
}

/** Lines a hold pulls low. */
export type I2cHoldLines = 'sda' | 'scl' | 'both'
export const I2C_HOLD_LINES: I2cHoldLines[] = ['sda', 'scl', 'both']
const HOLD_BITS: Record<I2cHoldLines, number> = { sda: 1, scl: 2, both: 3 }
const holdLines = (bits: number): I2cHoldLines | null => (bits === 1 ? 'sda' : bits === 2 ? 'scl' : bits === 3 ? 'both' : null)
/** Shortest hold with an end of its own; the longest is MAX_DELAY_US. */
export const MIN_HOLD_US = 1000

/** The line hold of the bridge (firmware 0.14): a bus line stuck low while no transaction is running. */
export interface BridgeHold {
  /**
   * `waitingForBus`: asked for in the middle of a transaction, it begins after its STOP. `waitingForDevice`: it
   * begins after the next transaction the chosen device answers.
   */
  state: 'idle' | 'waitingForBus' | 'waitingForDevice' | 'active'
  /** Lines of the hold that waits, runs or ran last. Null before the first one. */
  lines: I2cHoldLines | null
  /** Levels of the bus right now. Null where the bridge cannot tell. */
  sdaHigh: boolean | null
  sclHigh: boolean | null
  /** Holds that began since the bridge started. */
  count: number
  /** Of the running hold so far, or of the last one. */
  durationUs: number
  /**
   * What the master did meanwhile: falling edges of SCL (clock pulses by hand, attempts to start) and of SDA.
   * A line the bridge itself holds shows nothing, so the first stays 0 while SCL is held and the second while SDA is.
   */
  sclPulses: number
  sdaFalls: number
}

/** `durationUs` 0: until released. `afterAddress`: begin after the next transaction that device answers. */
export function encodeHold(lines: I2cHoldLines, durationUs: number, afterAddress?: number): Uint8Array {
  const out = new Uint8Array(afterAddress === undefined ? 5 : 6)
  out[0] = HOLD_BITS[lines]
  new DataView(out.buffer).setUint32(1, Math.max(0, Math.min(MAX_DELAY_US, Math.round(durationUs))), true)
  if (afterAddress !== undefined) out[5] = afterAddress
  return out
}

export const HOLD_RELEASE = Uint8Array.of(0)

export function decodeHold(data: Uint8Array): BridgeHold {
  if (data.length < 19) throw new Error('HOLD response is too short')
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const known = !(data[2] & 0x80)
  return {
    state: (['idle', 'waitingForBus', 'waitingForDevice', 'active', 'active'] as const)[data[0]] ?? 'idle',
    lines: holdLines(data[1]),
    sdaHigh: known ? (data[2] & 1) !== 0 : null,
    sclHigh: known ? (data[2] & 2) !== 0 : null,
    count: v.getUint32(3, true),
    durationUs: v.getUint32(7, true),
    sclPulses: v.getUint32(11, true),
    sdaFalls: v.getUint32(15, true)
  }
}

export interface BridgeFrame {
  cmd: number
  seq: number
  payload: Uint8Array
}

/** CRC-16/CCITT-FALSE: polynomial 0x1021, initial value 0xFFFF. */
export function crc16(data: Uint8Array, crc = 0xffff): number {
  for (const byte of data) {
    crc ^= byte << 8
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

export function encodeFrame(cmd: number, seq: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(8 + payload.length)
  out[0] = 0xa5
  out[1] = 0x5a
  out[2] = cmd
  out[3] = seq
  out[4] = payload.length & 0xff
  out[5] = payload.length >> 8
  out.set(payload, 6)
  const crc = crc16(out.subarray(2, 6 + payload.length))
  out[6 + payload.length] = crc & 0xff
  out[7 + payload.length] = crc >> 8
  return out
}

const MAX_FRAME_PAYLOAD = 8192

/** Splits the byte stream from the bridge into frames. Boot messages, noise and frames with a bad CRC are skipped. */
export class BridgeParser {
  private buf = new Uint8Array(0)
  /** Bytes that were not part of a valid frame. */
  skipped = 0

  feed(data: Uint8Array): BridgeFrame[] {
    const joined = new Uint8Array(this.buf.length + data.length)
    joined.set(this.buf)
    joined.set(data, this.buf.length)
    const frames: BridgeFrame[] = []
    let i = 0
    while (i < joined.length) {
      if (joined[i] !== 0xa5) {
        i++
        this.skipped++
        continue
      }
      if (i + 6 > joined.length) break
      const len = joined[i + 4] | (joined[i + 5] << 8)
      if (joined[i + 1] !== 0x5a || len > MAX_FRAME_PAYLOAD) {
        i++
        this.skipped++
        continue
      }
      if (i + 8 + len > joined.length) break
      const crc = joined[i + 6 + len] | (joined[i + 7 + len] << 8)
      if (crc16(joined.subarray(i + 2, i + 6 + len)) !== crc) {
        i++
        this.skipped++
        continue
      }
      frames.push({ cmd: joined[i + 2], seq: joined[i + 3], payload: joined.slice(i + 6, i + 6 + len) })
      i += 8 + len
    }
    this.buf = joined.slice(i)
    return frames
  }
}

// ---------------------------------------------------------------------------------------------------------------
// payloads
// ---------------------------------------------------------------------------------------------------------------

const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength)

export function encodeTiming(t: I2cTiming): Uint8Array {
  const out = new Uint8Array(24)
  const v = view(out)
  const us = (value: number): number => Math.max(0, Math.min(MAX_DELAY_US, Math.round(value)))
  v.setUint32(0, us(t.addrStretchUs), true)
  v.setUint32(4, us(t.writeStretchUs), true)
  v.setUint32(8, us(t.readStretchUs), true)
  v.setUint32(12, us(t.busyAfterWriteUs), true)
  v.setUint32(16, us(t.powerOnUs), true)
  v.setUint32(20, Math.max(0, Math.min(MAX_SDA_DELAY_NS, Math.round(t.sdaDelayNs))), true)
  return out
}

export interface DeviceAddRequest {
  address: number
  kind: number
  regAddrBytes: number
  autoIncrement: boolean
  writePairs?: boolean
  memSize: number
  timing: I2cTiming
}

export function encodeDeviceAdd(d: DeviceAddRequest): Uint8Array {
  const out = new Uint8Array(30)
  out[0] = d.address
  out[1] = d.kind
  out[2] = d.regAddrBytes
  out[3] = (d.autoIncrement ? DEV_FLAG_AUTO_INCREMENT : 0) | (d.writePairs ? DEV_FLAG_WRITE_PAIRS : 0)
  out[4] = d.memSize & 0xff
  out[5] = d.memSize >> 8
  out.set(encodeTiming(d.timing), 6)
  return out
}

/** Reading any register in first..last clears the bits `mask` of register `target`. Firmware 0.3. */
export interface ReadClearRule {
  first: number
  last: number
  target: number
  mask: number
}

export const MAX_READ_CLEAR_RULES = 4

export function encodeReadClear(address: number, rules: ReadClearRule[]): Uint8Array {
  const out = new Uint8Array(1 + 7 * rules.length)
  const v = new DataView(out.buffer)
  out[0] = address
  rules.forEach((r, i) => {
    v.setUint16(1 + 7 * i, r.first, true)
    v.setUint16(3 + 7 * i, r.last, true)
    v.setUint16(5 + 7 * i, r.target, true)
    out[7 + 7 * i] = r.mask
  })
  return out
}

/** A write of the master that leaves (register & mask) != 0 clears the bits `targetMask` of register `target`. Firmware 0.7. */
export interface WriteClearRule {
  register: number
  mask: number
  target: number
  targetMask: number
}

export const MAX_WRITE_CLEAR_RULES = 4

export function encodeWriteClear(address: number, rules: WriteClearRule[]): Uint8Array {
  const out = new Uint8Array(1 + 6 * rules.length)
  const v = new DataView(out.buffer)
  out[0] = address
  rules.forEach((r, i) => {
    v.setUint16(1 + 6 * i, r.register, true)
    out[3 + 6 * i] = r.mask
    v.setUint16(4 + 6 * i, r.target, true)
    out[6 + 6 * i] = r.targetMask
  })
  return out
}

/**
 * Register pages (firmware 0.7): the value of `pageRegister` selects which 256 registers the register address
 * means; register r of page n is memory n * 256 + r, the page register is the same on every page. Null: no pages.
 */
export function encodePaging(address: number, pageRegister: number | null): Uint8Array {
  return pageRegister === null ? Uint8Array.of(address) : Uint8Array.of(address, pageRegister)
}

/**
 * Registers of more than one byte behind a one-byte register address (firmware 0.9): register r is memory
 * r * width onwards; the bytes of one transfer go round inside that register.
 */
export function encodeRegWidth(address: number, width: number): Uint8Array {
  return Uint8Array.of(address, width)
}

/**
 * A measurement the bridge carries out on its own (firmware 0.3). It starts when a write of the master leaves
 * (register & mask) == value in `trigger` and takes `delayUs`. Then, in one piece: `copy.length` bytes go from
 * copy.from to copy.to (the result, kept ready by the app), the `clear` bits are cleared and the `set` bits are set,
 * the latter only while the `setIf` bits (when given) are not all 0.
 */
export interface MeasureRule {
  trigger: { register: number; mask: number; value: number }
  delayUs: number
  clear: { register: number; mask: number }
  set: { register: number; mask: number }
  setIf?: { register: number; mask: number }
  copy?: { to: number; from: number; length: number }
  /**
   * The `clear` bits are cleared by the write that starts the measurement, not at its end: a start bit that only
   * confirms the command. Such a measurement cannot be called off. Firmware 0.8.
   */
  clearAtStart?: boolean
  /**
   * When a measurement ends the next one starts, for as long as the trigger value stays: a sensor in a continuous
   * mode, with `delayUs` as its period. Not together with `clearAtStart`. Firmware 0.13.
   */
  repeat?: boolean
  /**
   * Bits of the `set` register that are set as well when the result before was not taken: the `set` bits were
   * still set, or more than one measurement was due (data overrun). Decided before the copy, so the copy may
   * run over the `set` register and bring flags of its own. Firmware 0.13.
   */
  overrunMask?: number
}

export function encodeMeasure(address: number, m: MeasureRule | null): Uint8Array {
  if (!m) return Uint8Array.of(address)
  // The flags byte and the overrun mask are only sent when they say something, so older firmware still takes everything else.
  const flags = (m.clearAtStart ? 0x01 : 0) | (m.repeat ? 0x02 : 0)
  const overrun = (m.overrunMask ?? 0) & 0xff
  const out = new Uint8Array(overrun ? 25 : flags ? 24 : 23)
  if (flags || overrun) out[23] = flags
  if (overrun) out[24] = overrun
  const v = new DataView(out.buffer)
  out[0] = address
  v.setUint16(1, m.trigger.register, true)
  out[3] = m.trigger.mask
  out[4] = m.trigger.value
  v.setUint32(5, m.delayUs, true)
  v.setUint16(9, m.clear.register, true)
  out[11] = m.clear.mask
  v.setUint16(12, m.set.register, true)
  out[14] = m.set.mask
  v.setUint16(15, m.setIf?.register ?? 0, true)
  out[17] = m.setIf?.mask ?? 0
  v.setUint16(18, m.copy?.to ?? 0, true)
  v.setUint16(20, m.copy?.from ?? 0, true)
  out[22] = m.copy?.length ?? 0
  return out
}

/** The fault happens at random, `count` times out of `of`; 0 switches it off. Firmware 0.5. */
export function encodeFault(address: number, fault: number, count: number, of: number): Uint8Array {
  const out = new Uint8Array(6)
  const v = new DataView(out.buffer)
  out[0] = address
  out[1] = fault
  v.setUint16(2, count, true)
  v.setUint16(4, of, true)
  return out
}

export function encodeSetTiming(address: number, timing: I2cTiming): Uint8Array {
  const out = new Uint8Array(25)
  out[0] = address
  out.set(encodeTiming(timing), 1)
  return out
}

export function encodeMemWrite(address: number, space: number, offset: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length)
  out[0] = address
  out[1] = space
  out[2] = offset & 0xff
  out[3] = offset >> 8
  out.set(data, 4)
  return out
}

export const ALWAYS_READ = 0xffffffff

export function encodeMemRead(address: number, space: number, offset: number, length: number, ifNotSeq = ALWAYS_READ): Uint8Array {
  const out = new Uint8Array(10)
  const v = view(out)
  out[0] = address
  out[1] = space
  v.setUint16(2, offset, true)
  v.setUint16(4, length, true)
  v.setUint32(6, ifNotSeq >>> 0, true)
  return out
}

export function decodeHello(data: Uint8Array): BridgeInfo {
  if (data.length < 24) throw new Error('HELLO response is too short')
  const v = view(data)
  return {
    protocol: data[0],
    firmware: `${data[1]}.${data[2]}`,
    firmwareMinor: data[1] * 256 + data[2],
    chip: data[3],
    cpuMhz: v.getUint16(4, true),
    sdaPin: data[6],
    sclPin: data[7],
    maxPayload: v.getUint16(8, true),
    maxMemory: v.getUint16(10, true),
    maxDevices: data[12],
    kinds: data[13],
    baud: v.getUint32(14, true),
    ticksPerUs: v.getUint32(18, true),
    maxAtomicWrite: v.getUint16(22, true)
  }
}

export function decodeStats(data: Uint8Array): BridgeStats {
  if (data.length < 22) throw new Error('GET_STATS response is too short')
  const v = view(data)
  const devices: BridgeDeviceStats[] = []
  // Newer firmware appends counters to the record of a device: 22 bytes before 0.5, 26 up to 0.18, 31 since.
  const size = data[21] ? Math.max(22, Math.floor((data.length - 22) / data[21])) : 22
  for (let i = 0, at = 22; i < data[21] && at + size <= data.length; i++, at += size) {
    devices.push({
      address: data[at],
      online: data[at + 1] !== 0,
      seq: v.getUint32(at + 2, true),
      transactions: v.getUint32(at + 6, true),
      bytesWritten: v.getUint32(at + 10, true),
      bytesRead: v.getUint32(at + 14, true),
      busyNacks: v.getUint32(at + 18, true),
      faultNacks: size >= 26 ? v.getUint32(at + 22, true) : 0,
      measureOverlaps: size >= 31 ? v.getUint32(at + 26, true) : 0,
      measuring: size >= 31 && data[at + 30] !== 0
    })
  }
  return {
    starts: v.getUint32(0, true),
    addrNacks: v.getUint32(4, true),
    timeouts: v.getUint32(8, true),
    traceDropped: v.getUint32(12, true),
    uptimeMs: v.getUint32(16, true),
    traceOn: (data[20] & 1) !== 0,
    listenOnly: (data[20] & 2) !== 0,
    devices
  }
}

// ---------------------------------------------------------------------------------------------------------------
// bus trace
// ---------------------------------------------------------------------------------------------------------------

/** One addressed part of a bus transaction, from a (repeated) START to the next START or STOP. */
export interface I2cTraceRecord {
  id: number
  /** Microseconds since the bridge started. */
  timeUs: number
  address: number
  read: boolean
  /** Whether anybody acknowledged the address: a simulated device, or another device on the bus. */
  acked: boolean
  /**
   * It was another device on the bus that acknowledged, not the bridge: the bytes are what the master and that
   * device said to each other, the bridge only watched (firmware 0.10).
   */
  foreign: boolean
  bytes: number[]
  /**
   * The last byte was not acknowledged. In a read that is the master ending it, the normal way. In a write it is
   * the device refusing the byte, which only a device the bridge does not simulate does.
   */
  lastNacked: boolean
  end: 'stop' | 'restart' | 'timeout' | 'open'
  /**
   * Not a transaction: the bridge began or ended a line hold here (firmware 0.14). Address, bytes and the rest
   * mean nothing in such a record. `durationUs` is there where the hold ends.
   */
  hold?: { lines: I2cHoldLines; begin: boolean; durationUs?: number }
}

const TR_START = 1
const TR_WRITE = 2
const TR_READ = 3
const TR_STOP = 4
const TR_TIMEOUT = 5
const TR_HOLD = 6
const TRACE_MAX_BYTES = 2048

/** Turns the trace entries of EVT_TRACE frames into records. Entries may be split over frames arbitrarily. */
export class TraceDecoder {
  private current: I2cTraceRecord | null = null
  /** A record that only waits for its time: the begin or the end of a line hold. */
  private timed: I2cTraceRecord | null = null
  private holdBeganUs: number | null = null
  private expectTime = false
  private nextId = 1
  /** High part of the time, which the bridge sends as a wrapping 32-bit count of 256-tick units. */
  private timeHigh = 0
  private lastRaw = 0
  dropped = 0

  constructor(private ticksPerUs: number) {}

  /** Payload of an EVT_TRACE frame. Returns the records that are complete. */
  feed(payload: Uint8Array): I2cTraceRecord[] {
    const v = view(payload)
    const done: I2cTraceRecord[] = []
    if (payload.length >= 4) this.dropped = v.getUint32(0, true)
    for (let at = 4; at + 4 <= payload.length; at += 4) {
      const entry = v.getUint32(at, true)
      if (this.expectTime) {
        this.expectTime = false
        if (entry < this.lastRaw) this.timeHigh += 0x1_0000_0000
        this.lastRaw = entry
        const timeUs = ((this.timeHigh + entry) * 256) / this.ticksPerUs
        const timed = this.timed
        if (timed?.hold) {
          this.timed = null
          timed.timeUs = timeUs
          if (timed.hold.begin) this.holdBeganUs = timeUs
          else {
            if (this.holdBeganUs !== null) timed.hold.durationUs = timeUs - this.holdBeganUs
            this.holdBeganUs = null
          }
          done.push(timed)
        } else if (this.current) this.current.timeUs = timeUs
        continue
      }
      const type = entry >>> 24
      const ack = ((entry >>> 16) & 1) === 1
      const other = ((entry >>> 16) & 2) === 2
      const data = entry & 0xff
      if (type === TR_START) {
        if (this.current) {
          this.current.end = 'restart'
          done.push(this.current)
        }
        this.current = { id: this.nextId++, timeUs: 0, address: data >> 1, read: (data & 1) === 1, acked: ack, foreign: ack && other, bytes: [], lastNacked: false, end: 'open' }
        this.expectTime = true
      } else if (type === TR_WRITE || type === TR_READ) {
        if (this.current && this.current.bytes.length < TRACE_MAX_BYTES) this.current.bytes.push(data)
        if (this.current) this.current.lastNacked = !ack
      } else if (type === TR_HOLD) {
        // A hold begins and ends between transactions; one that is still open here lost its end in the trace.
        if (this.current) done.push(this.current)
        this.current = null
        const lines = holdLines(data & 3)
        if (lines) {
          this.timed = { id: this.nextId++, timeUs: 0, address: 0, read: false, acked: false, foreign: false, bytes: [], lastNacked: false, end: 'stop', hold: { lines, begin: ack } }
          this.expectTime = true
        }
      } else if (type === TR_STOP || type === TR_TIMEOUT) {
        if (this.current) {
          this.current.end = type === TR_STOP ? 'stop' : 'timeout'
          done.push(this.current)
          this.current = null
        }
      }
    }
    return done
  }
}

// ---------------------------------------------------------------------------------------------------------------
// client
// ---------------------------------------------------------------------------------------------------------------

export interface BridgeResponse {
  status: number
  data: Uint8Array
}

export class BridgeError extends Error {
  constructor(
    message: string,
    public status: number | null
  ) {
    super(message)
  }
}

/**
 * Request / response on top of a byte stream. Requests are sent one at a time, in the order they were made;
 * the bridge answers each before it reads the next one.
 */
export class BridgeClient {
  private parser = new BridgeParser()
  private seq = 0
  private queue: Promise<unknown> = Promise.resolve()
  private waiting: { cmd: number; seq: number; resolve: (r: BridgeResponse) => void } | null = null
  private closed = false
  onEvent: (frame: BridgeFrame) => void = () => undefined

  constructor(private write: (bytes: Uint8Array) => void) {}

  feed(data: Uint8Array): void {
    for (const frame of this.parser.feed(data)) {
      const w = this.waiting
      if (frame.cmd & 0x80) {
        if (w && frame.cmd === (w.cmd | 0x80) && frame.seq === w.seq && frame.payload.length > 0) {
          this.waiting = null
          w.resolve({ status: frame.payload[0], data: frame.payload.slice(1) })
        }
      } else this.onEvent(frame)
    }
  }

  /** Fails every pending and future request. */
  close(): void {
    this.closed = true
  }

  /** Sends a request and waits for its response, whatever its status. */
  raw(cmd: number, payload: Uint8Array = new Uint8Array(0), timeoutMs = 2500): Promise<BridgeResponse> {
    const run = (): Promise<BridgeResponse> =>
      new Promise<BridgeResponse>((resolve, reject) => {
        if (this.closed) return reject(new BridgeError('The bridge is not connected', null))
        const seq = (this.seq = (this.seq + 1) & 0xff)
        const timer = setTimeout(() => {
          this.waiting = null
          reject(new BridgeError('The bridge did not answer', null))
        }, timeoutMs)
        this.waiting = {
          cmd,
          seq,
          resolve: (r) => {
            clearTimeout(timer)
            resolve(r)
          }
        }
        this.write(encodeFrame(cmd, seq, payload))
      })
    const result = this.queue.then(run, run)
    this.queue = result.catch(() => undefined)
    return result
  }

  /** Like raw(), but any status other than OK (or one of `accept`) is an error. */
  async request(cmd: number, payload?: Uint8Array, accept: number[] = [], timeoutMs?: number): Promise<BridgeResponse> {
    const r = await this.raw(cmd, payload, timeoutMs)
    if (r.status !== Status.OK && !accept.includes(r.status)) throw new BridgeError(`Bridge: ${statusText(r.status)}`, r.status)
    return r
  }

  async hello(timeoutMs = 400): Promise<BridgeInfo> {
    return decodeHello((await this.request(Cmd.HELLO, undefined, [], timeoutMs)).data)
  }

  /** State of the line hold. Firmware 0.14. */
  async hold(): Promise<BridgeHold> {
    return decodeHold((await this.request(Cmd.HOLD)).data)
  }

  async stats(): Promise<BridgeStats> {
    return decodeStats((await this.request(Cmd.GET_STATS)).data)
  }

  /** Consistent copy of device memory: never a mix of two states. Null when the memory still has generation `ifNotSeq`. */
  async readMemory(address: number, offset: number, length: number, ifNotSeq = ALWAYS_READ, space: number = MemSpace.MEMORY): Promise<{ seq: number; data: Uint8Array } | null> {
    const r = await this.request(Cmd.MEM_READ, encodeMemRead(address, space, offset, length, ifNotSeq), [Status.NOT_MODIFIED])
    if (r.status === Status.NOT_MODIFIED) return null
    return { seq: view(r.data).getUint32(0, true), data: r.data.slice(4) }
  }

  /**
   * Writes device memory. Up to `chunk` bytes (BridgeInfo.maxAtomicWrite) are applied as one piece between two bus
   * transactions; a longer write is split, so the I2C master may see it half done.
   */
  async writeMemory(address: number, offset: number, data: Uint8Array, chunk: number, space: number = MemSpace.MEMORY): Promise<void> {
    for (let at = 0; at < data.length; at += chunk) {
      await this.request(Cmd.MEM_WRITE, encodeMemWrite(address, space, offset + at, data.subarray(at, Math.min(data.length, at + chunk))))
    }
  }
}
