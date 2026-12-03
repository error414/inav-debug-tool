import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BUILTIN_PRESETS,
  distanceM,
  EMITTER_TYPES,
  idleAdsbStatus,
  INAV_ADSB_LIMIT_M,
  INAV_MAX_ADSB_VEHICLES,
  newVehicle,
  randomIcao,
  vehicleStateAt,
  type AdsbPreset,
  type AdsbSimSettings,
  type AdsbSimStatus,
  type AdsbVehicleConfig,
  type LatLon
} from '@shared/adsb'
import type { PortInfo } from '@shared/types'
import { LeaveDialog } from '../components/LeaveDialog'
import { Button, Checkbox, cx, FilterChip, Icon, IconButton, Menu, Segmented, SelectField, Snackbar, Switch, TextField, type MenuProps } from '../components/ui'
import { usePersistentState, useTick } from '../store/hooks'
import type { ThemeMode } from '../styles/theme'
import { AdsbMap, type MapView } from './AdsbMap'
import { VehicleForm } from './VehicleForm'

interface LinkSettings {
  fcKind: 'serial' | 'tcp'
  serialPath: string
  baudRate: string
  fcHost: string
  fcPort: string
  mavlinkVersion: '1' | '2'
  sendHeartbeat: boolean
  rateHz: string
  sysid: string
  compid: string
}

const defaultLink: LinkSettings = {
  fcKind: 'serial',
  serialPath: '',
  baudRate: '115200',
  fcHost: '127.0.0.1',
  fcPort: '5761',
  mavlinkVersion: '2',
  sendHeartbeat: true,
  rateHz: '1',
  sysid: '1',
  compid: '156'
}

const BAUD_RATES = ['9600', '19200', '38400', '57600', '115200', '230400', '460800', '921600']
const validPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) > 0 && Number(text) < 65536
const inRange = (text: string, min: number, max: number): boolean => text.trim() !== '' && Number.isFinite(Number(text)) && Number(text) >= min && Number(text) <= max

function toSimSettings(s: LinkSettings): AdsbSimSettings | string {
  let link: AdsbSimSettings['link']
  if (s.fcKind === 'serial') {
    if (!s.serialPath) return 'Select the serial port the flight controller UART is connected to'
    link = { kind: 'serial', path: s.serialPath, baudRate: Number(s.baudRate) || 115200 }
  } else {
    if (!s.fcHost.trim() || !validPort(s.fcPort)) return 'Enter the host and port of the flight controller'
    link = { kind: 'tcp', host: s.fcHost.trim(), port: Number(s.fcPort) }
  }
  if (!inRange(s.rateHz, 0.1, 10)) return 'Message rate must be between 0.1 and 10 per second'
  if (!inRange(s.sysid, 1, 255) || !inRange(s.compid, 1, 255)) return 'System and component id must be 1-255'
  return { link, mavlinkVersion: s.mavlinkVersion === '1' ? 1 : 2, sysid: Number(s.sysid), compid: Number(s.compid), sendHeartbeat: s.sendHeartbeat, rateHz: Number(s.rateHz) }
}

interface Props {
  theme: ThemeMode
  themeButton: ReactNode
  onBack: () => void
}

/** Simulated ADS-B receiver: fake air traffic on a map, sent to the flight controller over MAVLink. */
export function AdsbSimulator({ themeButton, onBack }: Props): ReactNode {
  const [link, setLink] = usePersistentState('adsb.link', defaultLink)
  const [vehicles, setVehicles] = usePersistentState<AdsbVehicleConfig[]>('adsb.vehicles', [])
  const [userPresets, setUserPresets] = usePersistentState<AdsbPreset[]>('adsb.presets', [])
  const [view, setView] = usePersistentState<MapView>('adsb.mapView', { lat: 49.82, lon: 15.47, zoom: 8 })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [drawRoute, setDrawRoute] = useState(true)
  const [status, setStatus] = useState<AdsbSimStatus>(idleAdsbStatus)
  const [ports, setPorts] = useState<PortInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [snack, setSnack] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuProps | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [focus, setFocus] = useState<{ token: number; target: LatLon | null }>({ token: 0, target: null })
  const lastLinkError = useRef<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  useTick(1000, status.running)

  const notify = useCallback((message: string) => setSnack(message), [])
  const closeSnack = useCallback(() => setSnack(null), [])
  const running = status.running
  const selected = vehicles.find((v) => v.id === selectedId) ?? null
  const setL = <K extends keyof LinkSettings>(key: K, value: LinkSettings[K]): void => setLink({ ...link, [key]: value })

  const refreshPorts = useCallback(async () => {
    try {
      setPorts(await window.mspDebug.listPorts())
    } catch {
      setPorts([])
    }
  }, [])

  useEffect(() => {
    void refreshPorts()
    const off = window.mspDebug.onAdsbStatus(setStatus)
    void window.mspDebug.adsbStatus().then(setStatus)
    return off
  }, [refreshPorts])

  useEffect(() => {
    if (!link.serialPath && ports.length > 0) setLink({ ...link, serialPath: ports[0].path })
  }, [ports, link, setLink])

  // The simulator in the main process always flies the aircraft as currently edited.
  useEffect(() => {
    void window.mspDebug.adsbSetVehicles(vehicles).then(setStatus)
  }, [vehicles])

  useEffect(() => {
    if (status.linkError && status.linkError !== lastLinkError.current && running) notify(`Flight controller link: ${status.linkError}`)
    lastLinkError.current = status.linkError
  }, [status.linkError, running, notify])

  // While stopped the main process reports the start positions; fall back to them before the first status arrives.
  const states = useMemo(() => (status.vehicles.length === vehicles.filter((v) => v.route.length > 0).length ? status.vehicles : vehicles.map((v) => vehicleStateAt(v, 0))), [status.vehicles, vehicles])

  const updateVehicle = (next: AdsbVehicleConfig): void => setVehicles(vehicles.map((v) => (v.id === next.id ? next : v)))

  const addVehicle = (preset: AdsbPreset): void => {
    // Give every aircraft its own address and callsign so INAV tracks them separately.
    const taken = vehicles.some((v) => v.icao === preset.icao)
    const vehicle = newVehicle({ lat: view.lat, lon: view.lon }, { ...preset, icao: taken ? randomIcao() : preset.icao })
    setVehicles([...vehicles, vehicle])
    setSelectedId(vehicle.id)
    setDrawRoute(true)
  }

  const start = async (): Promise<void> => {
    const settings = toSimSettings(link)
    if (typeof settings === 'string') return notify(settings)
    setBusy(true)
    try {
      setStatus(await window.mspDebug.adsbStart(settings, vehicles))
    } catch (e) {
      notify(`Could not start: ${(e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await window.mspDebug.adsbStop())
    } finally {
      setBusy(false)
    }
  }

  const portOptions = [
    ...(ports.length === 0 && !link.serialPath ? [{ value: '', label: 'No serial ports found' }] : []),
    ...(link.serialPath && !ports.some((p) => p.path === link.serialPath) ? [{ value: link.serialPath, label: `${link.serialPath} (not present)` }] : []),
    ...ports.map((p) => ({ value: p.path, label: p.label }))
  ]

  const enabledCount = vehicles.filter((v) => v.enabled).length
  const linkDot = status.link === 'open' ? 'ok' : status.link === 'off' ? '' : 'warn'
  const linkText = status.link === 'open' ? 'connected' : status.link === 'off' ? 'offline' : status.link === 'connecting' ? 'connecting' : 'reconnecting'
  const fcAlive = status.fcHeartbeatAt !== null && Date.now() - status.fcHeartbeatAt < 3500
  const selectedState = states.find((s) => s.id === selectedId)

  return (
    <div className="app">
      <header className="topbar">
        <IconButton icon="arrow_back" label="Back to the simulators" onClick={() => (running ? setLeaving(true) : onBack())} />
        <div className="brand">
          <Icon name="flight" />
          <span className="title-large">ADS-B simulator</span>
        </div>
        <span className="chip static" title={status.linkError ?? 'Link to the flight controller UART'}>
          <span className={cx('dot', linkDot)} />
          <Icon name="memory" className="sm" />
          Flight controller · {linkText}
        </span>
        {running && (
          <span className="chip static" title="MAVLink HEARTBEAT received from the flight controller. It only arrives when the FC sends MAVLink telemetry on this port.">
            <span className={cx('dot', fcAlive ? 'ok' : '')} />
            {fcAlive ? 'FC heartbeat received' : 'No FC heartbeat'}
          </span>
        )}
        {running && (
          <span className="chip static mono" title="Messages sent since the simulator was started">
            {status.heartbeatsSent} heartbeats · {status.vehicleMessagesSent} vehicles
          </span>
        )}
        <span className="spacer" />
        {themeButton}
      </header>

      <div className="connbar">
        <div className="connbar-fields">
          <div className="group">
            <span className="group-title label-large">
              <Icon name="memory" />
              Flight controller
            </span>
            <Segmented
              dense
              disabled={running}
              value={link.fcKind}
              onChange={(v) => setL('fcKind', v)}
              options={[
                { value: 'serial', label: 'Serial', title: 'USB-serial adapter wired to the flight controller UART' },
                { value: 'tcp', label: 'TCP', title: 'UART of INAV SITL exposed as a TCP port' }
              ]}
            />
            {link.fcKind === 'serial' ? (
              <>
                <SelectField label="Port" value={link.serialPath} onChange={(v) => setL('serialPath', v)} options={portOptions} disabled={running} style={{ width: 200 }} />
                <IconButton icon="refresh" label="Rescan serial ports" size="sm" onClick={() => void refreshPorts()} disabled={running} />
                <SelectField label="Baud rate" value={link.baudRate} onChange={(v) => setL('baudRate', v)} options={BAUD_RATES.map((b) => ({ value: b, label: b }))} disabled={running} style={{ width: 104 }} />
              </>
            ) : (
              <>
                <TextField label="Host" value={link.fcHost} onChange={(v) => setL('fcHost', v)} disabled={running} style={{ width: 150 }} />
                <TextField label="Port" value={link.fcPort} onChange={(v) => setL('fcPort', v)} disabled={running} invalid={!validPort(link.fcPort)} style={{ width: 80 }} />
              </>
            )}
          </div>
          <div className="group">
            <span className="group-title label-large">MAVLink</span>
            <Segmented
              dense
              disabled={running}
              value={link.mavlinkVersion}
              onChange={(v) => setL('mavlinkVersion', v)}
              options={[
                { value: '1', label: 'v1' },
                { value: '2', label: 'v2' }
              ]}
            />
            <Checkbox checked={link.sendHeartbeat} onChange={(v) => setL('sendHeartbeat', v)} disabled={running} label="Heartbeat" title="Send HEARTBEAT (type ADSB) once a second. INAV shows the receiver as detected only while heartbeats arrive." />
            <IconButton icon="tune" label="More MAVLink settings" size="sm" selected={advanced} onClick={() => setAdvanced(!advanced)} />
          </div>
          {advanced && (
            <div className="group">
              <TextField label="Rate" mono value={link.rateHz} onChange={(v) => setL('rateHz', v)} disabled={running} invalid={!inRange(link.rateHz, 0.1, 10)} style={{ width: 84 }} trailing={<span className="body-small muted">Hz</span>} fieldTitle="ADSB_VEHICLE messages per aircraft per second (0.1-10)" />
              <TextField label="System id" mono value={link.sysid} onChange={(v) => setL('sysid', v)} disabled={running} invalid={!inRange(link.sysid, 1, 255)} style={{ width: 84 }} />
              <TextField label="Component id" mono value={link.compid} onChange={(v) => setL('compid', v)} disabled={running} invalid={!inRange(link.compid, 1, 255)} style={{ width: 104 }} fieldTitle="156 = MAV_COMP_ID_ADSB" />
            </div>
          )}
        </div>
        {running ? (
          <Button variant="danger" icon="stop" onClick={() => void stop()} disabled={busy}>
            Stop
          </Button>
        ) : (
          <Button variant="success" icon="play_arrow" onClick={() => void start()} disabled={busy}>
            Start
          </Button>
        )}
      </div>

      <main className="adsb-main">
        <section className="pane">
          <div className="pane-head">
            <span className="title-medium grow">Aircraft · {vehicles.length}</span>
            <IconButton icon="restart_alt" label="Put all aircraft back at the start of their routes" size="sm" tone="warning" disabled={vehicles.length === 0} onClick={() => void window.mspDebug.adsbResetPositions().then(setStatus)} />
            <Button
              variant="tonal"
              dense
              icon="add"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                setMenu({
                  x: r.left,
                  y: r.bottom + 4,
                  onClose: () => setMenu(null),
                  items: [
                    { header: 'Add an aircraft at the centre of the map' },
                    ...BUILTIN_PRESETS.map((p) => ({ label: `${p.name} · ${p.callsign}`, icon: 'flight', onClick: () => addVehicle(p) })),
                    ...(userPresets.length ? ['divider' as const, { header: 'Your presets' }] : []),
                    ...userPresets.map((p) => ({ label: p.name, icon: 'bookmark', onClick: () => addVehicle(p) }))
                  ]
                })
              }}
            >
              Add
            </Button>
          </div>
          <div className="ac-list">
            {vehicles.map((v) => {
              const state = states.find((s) => s.id === v.id)
              const distance = state && status.fcPosition ? distanceM(state, status.fcPosition) : null
              return (
                <div key={v.id} role="button" tabIndex={0} className={cx('ac-item state', v.id === selectedId && 'selected', !v.enabled && 'off')} onClick={() => setSelectedId(v.id)} onKeyDown={(e) => e.key === 'Enter' && setSelectedId(v.id)}>
                  <Icon name="flight" className="fill" />
                  <div className="ac-text">
                    <div className="label-large mono">{v.callsign || '(no callsign)'}</div>
                    <div className="body-small muted">
                      {v.icao.toString(16).toUpperCase().padStart(6, '0')} · {EMITTER_TYPES[v.emitterType] ?? v.emitterType}
                    </div>
                    <div className="body-small muted">
                      {Math.round(v.altitudeM)} m · {Math.round(v.speedMs * 3.6)} km/h
                      {distance !== null && <span className={distance > INAV_ADSB_LIMIT_M ? 'error-text' : undefined}> · {(distance / 1000).toFixed(1)} km</span>}
                    </div>
                  </div>
                  <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    <Switch checked={v.enabled} onChange={(enabled) => updateVehicle({ ...v, enabled })} title={v.enabled ? 'Being sent to the flight controller' : 'Not sent'} />
                    <IconButton
                      icon="delete"
                      label="Remove this aircraft"
                      size="sm"
                      tone="error"
                      onClick={() => {
                        setVehicles(vehicles.filter((x) => x.id !== v.id))
                        if (selectedId === v.id) setSelectedId(null)
                      }}
                    />
                  </span>
                </div>
              )
            })}
            {vehicles.length === 0 && (
              <div className="body-medium muted" style={{ padding: '24px 12px', textAlign: 'center' }}>
                No aircraft yet. Press <b>Add</b> and pick one of the prepared aircraft; it appears in the middle of the map.
              </div>
            )}
          </div>
          {enabledCount > INAV_MAX_ADSB_VEHICLES && (
            <div className="notice warn body-small" style={{ margin: '0 12px 12px' }}>
              <Icon name="info" className="sm" />
              INAV keeps the {INAV_MAX_ADSB_VEHICLES} closest aircraft; {enabledCount} are being sent.
            </div>
          )}
        </section>

        <section className="pane map-pane">
          <AdsbMap
            vehicles={vehicles}
            states={states}
            selectedId={selectedId}
            drawRoute={drawRoute}
            fcPosition={status.fcPosition}
            view={view}
            onViewChange={setView}
            onSelect={setSelectedId}
            onRouteChange={(id, route) => setVehicles(vehicles.map((v) => (v.id === id ? { ...v, route } : v)))}
            focus={focus}
          />
          <div className="map-tools">
            <FilterChip dense icon="polyline" label="Draw route" selected={drawRoute} onClick={() => setDrawRoute(!drawRoute)} title="When on, clicking the map adds a waypoint to the selected aircraft" />
            <IconButton icon="fit_screen" label="Show all aircraft and routes" size="sm" tone="tertiary" disabled={vehicles.length === 0 && !status.fcPosition} onClick={() => setFocus({ token: focus.token + 1, target: null })} />
            <IconButton
              icon="my_location"
              label={status.fcPosition ? 'Centre on the flight controller' : 'The flight controller position is unknown (it comes from its MAVLink telemetry)'}
              size="sm"
              tone="success"
              disabled={!status.fcPosition}
              onClick={() => setFocus({ token: focus.token + 1, target: status.fcPosition })}
            />
          </div>
          {selected && drawRoute && <div className="map-hint body-small">Click the map to add waypoints for {selected.callsign || 'the selected aircraft'}. Drag a waypoint to move it, right-click it to delete.</div>}
        </section>

        <section className="pane">
          {selected ? (
            <>
              <div className="pane-head">
                <Icon name="flight" className="fill" />
                <span className="title-medium grow mono">{selected.callsign || '(no callsign)'}</span>
                <IconButton icon="center_focus_strong" label="Show this aircraft on the map" size="sm" disabled={!selectedState} onClick={() => selectedState && setFocus({ token: focus.token + 1, target: selectedState })} />
              </div>
              <VehicleForm
                key={selected.id}
                vehicle={selected}
                state={selectedState}
                fcPosition={status.fcPosition}
                userPresets={userPresets}
                onChange={updateVehicle}
                onSavePreset={(preset) => setUserPresets([...userPresets.filter((p) => p.name !== preset.name), preset])}
                onClearPresets={() => setUserPresets([])}
                onNotify={notify}
              />
            </>
          ) : (
            <div className="panel-scroll">
              <div className="empty">
                <Icon name="flight" />
                <span className="title-medium">No aircraft selected</span>
                <span className="body-medium">Add an aircraft or pick one from the list or the map to edit it and draw its route.</span>
              </div>
            </div>
          )}
        </section>
      </main>

      {menu && <Menu {...menu} />}
      {leaving && <LeaveDialog what="The simulated ADS-B receiver" onCancel={() => setLeaving(false)} onKeep={onBack} onDisconnect={() => void window.mspDebug.adsbStop().then(onBack)} />}
      {snack && <Snackbar message={snack} onClose={closeSnack} />}
    </div>
  )
}
