import { describe, expect, it } from 'vitest'
import { bearingDeg, BUILTIN_PRESETS, destination, distanceM, newVehicle, routeLengthM, vehicleStateAt } from '@shared/adsb'
import {
  adsbVehiclePayload,
  encodeMavlink,
  heartbeatPayload,
  MAV_AUTOPILOT_INVALID,
  MAV_STATE_ACTIVE,
  MAV_TYPE_ADSB,
  MavlinkParser,
  MSG_ADSB_VEHICLE,
  MSG_GLOBAL_POSITION_INT,
  MSG_HEARTBEAT,
  positionFromFrame,
  x25Accumulate
} from '@shared/mavlink'
import { toHex } from '@shared/msp'

describe('MAVLink framing', () => {
  it('uses CRC-16/MCRF4XX (check value 0x6F91 for "123456789")', () => {
    let crc = 0xffff
    for (const c of '123456789') crc = x25Accumulate(crc, c.charCodeAt(0))
    expect(crc).toBe(0x6f91)
  })

  it('reproduces the reference MAVLink 1 heartbeat frame', () => {
    // Widely published example: quadrotor, ArduPilot, base mode 0x51, active, sequence 0x4E from system 1 / component 1.
    const payload = heartbeatPayload({ type: 2, autopilot: 3, baseMode: 0x51, customMode: 0, systemStatus: 4 })
    const frame = encodeMavlink({ version: 1, seq: 0x4e, sysid: 1, compid: 1, msgid: MSG_HEARTBEAT }, payload)
    expect(toHex(frame)).toBe('FE 09 4E 01 01 00 00 00 00 00 02 03 51 04 03 1C 7F')
  })

  it('builds the ADS-B receiver heartbeat INAV looks for', () => {
    const payload = heartbeatPayload({ type: MAV_TYPE_ADSB, autopilot: MAV_AUTOPILOT_INVALID, baseMode: 0, customMode: 0, systemStatus: MAV_STATE_ACTIVE })
    expect(Array.from(payload)).toEqual([0, 0, 0, 0, 27, 8, 0, 4, 3])
  })

  it('lays out ADSB_VEHICLE exactly like mavlink_msg_adsb_vehicle.h', () => {
    const p = adsbVehiclePayload({
      icao: 0x4a1b2c,
      lat: 50.1,
      lon: 14.25,
      altitudeM: 1234.5,
      altitudeType: 1,
      headingDeg: 270.5,
      horVelocityMs: 55.5,
      verVelocityMs: -2.5,
      flags: 0x1bf,
      squawk: 0o7000,
      callsign: 'OKTST',
      emitterType: 14,
      tslc: 2
    })
    const v = new DataView(p.buffer)
    expect(p.length).toBe(38)
    expect(v.getUint32(0, true)).toBe(0x4a1b2c)
    expect(v.getInt32(4, true)).toBe(501000000)
    expect(v.getInt32(8, true)).toBe(142500000)
    expect(v.getInt32(12, true)).toBe(1234500) // mm; INAV divides by 10 to get cm
    expect(v.getUint16(16, true)).toBe(27050) // centidegrees
    expect(v.getUint16(18, true)).toBe(5550) // cm/s
    expect(v.getInt16(20, true)).toBe(-250)
    expect(v.getUint16(22, true)).toBe(0x1bf)
    expect(v.getUint16(24, true)).toBe(0o7000)
    expect(p[26]).toBe(1)
    expect(String.fromCharCode(...p.subarray(27, 32))).toBe('OKTST')
    expect(Array.from(p.subarray(32, 36))).toEqual([0, 0, 0, 0])
    expect(p[36]).toBe(14)
    expect(p[37]).toBe(2)
  })

  it.each([1, 2] as const)('round-trips ADSB_VEHICLE through the parser (MAVLink %i)', (version) => {
    const payload = adsbVehiclePayload({ icao: 1, lat: -33.9, lon: 151.2, altitudeM: 300, altitudeType: 0, headingDeg: 90, horVelocityMs: 40, verVelocityMs: 0, flags: 3, squawk: 0, callsign: 'ABCDEFGH', emitterType: 1, tslc: 0 })
    const frame = encodeMavlink({ version, seq: 7, sysid: 1, compid: 156, msgid: MSG_ADSB_VEHICLE }, payload)
    // MAVLink 2 drops the trailing zero byte (tslc = 0) from the wire.
    expect(frame.length).toBe(version === 1 ? 6 + 38 + 2 : 10 + 37 + 2)
    const parser = new MavlinkParser()
    const noise = Uint8Array.of(0x00, 0x55, 0x03)
    const frames = [...parser.feed(noise), ...parser.feed(frame.subarray(0, 11)), ...parser.feed(frame.subarray(11))]
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ version, seq: 7, sysid: 1, compid: 156, msgid: MSG_ADSB_VEHICLE, crcOk: true })
    expect(Array.from(frames[0].payload)).toEqual(Array.from(payload))
  })

  it('reads the flight controller position from its telemetry', () => {
    const payload = new Uint8Array(28)
    const v = new DataView(payload.buffer)
    v.setInt32(4, 498200000, true)
    v.setInt32(8, 154700000, true)
    v.setInt32(12, 350000, true)
    const frame = encodeMavlink({ version: 2, seq: 0, sysid: 1, compid: 1, msgid: MSG_GLOBAL_POSITION_INT }, payload)
    const [parsed] = new MavlinkParser().feed(frame)
    expect(positionFromFrame(parsed)).toEqual({ lat: 49.82, lon: 15.47, altitudeM: 350 })
  })

  it('rejects frames with a bad checksum', () => {
    const frame = encodeMavlink({ version: 1, seq: 0, sysid: 1, compid: 1, msgid: MSG_HEARTBEAT }, heartbeatPayload({ type: 27, autopilot: 8, baseMode: 0, customMode: 0, systemStatus: 4 }))
    frame[8] ^= 0xff
    expect(new MavlinkParser().feed(frame)).toEqual([])
  })
})

describe('aircraft simulation', () => {
  const a = { lat: 50, lon: 14 }
  const north = destination(a, 0, 10_000)
  const east = destination(north, 90, 10_000)

  it('does basic geodesy', () => {
    expect(distanceM(a, north)).toBeCloseTo(10_000, 0)
    expect(bearingDeg(a, north)).toBeCloseTo(0, 3)
    expect(bearingDeg(north, east)).toBeCloseTo(90, 0)
  })

  it('keeps a single-waypoint aircraft in place with its own heading', () => {
    const v = { ...newVehicle(a), headingDeg: 123 }
    expect(vehicleStateAt(v, 5000)).toMatchObject({ lat: 50, lon: 14, headingDeg: 123, speedMs: 0 })
  })

  it('flies along the route and reports the leg heading', () => {
    const v = { ...newVehicle(a, BUILTIN_PRESETS[3]), route: [a, north, east], routeMode: 'once' as const }
    const first = vehicleStateAt(v, 2500)
    expect(distanceM(a, first)).toBeCloseTo(2500, 0)
    expect(first.headingDeg).toBeCloseTo(0, 1)
    const second = vehicleStateAt(v, 12_500)
    expect(distanceM(north, second)).toBeCloseTo(2500, 0)
    expect(second.headingDeg).toBeCloseTo(90, 0)
    // A one-way route ends at the last waypoint with zero speed.
    const end = vehicleStateAt(v, 1e6)
    expect(distanceM(east, end)).toBeLessThan(1)
    expect(end.speedMs).toBe(0)
  })

  it('loops and turns around', () => {
    const loop = { ...newVehicle(a), route: [a, north, east], routeMode: 'loop' as const }
    const lap = routeLengthM(loop.route, 'loop')
    expect(lap).toBeGreaterThan(30_000)
    expect(distanceM(vehicleStateAt(loop, lap + 100), vehicleStateAt(loop, 100))).toBeLessThan(0.5)

    const back = { ...loop, routeMode: 'pingpong' as const }
    const returning = vehicleStateAt(back, 20_000 + 2500)
    expect(distanceM(east, returning)).toBeCloseTo(2500, 0)
    expect(returning.headingDeg).toBeCloseTo(270, 0)
  })
})
