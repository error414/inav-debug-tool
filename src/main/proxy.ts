import net from 'node:net'
import dgram from 'node:dgram'
import { performance } from 'node:perf_hooks'
import { MspStreamSplitter, type Segment } from '@shared/msp'
import type { Direction, InjectRequest, SessionConfig, SessionStatus, WireEntry } from '@shared/types'
import { connectLink, type Link } from './link'

/** How long a partial MSP frame may sit in the splitter before it is passed on as raw bytes. */
const PARTIAL_FRAME_TIMEOUT_MS = 60
const FC_RECONNECT_MS = 700
const SWALLOW_TIMEOUT_MS = 2000
const ENTRY_BATCH_MS = 30

export interface ProxyEvents {
  entries(entries: WireEntry[]): void
  status(status: SessionStatus): void
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export class ProxySession {
  private config: SessionConfig | null = null
  private running = false

  private fcLink: Link | null = null
  private fcState: SessionStatus['fc'] = 'off'
  private fcError: string | null = null
  private fcTimer: NodeJS.Timeout | null = null
  /** Bumped on every (re)start so callbacks of older links can be ignored. */
  private generation = 0

  private tcpServer: net.Server | null = null
  private tcpClient: net.Socket | null = null
  private udpSocket: dgram.Socket | null = null
  private udpPeer: { address: string; port: number } | null = null
  private netState: SessionStatus['net'] = 'off'
  private netError: string | null = null

  private splitters: Record<Direction, MspStreamSplitter> = {
    toFc: new MspStreamSplitter(),
    toCfg: new MspStreamSplitter()
  }
  private flushTimers: Record<Direction, NodeJS.Timeout | null> = { toFc: null, toCfg: null }

  private swallow: { code: number; expires: number }[] = []
  private bytesToFc = 0
  private bytesToCfg = 0

  private nextId = 1
  private batch: WireEntry[] = []
  private batchTimer: NodeJS.Timeout | null = null
  private statusTimer: NodeJS.Timeout | null = null

  constructor(private events: ProxyEvents) {}

  /** Id the next captured entry will get. */
  get nextEntryId(): number {
    return this.nextId
  }

  status(): SessionStatus {
    return {
      running: this.running,
      config: this.config,
      fc: this.fcState,
      fcError: this.fcError,
      net: this.netState,
      netPeer: this.tcpClient
        ? `${this.tcpClient.remoteAddress}:${this.tcpClient.remotePort}`
        : this.udpPeer
          ? `${this.udpPeer.address}:${this.udpPeer.port}`
          : null,
      netError: this.netError,
      bytesToFc: this.bytesToFc,
      bytesToCfg: this.bytesToCfg
    }
  }

  async start(config: SessionConfig): Promise<SessionStatus> {
    await this.stop()
    this.config = config
    this.generation++
    this.bytesToFc = 0
    this.bytesToCfg = 0
    this.netError = null
    this.fcError = null
    this.swallow = []
    this.splitters = { toFc: new MspStreamSplitter(), toCfg: new MspStreamSplitter() }

    try {
      if (config.net?.proto === 'tcp') await this.startTcp(config.net)
      else if (config.net) await this.startUdp(config.net)
    } catch (e) {
      this.netError = errText(e)
      this.closeNet()
      this.emitStatus()
      throw e
    }

    this.running = true
    this.netState = config.net ? 'listening' : 'off'
    this.statusTimer = setInterval(() => this.emitStatus(), 1000)
    this.openFc()
    this.emitStatus()
    return this.status()
  }

  async stop(): Promise<SessionStatus> {
    this.running = false
    this.generation++
    if (this.statusTimer) clearInterval(this.statusTimer)
    this.statusTimer = null
    if (this.fcTimer) clearTimeout(this.fcTimer)
    this.fcTimer = null
    for (const dir of ['toFc', 'toCfg'] as const) {
      const t = this.flushTimers[dir]
      if (t) clearTimeout(t)
      this.flushTimers[dir] = null
    }
    this.fcLink?.close()
    this.fcLink = null
    this.fcState = 'off'
    this.closeNet()
    this.flushBatch()
    this.emitStatus()
    return this.status()
  }

  inject(req: InjectRequest): { ok: boolean; error?: string } {
    if (!this.running) return { ok: false, error: 'Session is not running' }
    const bytes = Uint8Array.from(req.bytes)
    const dir: Direction = req.target === 'fc' ? 'toFc' : 'toCfg'
    if (req.target === 'fc' && !this.fcLink) return { ok: false, error: 'Flight controller is not connected' }
    if (req.target === 'cfg' && !this.hasPeer()) return { ok: false, error: 'Configurator is not connected' }

    // A dedicated splitter: the stream splitters may be in the middle of a frame.
    const splitter = new MspStreamSplitter()
    const segments = [...splitter.feed(bytes), ...splitter.flush()]
    for (const seg of segments) {
      if (req.target === 'fc' && req.swallowReply && seg.kind === 'msp' && seg.frame.type === 'request') {
        this.swallow.push({ code: seg.frame.code, expires: Date.now() + SWALLOW_TIMEOUT_MS })
      }
      this.log(dir, seg, { injected: true, swallowed: false, forwarded: true })
    }
    if (req.target === 'fc') this.writeFc(bytes)
    else this.writeCfg(bytes)
    return { ok: true }
  }

  // ---------------------------------------------------------------- FC side

  private openFc(): void {
    const config = this.config
    if (!this.running || !config) return
    const gen = this.generation
    const fc = config.fc
    if (fc.kind === 'none') {
      this.fcState = 'off'
      return
    }
    if (this.fcState !== 'reconnecting') this.fcState = 'connecting'

    const onOpen = (link: Link): void => {
      if (gen !== this.generation) return link.close()
      this.fcLink = link
      this.fcState = 'open'
      this.fcError = null
      this.emitStatus()
    }
    const onLost = (reason: string | null): void => {
      if (gen !== this.generation) return
      const wasOpen = this.fcState === 'open'
      this.fcLink = null
      this.fcState = 'reconnecting'
      if (reason) this.fcError = reason
      else if (wasOpen) this.fcError = 'Connection closed'
      if (wasOpen) {
        this.flushSplitter('toCfg')
        if (config.dropClientOnFcLoss && this.tcpClient) this.tcpClient.destroy()
      }
      this.emitStatus()
      if (this.fcTimer) clearTimeout(this.fcTimer)
      this.fcTimer = setTimeout(() => this.openFc(), FC_RECONNECT_MS)
    }
    const onData = (data: Uint8Array): void => {
      if (gen === this.generation) this.onFcData(data)
    }

    connectLink(fc, { onOpen, onData, onLost })
  }

  private writeFc(data: Uint8Array): boolean {
    if (!this.fcLink) return false
    this.fcLink.write(data)
    this.bytesToFc += data.length
    return true
  }

  private onFcData(data: Uint8Array): void {
    this.handleSegments('toCfg', this.splitters.toCfg.feed(data))
    this.armFlush('toCfg')
  }

  // ------------------------------------------------------ configurator side

  private startTcp(listen: NonNullable<SessionConfig['net']>): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        // Only one configurator at a time; the newest connection wins.
        this.tcpClient?.destroy()
        this.tcpClient = sock
        this.netState = 'connected'
        this.splitters.toFc = new MspStreamSplitter()
        sock.setNoDelay(true)
        sock.on('data', (d) => {
          if (this.tcpClient === sock) this.onCfgData(d as Buffer)
        })
        sock.on('error', () => undefined)
        sock.on('close', () => {
          if (this.tcpClient !== sock) return
          this.tcpClient = null
          this.flushSplitter('toFc')
          this.netState = this.running ? 'listening' : 'off'
          this.emitStatus()
        })
        this.emitStatus()
      })
      server.once('error', reject)
      server.listen(listen.port, listen.host, () => {
        server.off('error', reject)
        server.on('error', (e) => {
          this.netError = errText(e)
          this.emitStatus()
        })
        this.tcpServer = server
        resolve()
      })
    })
  }

  private startUdp(listen: NonNullable<SessionConfig['net']>): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4')
      sock.once('error', reject)
      sock.on('message', (msg, rinfo) => {
        if (rinfo.port === listen.port && rinfo.address === listen.host) {
          // The sender's source address is our own listening address, so a reply would come straight back to us.
          // INAV Configurator does this: it binds the port number it connects to (js/main/udp.js).
          if (!this.netError) {
            this.netError = `A UDP client on this computer sends from ${rinfo.address}:${rinfo.port}, the very address this app listens on, so replies cannot reach it. INAV Configurator binds the port it connects to: listen on 127.0.0.2 and connect it to udp://127.0.0.2:${listen.port}.`
            this.emitStatus()
          }
          return
        }
        const peer = this.udpPeer
        if (!peer || peer.address !== rinfo.address || peer.port !== rinfo.port) {
          this.udpPeer = { address: rinfo.address, port: rinfo.port }
          this.netState = 'connected'
          this.emitStatus()
        }
        this.onCfgData(msg)
      })
      sock.bind(listen.port, listen.host, () => {
        sock.off('error', reject)
        sock.on('error', (e) => {
          this.netError = errText(e)
          this.emitStatus()
        })
        this.udpSocket = sock
        resolve()
      })
    })
  }

  private closeNet(): void {
    this.tcpClient?.destroy()
    this.tcpClient = null
    this.tcpServer?.close()
    this.tcpServer = null
    try {
      this.udpSocket?.close()
    } catch {
      // already closed
    }
    this.udpSocket = null
    this.udpPeer = null
    this.netState = 'off'
  }

  private hasPeer(): boolean {
    return !!this.tcpClient || (!!this.udpSocket && !!this.udpPeer)
  }

  private writeCfg(data: Uint8Array): boolean {
    if (this.tcpClient) {
      this.tcpClient.write(data)
    } else if (this.udpSocket && this.udpPeer) {
      this.udpSocket.send(data, this.udpPeer.port, this.udpPeer.address)
    } else {
      return false
    }
    this.bytesToCfg += data.length
    return true
  }

  private onCfgData(data: Uint8Array): void {
    this.handleSegments('toFc', this.splitters.toFc.feed(data))
    this.armFlush('toFc')
  }

  // ---------------------------------------------------------------- common

  private handleSegments(dir: Direction, segments: Segment[]): void {
    for (const seg of segments) {
      const bytes = seg.kind === 'msp' ? seg.frame.raw : seg.bytes
      if (dir === 'toCfg' && seg.kind === 'msp' && seg.frame.type !== 'request' && this.takeSwallow(seg.frame.code)) {
        this.log(dir, seg, { injected: false, swallowed: true, forwarded: false })
        continue
      }
      const forwarded = dir === 'toFc' ? this.writeFc(bytes) : this.writeCfg(bytes)
      this.log(dir, seg, { injected: false, swallowed: false, forwarded })
    }
  }

  private takeSwallow(code: number): boolean {
    const now = Date.now()
    this.swallow = this.swallow.filter((s) => s.expires > now)
    const idx = this.swallow.findIndex((s) => s.code === code)
    if (idx < 0) return false
    this.swallow.splice(idx, 1)
    return true
  }

  private armFlush(dir: Direction): void {
    const existing = this.flushTimers[dir]
    if (existing) clearTimeout(existing)
    this.flushTimers[dir] = null
    if (this.splitters[dir].pendingLength === 0) return
    this.flushTimers[dir] = setTimeout(() => {
      this.flushTimers[dir] = null
      this.flushSplitter(dir)
      this.armFlush(dir)
    }, PARTIAL_FRAME_TIMEOUT_MS)
  }

  private flushSplitter(dir: Direction): void {
    this.handleSegments(dir, this.splitters[dir].flush())
  }

  private log(
    dir: Direction,
    seg: Segment,
    flags: Pick<WireEntry, 'injected' | 'swallowed' | 'forwarded'>
  ): void {
    const base = { id: this.nextId++, ts: performance.timeOrigin + performance.now(), dir, ...flags }
    if (seg.kind === 'msp') {
      const f = seg.frame
      this.batch.push({
        ...base,
        kind: 'msp',
        raw: f.raw,
        proto: f.proto,
        type: f.type,
        code: f.code,
        flags: f.flags,
        payload: f.payload,
        crcOk: f.crcOk
      })
    } else {
      this.batch.push({ ...base, kind: 'raw', raw: seg.bytes })
    }
    if (!this.batchTimer) this.batchTimer = setTimeout(() => this.flushBatch(), ENTRY_BATCH_MS)
  }

  private flushBatch(): void {
    if (this.batchTimer) clearTimeout(this.batchTimer)
    this.batchTimer = null
    if (this.batch.length === 0) return
    const batch = this.batch
    this.batch = []
    this.events.entries(batch)
  }

  private emitStatus(): void {
    this.events.status(this.status())
  }
}
