/** Minimal MAVLink v1 / v2 codec: just what an ADS-B receiver talking to INAV needs. */

export const MAVLINK_STX_V1 = 0xfe
export const MAVLINK_STX_V2 = 0xfd

export const MSG_HEARTBEAT = 0
export const MSG_GPS_RAW_INT = 24
export const MSG_GLOBAL_POSITION_INT = 33
export const MSG_ADSB_VEHICLE = 246

/** CRC_EXTRA and full payload length of the messages this app builds or validates. */
const KNOWN: Record<number, { crcExtra: number; length: number }> = {
  [MSG_HEARTBEAT]: { crcExtra: 50, length: 9 },
  [MSG_GPS_RAW_INT]: { crcExtra: 24, length: 30 },
  [MSG_GLOBAL_POSITION_INT]: { crcExtra: 104, length: 28 },
  [MSG_ADSB_VEHICLE]: { crcExtra: 184, length: 38 }
}

export const MAV_TYPE_ADSB = 27
export const MAV_AUTOPILOT_INVALID = 8
export const MAV_STATE_ACTIVE = 4
export const MAV_COMP_ID_ADSB = 156

/** CRC-16/MCRF4XX (X.25) as used by MAVLink. */
export function x25Accumulate(crc: number, byte: number): number {
  let tmp = byte ^ (crc & 0xff)
  tmp = (tmp ^ (tmp << 4)) & 0xff
  return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff
}

function x25(bytes: Uint8Array, from: number, to: number, crcExtra: number): number {
  let crc = 0xffff
  for (let i = from; i < to; i++) crc = x25Accumulate(crc, bytes[i])
  return x25Accumulate(crc, crcExtra)
}

export interface MavlinkHeader {
  version: 1 | 2
  seq: number
  sysid: number
  compid: number
  msgid: number
}

/** Frames a payload. MAVLink 2 drops trailing zero bytes of the payload, as the specification requires. */
export function encodeMavlink(header: MavlinkHeader, payload: Uint8Array): Uint8Array {
  const known = KNOWN[header.msgid]
  if (!known) throw new Error(`MAVLink message ${header.msgid} is not supported`)
  let length = payload.length
  if (header.version === 2) while (length > 1 && payload[length - 1] === 0) length--
  const headerLength = header.version === 2 ? 10 : 6
  const out = new Uint8Array(headerLength + length + 2)
  if (header.version === 2) {
    out.set([MAVLINK_STX_V2, length, 0, 0, header.seq & 0xff, header.sysid, header.compid, header.msgid & 0xff, (header.msgid >> 8) & 0xff, (header.msgid >> 16) & 0xff])
  } else {
    if (header.msgid > 255) throw new Error('MAVLink 1 cannot carry message ids above 255')
    out.set([MAVLINK_STX_V1, length, header.seq & 0xff, header.sysid, header.compid, header.msgid])
  }
  out.set(payload.subarray(0, length), headerLength)
  const crc = x25(out, 1, headerLength + length, known.crcExtra)
  out[headerLength + length] = crc & 0xff
  out[headerLength + length + 1] = crc >> 8
  return out
}

export interface HeartbeatFields {
  type: number
  autopilot: number
  baseMode: number
  customMode: number
  systemStatus: number
}

export function heartbeatPayload(f: HeartbeatFields): Uint8Array {
  const buf = new Uint8Array(9)
  const view = new DataView(buf.buffer)
  view.setUint32(0, f.customMode, true)
  buf[4] = f.type
  buf[5] = f.autopilot
  buf[6] = f.baseMode
  buf[7] = f.systemStatus
  buf[8] = 3 // mavlink_version
  return buf
}

export interface AdsbVehicleFields {
  icao: number
  /** Degrees. */
  lat: number
  lon: number
  altitudeM: number
  /** 0 = pressure (QNH), 1 = geometric. */
  altitudeType: number
  headingDeg: number
  horVelocityMs: number
  verVelocityMs: number
  flags: number
  squawk: number
  callsign: string
  emitterType: number
  /** Seconds since last communication. */
  tslc: number
}

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.round(v)))

/** ADSB_VEHICLE (#246) payload in wire order (fields sorted by size, as MAVLink does). */
export function adsbVehiclePayload(f: AdsbVehicleFields): Uint8Array {
  const buf = new Uint8Array(38)
  const view = new DataView(buf.buffer)
  view.setUint32(0, f.icao >>> 0, true)
  view.setInt32(4, clamp(f.lat * 1e7, -900000000, 900000000), true)
  view.setInt32(8, clamp(f.lon * 1e7, -1800000000, 1800000000), true)
  view.setInt32(12, clamp(f.altitudeM * 1000, -2147483648, 2147483647), true) // mm
  view.setUint16(16, clamp((((f.headingDeg % 360) + 360) % 360) * 100, 0, 35999), true) // cdeg
  view.setUint16(18, clamp(f.horVelocityMs * 100, 0, 65535), true) // cm/s
  view.setInt16(20, clamp(f.verVelocityMs * 100, -32768, 32767), true) // cm/s, positive up
  view.setUint16(22, f.flags & 0xffff, true)
  view.setUint16(24, f.squawk & 0xffff, true)
  buf[26] = f.altitudeType
  for (let i = 0; i < 8 && i < f.callsign.length; i++) buf[27 + i] = f.callsign.charCodeAt(i) & 0x7f
  buf[36] = f.emitterType
  buf[37] = clamp(f.tslc, 0, 255)
  return buf
}

export interface MavlinkFrame extends MavlinkHeader {
  /** Payload padded with zeros to the full message length when the message is known. */
  payload: Uint8Array
  /** True when the checksum was verified; null for messages whose CRC_EXTRA this app does not know. */
  crcOk: boolean | null
}

/** Incremental parser for a MAVLink byte stream (both protocol versions). */
export class MavlinkParser {
  private buf: number[] = []

  feed(chunk: Uint8Array): MavlinkFrame[] {
    for (const b of chunk) this.buf.push(b)
    const frames: MavlinkFrame[] = []
    for (;;) {
      // Resynchronise on a start byte.
      while (this.buf.length && this.buf[0] !== MAVLINK_STX_V1 && this.buf[0] !== MAVLINK_STX_V2) this.buf.shift()
      if (this.buf.length < 2) break
      const v2 = this.buf[0] === MAVLINK_STX_V2
      const headerLength = v2 ? 10 : 6
      const length = this.buf[1]
      const signed = v2 && this.buf.length >= 3 && (this.buf[2] & 1) === 1
      const total = headerLength + length + 2 + (signed ? 13 : 0)
      if (this.buf.length < Math.max(total, 3)) break
      const raw = Uint8Array.from(this.buf.slice(0, total))
      const msgid = v2 ? raw[7] | (raw[8] << 8) | (raw[9] << 16) : raw[5]
      const known = KNOWN[msgid]
      let crcOk: boolean | null = null
      if (known) {
        const crc = x25(raw, 1, headerLength + length, known.crcExtra)
        crcOk = raw[headerLength + length] === (crc & 0xff) && raw[headerLength + length + 1] === crc >> 8
      }
      if (crcOk === false) {
        // Not a real frame start: skip this byte and look again.
        this.buf.shift()
        continue
      }
      const payload = new Uint8Array(Math.max(length, known?.length ?? 0))
      payload.set(raw.subarray(headerLength, headerLength + length))
      frames.push({ version: v2 ? 2 : 1, seq: v2 ? raw[4] : raw[2], sysid: v2 ? raw[5] : raw[3], compid: v2 ? raw[6] : raw[4], msgid, payload, crcOk })
      this.buf.splice(0, total)
    }
    if (this.buf.length > 4096) this.buf.splice(0, this.buf.length - 4096)
    return frames
  }
}

export interface FcPosition {
  lat: number
  lon: number
  altitudeM: number
}

/** Position reported by the flight controller's own telemetry, when the frame carries one. */
export function positionFromFrame(frame: MavlinkFrame): FcPosition | null {
  const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength)
  let lat: number
  let lon: number
  let alt: number
  if (frame.msgid === MSG_GLOBAL_POSITION_INT) {
    lat = view.getInt32(4, true)
    lon = view.getInt32(8, true)
    alt = view.getInt32(12, true)
  } else if (frame.msgid === MSG_GPS_RAW_INT) {
    if (frame.payload[28] < 2) return null // no fix
    lat = view.getInt32(8, true)
    lon = view.getInt32(12, true)
    alt = view.getInt32(16, true)
  } else {
    return null
  }
  if (lat === 0 && lon === 0) return null
  return { lat: lat / 1e7, lon: lon / 1e7, altitudeM: alt / 1000 }
}
