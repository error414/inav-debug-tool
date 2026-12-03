import { idleAdsbStatus, vehicleStateAt, type AdsbSimSettings, type AdsbSimStatus, type AdsbVehicleConfig, type VehicleState } from '@shared/adsb'
import {
  adsbVehiclePayload,
  encodeMavlink,
  heartbeatPayload,
  MAV_AUTOPILOT_INVALID,
  MAV_STATE_ACTIVE,
  MAV_TYPE_ADSB,
  MavlinkParser,
  MSG_ADSB_VEHICLE,
  MSG_HEARTBEAT,
  positionFromFrame
} from '@shared/mavlink'
import { connectLink, type Link } from './link'

const TICK_MS = 200
const RECONNECT_MS = 700
const HEARTBEAT_MS = 1000

/**
 * Pretends to be an ADS-B receiver wired to a flight controller UART: sends a MAVLink HEARTBEAT
 * (MAV_TYPE_ADSB) once a second and an ADSB_VEHICLE message for every simulated aircraft.
 */
export class AdsbSimulator {
  private settings: AdsbSimSettings | null = null
  private vehicles: AdsbVehicleConfig[] = []
  /** Metres each aircraft has flown along its route so far. */
  private travelled = new Map<string, number>()
  /** Time the next ADSB_VEHICLE of each aircraft is due. */
  private nextSend = new Map<string, number>()

  private running = false
  private generation = 0
  private link: Link | null = null
  private abortLink: (() => void) | null = null
  private linkState: AdsbSimStatus['link'] = 'off'
  private linkError: string | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private tickTimer: NodeJS.Timeout | null = null
  private lastTick = 0
  private nextHeartbeat = 0
  private seq = 0
  private parser = new MavlinkParser()
  private counters = { heartbeatsSent: 0, vehicleMessagesSent: 0, bytesSent: 0, bytesReceived: 0 }
  private fcHeartbeatAt: number | null = null
  private fcPosition: AdsbSimStatus['fcPosition'] = null

  constructor(private onStatus: (status: AdsbSimStatus) => void) {}

  status(): AdsbSimStatus {
    if (!this.running) return { ...idleAdsbStatus, linkError: this.linkError, vehicles: this.states() }
    return {
      running: true,
      link: this.linkState,
      linkError: this.linkError,
      ...this.counters,
      fcHeartbeatAt: this.fcHeartbeatAt,
      fcPosition: this.fcPosition,
      vehicles: this.states()
    }
  }

  private states(): VehicleState[] {
    return this.vehicles.filter((v) => v.route.length > 0).map((v) => vehicleStateAt(v, this.travelled.get(v.id) ?? 0))
  }

  /** Replaces the aircraft list; aircraft that already fly keep their progress along the route. */
  setVehicles(vehicles: AdsbVehicleConfig[]): AdsbSimStatus {
    this.vehicles = vehicles
    const ids = new Set(vehicles.map((v) => v.id))
    for (const id of this.travelled.keys()) if (!ids.has(id)) this.travelled.delete(id)
    for (const id of this.nextSend.keys()) if (!ids.has(id)) this.nextSend.delete(id)
    return this.status()
  }

  /** Puts every aircraft back at the start of its route. */
  resetPositions(): AdsbSimStatus {
    this.travelled.clear()
    const status = this.status()
    this.onStatus(status)
    return status
  }

  start(settings: AdsbSimSettings, vehicles: AdsbVehicleConfig[]): AdsbSimStatus {
    this.stop()
    if (settings.link.kind === 'none') throw new Error('No flight controller link selected')
    this.settings = settings
    this.setVehicles(vehicles)
    this.running = true
    this.generation++
    this.linkError = null
    this.counters = { heartbeatsSent: 0, vehicleMessagesSent: 0, bytesSent: 0, bytesReceived: 0 }
    this.fcHeartbeatAt = null
    this.fcPosition = null
    this.parser = new MavlinkParser()
    this.lastTick = Date.now()
    this.nextHeartbeat = 0
    this.nextSend.clear()
    this.open()
    this.tickTimer = setInterval(() => this.tick(), TICK_MS)
    return this.status()
  }

  stop(): AdsbSimStatus {
    this.running = false
    this.generation++
    if (this.tickTimer) clearInterval(this.tickTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.tickTimer = this.reconnectTimer = null
    this.abortLink?.()
    this.abortLink = this.link = null
    this.linkState = 'off'
    const status = this.status()
    this.onStatus(status)
    return status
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
        this.linkError = null
        this.onStatus(this.status())
      },
      onData: (data) => {
        if (gen === this.generation) this.receive(data)
      },
      onLost: (reason) => {
        if (gen !== this.generation) return
        const wasOpen = this.linkState === 'open'
        this.link = null
        this.linkState = 'reconnecting'
        if (reason) this.linkError = reason
        else if (wasOpen) this.linkError = 'Connection closed'
        this.onStatus(this.status())
        this.reconnectTimer = setTimeout(() => this.open(), RECONNECT_MS)
      }
    })
  }

  /** The FC talks MAVLink telemetry on the same port; use it to show that it is alive and where it is. */
  private receive(data: Uint8Array): void {
    this.counters.bytesReceived += data.length
    for (const frame of this.parser.feed(data)) {
      if (frame.msgid === MSG_HEARTBEAT) this.fcHeartbeatAt = Date.now()
      const position = positionFromFrame(frame)
      if (position) this.fcPosition = position
    }
  }

  private send(msgid: number, payload: Uint8Array): void {
    const settings = this.settings
    if (!this.link || !settings) return
    const frame = encodeMavlink({ version: settings.mavlinkVersion, seq: this.seq, sysid: settings.sysid, compid: settings.compid, msgid }, payload)
    this.seq = (this.seq + 1) & 0xff
    this.link.write(frame)
    this.counters.bytesSent += frame.length
  }

  private tick(): void {
    const settings = this.settings
    if (!this.running || !settings) return
    const now = Date.now()
    const dt = Math.min(2, (now - this.lastTick) / 1000)
    this.lastTick = now

    // Aircraft keep flying while the link is down, like the real ones would.
    for (const v of this.vehicles) {
      if (v.enabled && v.route.length > 1) this.travelled.set(v.id, (this.travelled.get(v.id) ?? 0) + v.speedMs * dt)
    }

    if (this.link) {
      if (settings.sendHeartbeat && now >= this.nextHeartbeat) {
        this.nextHeartbeat = now + HEARTBEAT_MS
        this.send(MSG_HEARTBEAT, heartbeatPayload({ type: MAV_TYPE_ADSB, autopilot: MAV_AUTOPILOT_INVALID, baseMode: 0, customMode: 0, systemStatus: MAV_STATE_ACTIVE }))
        this.counters.heartbeatsSent++
      }
      const period = 1000 / Math.max(0.1, settings.rateHz)
      const enabled = this.vehicles.filter((v) => v.enabled && v.route.length > 0)
      enabled.forEach((v, index) => {
        // Spread the aircraft over the period instead of sending them all in one burst.
        const due = this.nextSend.get(v.id) ?? now + (index * period) / Math.max(1, enabled.length)
        if (now < due) return this.nextSend.set(v.id, due)
        this.nextSend.set(v.id, Math.max(due + period, now))
        const state = vehicleStateAt(v, this.travelled.get(v.id) ?? 0)
        this.send(
          MSG_ADSB_VEHICLE,
          adsbVehiclePayload({
            icao: v.icao,
            lat: state.lat,
            lon: state.lon,
            altitudeM: v.altitudeM,
            altitudeType: v.altitudeType,
            headingDeg: state.headingDeg,
            horVelocityMs: state.speedMs,
            verVelocityMs: v.verticalSpeedMs,
            flags: v.flags,
            squawk: v.squawk,
            callsign: v.callsign,
            emitterType: v.emitterType,
            tslc: v.tslc
          })
        )
        this.counters.vehicleMessagesSent++
      })
    }
    this.onStatus(this.status())
  }
}
