import type { FcLinkConfig, FcState } from './types'

export interface LatLon {
  lat: number
  lon: number
}

/** MAVLink ADSB_FLAGS. INAV drops a vehicle unless VALID_COORDS and VALID_ALTITUDE are both set. */
export const ADSB_FLAGS = [
  { bit: 1, name: 'Coordinates valid', required: true },
  { bit: 2, name: 'Altitude valid', required: true },
  { bit: 4, name: 'Heading valid' },
  { bit: 8, name: 'Velocity valid' },
  { bit: 16, name: 'Callsign valid' },
  { bit: 32, name: 'Squawk valid' },
  { bit: 64, name: 'Simulated' },
  { bit: 128, name: 'Vertical velocity valid' },
  { bit: 256, name: 'Baro valid' },
  { bit: 32768, name: 'Source UAT' }
] as const

export const DEFAULT_ADSB_FLAGS = 1 | 2 | 4 | 8 | 16 | 32 | 128

/** MAVLink ADSB_EMITTER_TYPE. */
export const EMITTER_TYPES = [
  'No info',
  'Light',
  'Small',
  'Large',
  'High vortex large',
  'Heavy',
  'Highly manoeuvrable',
  'Rotorcraft',
  'Unassigned',
  'Glider',
  'Lighter than air',
  'Parachute',
  'Ultralight',
  'Unassigned 2',
  'UAV',
  'Space',
  'Unassigned 3',
  'Emergency surface vehicle',
  'Service surface vehicle',
  'Point obstacle'
] as const

/** INAV limits (target/common.h, io/adsb.h): worth showing because they decide what the FC keeps. */
export const INAV_MAX_ADSB_VEHICLES = 5
export const INAV_ADSB_LIMIT_M = 64_000
export const INAV_ADSB_MAX_TSLC = 10

export type RouteMode = 'loop' | 'pingpong' | 'once'

export interface AdsbVehicleConfig {
  id: string
  enabled: boolean
  callsign: string
  /** 24-bit ICAO address; 0 is ignored by INAV. */
  icao: number
  emitterType: number
  altitudeM: number
  /** 0 = pressure (QNH), 1 = geometric. */
  altitudeType: number
  /** Ground speed along the route. */
  speedMs: number
  /** Reported climb rate; the simulated altitude itself stays constant. */
  verticalSpeedMs: number
  squawk: number
  /** First point is the start position. A single point means a stationary aircraft. */
  route: LatLon[]
  routeMode: RouteMode
  /** Reported heading while the aircraft has no route to follow. */
  headingDeg: number
  tslc: number
  flags: number
}

/** The part of an aircraft that a preset fills in (everything but its position). */
export type AdsbPresetValues = Pick<AdsbVehicleConfig, 'callsign' | 'icao' | 'emitterType' | 'altitudeM' | 'speedMs' | 'verticalSpeedMs' | 'squawk'>

export interface AdsbPreset extends AdsbPresetValues {
  name: string
}

const kmh = (v: number): number => v / 3.6

/** Made-up aircraft for quick form filling. Callsigns and ICAO addresses are fictional. */
export const BUILTIN_PRESETS: AdsbPreset[] = [
  { name: 'Airliner (A320)', callsign: 'TST1234', icao: 0x4a1b2c, emitterType: 3, altitudeM: 10500, speedMs: kmh(830), verticalSpeedMs: 0, squawk: 0o2000 },
  { name: 'Heavy jet (B777)', callsign: 'TST9HV', icao: 0x4a1b2d, emitterType: 5, altitudeM: 11800, speedMs: kmh(900), verticalSpeedMs: 0, squawk: 0o2000 },
  { name: 'Airliner on approach', callsign: 'TST55A', icao: 0x4a1b2e, emitterType: 3, altitudeM: 900, speedMs: kmh(260), verticalSpeedMs: -3.5, squawk: 0o4321 },
  { name: 'Light aircraft (C172)', callsign: 'OKTST', icao: 0x49f001, emitterType: 1, altitudeM: 750, speedMs: kmh(190), verticalSpeedMs: 0, squawk: 0o7000 },
  { name: 'Business jet', callsign: 'TSTJET', icao: 0x49f002, emitterType: 2, altitudeM: 7600, speedMs: kmh(720), verticalSpeedMs: 5, squawk: 0o2000 },
  { name: 'Rescue helicopter', callsign: 'RESCUE1', icao: 0x49f003, emitterType: 7, altitudeM: 350, speedMs: kmh(220), verticalSpeedMs: 0, squawk: 0o0020 },
  { name: 'Glider', callsign: 'GLD42', icao: 0x49f004, emitterType: 9, altitudeM: 1300, speedMs: kmh(95), verticalSpeedMs: 1.5, squawk: 0o7000 },
  { name: 'Ultralight', callsign: 'OKUL01', icao: 0x49f005, emitterType: 12, altitudeM: 450, speedMs: kmh(130), verticalSpeedMs: 0, squawk: 0o7000 },
  { name: 'Hot-air balloon', callsign: 'BALLOON', icao: 0x49f006, emitterType: 10, altitudeM: 600, speedMs: kmh(15), verticalSpeedMs: 0.5, squawk: 0o7000 },
  { name: 'Paraglider', callsign: 'PARA7', icao: 0x49f007, emitterType: 11, altitudeM: 900, speedMs: kmh(36), verticalSpeedMs: -1, squawk: 0o7000 },
  { name: 'UAV', callsign: 'UAV001', icao: 0x49f008, emitterType: 14, altitudeM: 120, speedMs: kmh(60), verticalSpeedMs: 0, squawk: 0o7000 },
  { name: 'Fighter jet', callsign: 'VIPER21', icao: 0x49f009, emitterType: 6, altitudeM: 6000, speedMs: kmh(1100), verticalSpeedMs: 20, squawk: 0o0001 },
  { name: 'Emergency (squawk 7700)', callsign: 'MAYDAY7', icao: 0x49f00a, emitterType: 1, altitudeM: 1500, speedMs: kmh(210), verticalSpeedMs: -4, squawk: 0o7700 },
  { name: 'Low and slow (collision test)', callsign: 'NEAR01', icao: 0x49f00b, emitterType: 1, altitudeM: 150, speedMs: kmh(140), verticalSpeedMs: 0, squawk: 0o7000 }
]

export function randomIcao(): number {
  return 0x400000 + Math.floor(Math.random() * 0x3fffff)
}

export function newVehicle(position: LatLon, preset: AdsbPresetValues = BUILTIN_PRESETS[3]): AdsbVehicleConfig {
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    enabled: true,
    callsign: preset.callsign,
    icao: preset.icao,
    emitterType: preset.emitterType,
    altitudeM: preset.altitudeM,
    altitudeType: 0,
    speedMs: preset.speedMs,
    verticalSpeedMs: preset.verticalSpeedMs,
    squawk: preset.squawk,
    route: [position],
    routeMode: 'loop',
    headingDeg: 0,
    tslc: 1,
    flags: DEFAULT_ADSB_FLAGS
  }
}

// ------------------------------------------------------------------ geodesy

const EARTH_RADIUS_M = 6_371_000
const rad = (deg: number): number => (deg * Math.PI) / 180
const deg = (r: number): number => (r * 180) / Math.PI

export function distanceM(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat)
  const dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Initial bearing from a to b, degrees 0-360 clockwise from north. */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const dLon = rad(b.lon - a.lon)
  const y = Math.sin(dLon) * Math.cos(rad(b.lat))
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon)
  return (deg(Math.atan2(y, x)) + 360) % 360
}

/** Point reached from `a` after `metres` on the given bearing. */
export function destination(a: LatLon, bearing: number, metres: number): LatLon {
  const d = metres / EARTH_RADIUS_M
  const b = rad(bearing)
  const lat1 = rad(a.lat)
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b))
  const lon2 = rad(a.lon) + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2))
  return { lat: deg(lat2), lon: ((deg(lon2) + 540) % 360) - 180 }
}

export interface VehicleState extends LatLon {
  id: string
  headingDeg: number
  /** Ground speed right now (zero once a one-way route is finished). */
  speedMs: number
}

/** Total length of the path the aircraft flies in one cycle of its route mode. */
export function routeLengthM(route: LatLon[], mode: RouteMode): number {
  let open = 0
  for (let i = 1; i < route.length; i++) open += distanceM(route[i - 1], route[i])
  if (route.length < 2) return 0
  return mode === 'loop' && route.length > 2 ? open + distanceM(route[route.length - 1], route[0]) : open
}

/** Where an aircraft is after travelling `travelledM` metres along its route. */
export function vehicleStateAt(v: AdsbVehicleConfig, travelledM: number): VehicleState {
  const route = v.route
  if (route.length === 0) return { id: v.id, lat: 0, lon: 0, headingDeg: v.headingDeg, speedMs: 0 }
  if (route.length === 1 || v.speedMs <= 0) return { id: v.id, ...route[0], headingDeg: v.headingDeg, speedMs: 0 }

  // Build the list of legs for one cycle.
  const points = [...route]
  if (v.routeMode === 'loop' && route.length > 2) points.push(route[0])
  else if (v.routeMode === 'pingpong' || (v.routeMode === 'loop' && route.length === 2)) for (let i = route.length - 2; i >= 0; i--) points.push(route[i])

  const legs = points.slice(1).map((p, i) => distanceM(points[i], p))
  const total = legs.reduce((a, b) => a + b, 0)
  if (total <= 0) return { id: v.id, ...route[0], headingDeg: v.headingDeg, speedMs: 0 }

  let along = travelledM
  if (v.routeMode === 'once') {
    if (along >= total) {
      const last = points[points.length - 1]
      return { id: v.id, ...last, headingDeg: bearingDeg(points[points.length - 2], last), speedMs: 0 }
    }
  } else {
    along %= total
  }
  for (let i = 0; i < legs.length; i++) {
    if (along <= legs[i] || i === legs.length - 1) {
      const heading = legs[i] > 0 ? bearingDeg(points[i], points[i + 1]) : v.headingDeg
      return { id: v.id, ...destination(points[i], heading, Math.min(along, legs[i])), headingDeg: heading, speedMs: v.speedMs }
    }
    along -= legs[i]
  }
  return { id: v.id, ...route[0], headingDeg: v.headingDeg, speedMs: 0 }
}

// ------------------------------------------------------------ simulator API

export interface AdsbSimSettings {
  link: FcLinkConfig
  mavlinkVersion: 1 | 2
  /** MAVLink system / component id the simulated receiver uses. */
  sysid: number
  compid: number
  sendHeartbeat: boolean
  /** ADSB_VEHICLE messages per aircraft per second. */
  rateHz: number
}

export interface AdsbSimStatus {
  running: boolean
  link: FcState
  linkError: string | null
  heartbeatsSent: number
  vehicleMessagesSent: number
  bytesSent: number
  bytesReceived: number
  /** Epoch ms of the last HEARTBEAT received from the flight controller, if any. */
  fcHeartbeatAt: number | null
  /** Position from the FC's own MAVLink telemetry, if it sends one. */
  fcPosition: (LatLon & { altitudeM: number }) | null
  vehicles: VehicleState[]
}

export const idleAdsbStatus: AdsbSimStatus = {
  running: false,
  link: 'off',
  linkError: null,
  heartbeatsSent: 0,
  vehicleMessagesSent: 0,
  bytesSent: 0,
  bytesReceived: 0,
  fcHeartbeatAt: null,
  fcPosition: null,
  vehicles: []
}
