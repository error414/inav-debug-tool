import type { AdsbSimSettings, AdsbSimStatus, AdsbVehicleConfig } from './adsb'
import type { I2cHoldLines } from './i2cBridge'
import type { I2cDeviceConfig, I2cMemorySnapshot, I2cSimSettings, I2cSimStatus, I2cTraceRecord } from './i2cDevices'

/** Physical direction of the bytes on the wire. */
export type Direction = 'toFc' | 'toCfg'

/** MSP direction character: `<` request, `>` response, `!` error response. */
export type MspType = 'request' | 'response' | 'error'

export type MspProto = 'v1' | 'v1jumbo' | 'v2' | 'v2overv1'

/** One item captured by the proxy: either a complete MSP frame or non-MSP bytes. */
export interface WireEntry {
  id: number
  /** Epoch milliseconds with sub-millisecond precision. */
  ts: number
  dir: Direction
  kind: 'msp' | 'raw'
  /** Complete bytes as seen on the wire (whole frame for MSP). */
  raw: Uint8Array
  proto?: MspProto
  type?: MspType
  code?: number
  flags?: number
  payload?: Uint8Array
  crcOk?: boolean
  /** Sent by the user from this app, not by the FC / configurator. */
  injected: boolean
  /** Reply to an injected request that was intentionally not forwarded to the configurator. */
  swallowed: boolean
  /** False when the other side was not connected, so the bytes went nowhere. */
  forwarded: boolean
}

export type FcLinkConfig =
  | { kind: 'serial'; path: string; baudRate: number }
  | { kind: 'tcp'; host: string; port: number }
  | { kind: 'none' }

export interface SessionConfig {
  fc: FcLinkConfig
  /** Where the configurator connects; null runs the flight controller link alone (stand-alone debug log). */
  net: { proto: 'tcp' | 'udp'; host: string; port: number } | null
  /** Close the configurator TCP connection when the FC link drops (e.g. FC reboot). */
  dropClientOnFcLoss: boolean
}

export type FcState = 'off' | 'connecting' | 'open' | 'reconnecting'
export type NetState = 'off' | 'listening' | 'connected'

export interface SessionStatus {
  running: boolean
  config: SessionConfig | null
  fc: FcState
  fcError: string | null
  net: NetState
  netPeer: string | null
  netError: string | null
  bytesToFc: number
  bytesToCfg: number
}

export interface PortInfo {
  path: string
  label: string
}

export interface InjectRequest {
  target: 'fc' | 'cfg'
  bytes: Uint8Array
  /** For requests injected to the FC: do not forward the matching reply to the configurator. */
  swallowReply: boolean
}

export interface CustomDefinitions {
  fileName: string
  text: string
}

export interface McpSettings {
  enabled: boolean
  port: number
  /** Expose the tools that send MSP and start / stop the session, not only the read-only ones. */
  allowWrite: boolean
}

export interface McpStatus {
  settings: McpSettings
  running: boolean
  url: string
  error: string | null
}

export interface MspDebugApi {
  listPorts(): Promise<PortInfo[]>
  start(config: SessionConfig): Promise<SessionStatus>
  stop(): Promise<SessionStatus>
  getStatus(): Promise<SessionStatus>
  inject(req: InjectRequest): Promise<{ ok: boolean; error?: string }>
  onEntries(cb: (entries: WireEntry[]) => void): () => void
  onStatus(cb: (status: SessionStatus) => void): () => void
  pickDefinitions(): Promise<CustomDefinitions | null>
  getCustomDefinitions(): Promise<CustomDefinitions | null>
  setCustomDefinitions(defs: CustomDefinitions | null): Promise<void>
  saveFile(defaultName: string, content: string): Promise<boolean>
  getMcp(): Promise<McpStatus>
  setMcp(settings: McpSettings): Promise<McpStatus>
  /** Stand-alone debug log: a second session with only the flight controller link. */
  debugStart(fc: FcLinkConfig): Promise<SessionStatus>
  debugStop(): Promise<SessionStatus>
  debugStatus(): Promise<SessionStatus>
  debugSend(bytes: Uint8Array): Promise<{ ok: boolean; error?: string }>
  onDebugEntries(cb: (entries: WireEntry[]) => void): () => void
  onDebugStatus(cb: (status: SessionStatus) => void): () => void
  adsbStart(settings: AdsbSimSettings, vehicles: AdsbVehicleConfig[]): Promise<AdsbSimStatus>
  adsbStop(): Promise<AdsbSimStatus>
  /** Updates the simulated aircraft, also while the simulator is running. */
  adsbSetVehicles(vehicles: AdsbVehicleConfig[]): Promise<AdsbSimStatus>
  adsbResetPositions(): Promise<AdsbSimStatus>
  adsbStatus(): Promise<AdsbSimStatus>
  onAdsbStatus(cb: (status: AdsbSimStatus) => void): () => void
  /** Virtual I2C devices, simulated by the bridge (ESP32) wired to the flight controller's I2C bus. */
  i2cStart(settings: I2cSimSettings, devices: I2cDeviceConfig[]): Promise<I2cSimStatus>
  i2cStop(): Promise<I2cSimStatus>
  /** Updates the simulated devices, also while the simulator is running. */
  i2cSetDevices(devices: I2cDeviceConfig[]): Promise<I2cSimStatus>
  i2cSetTrace(on: boolean): Promise<I2cSimStatus>
  i2cSetListenOnly(on: boolean): Promise<I2cSimStatus>
  /** Pulls bus lines low between two transactions; `durationUs` 0 holds them until i2cReleaseHold(). Bridge firmware 0.14. */
  i2cHoldLines(lines: I2cHoldLines, durationUs: number): Promise<{ ok: boolean; error?: string }>
  i2cReleaseHold(): Promise<{ ok: boolean; error?: string }>
  /** The device list the main process has; it differs from the window's after the MCP server changed it. */
  i2cGetDevices(): Promise<I2cDeviceConfig[]>
  onI2cDevices(cb: (devices: I2cDeviceConfig[]) => void): () => void
  /** Writes memory of a simulated device; the flight controller never reads a half-written value. */
  i2cWriteMemory(id: string, offset: number, data: Uint8Array): Promise<{ ok: boolean; error?: string }>
  i2cStatus(): Promise<I2cSimStatus>
  /** Latest copy of the memory of every simulated device. */
  i2cMemory(): Promise<I2cMemorySnapshot[]>
  onI2cStatus(cb: (status: I2cSimStatus) => void): () => void
  onI2cMemory(cb: (snapshot: I2cMemorySnapshot) => void): () => void
  onI2cTrace(cb: (records: I2cTraceRecord[]) => void): () => void
}
