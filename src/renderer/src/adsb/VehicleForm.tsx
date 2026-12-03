import { useEffect, useState, type ReactNode } from 'react'
import {
  ADSB_FLAGS,
  BUILTIN_PRESETS,
  distanceM,
  EMITTER_TYPES,
  INAV_ADSB_LIMIT_M,
  INAV_ADSB_MAX_TSLC,
  randomIcao,
  routeLengthM,
  type AdsbPreset,
  type AdsbVehicleConfig,
  type LatLon,
  type VehicleState
} from '@shared/adsb'
import { Button, FilterChip, Icon, IconButton, SelectField, TextField } from '../components/ui'

interface NumFieldProps {
  label?: string
  value: number
  onChange: (value: number) => void
  min: number
  max: number
  /** Digits after the decimal point shown and kept. */
  decimals?: number
  suffix?: string
  disabled?: boolean
  dense?: boolean
  className?: string
  title?: string
}

/** Text field for a number: keeps what the user types and only commits values that are valid and in range. */
export function NumField({ label, value, onChange, min, max, decimals = 0, suffix, disabled, dense, className, title }: NumFieldProps): ReactNode {
  const format = (v: number): string => (decimals > 0 ? String(Number(v.toFixed(decimals))) : String(Math.round(v)))
  const [text, setText] = useState(format(value))
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    if (!focused) setText(format(value))
    // Re-sync only when the outside value changes or editing ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, focused])

  const parsed = Number(text.replace(',', '.'))
  const valid = text.trim() !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max
  return (
    <TextField
      label={label}
      mono
      dense={dense}
      className={className}
      value={text}
      disabled={disabled}
      invalid={!disabled && !valid}
      fieldTitle={title ?? `${min} to ${max}`}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(t) => {
        setText(t)
        const n = Number(t.replace(',', '.'))
        if (t.trim() !== '' && Number.isFinite(n) && n >= min && n <= max) onChange(n)
      }}
      trailing={suffix ? <span className="body-small muted">{suffix}</span> : undefined}
    />
  )
}

const hex6 = (n: number): string => n.toString(16).toUpperCase().padStart(6, '0')
const octal4 = (n: number): string => n.toString(8).padStart(4, '0')

interface Props {
  vehicle: AdsbVehicleConfig
  state: VehicleState | undefined
  fcPosition: LatLon | null
  userPresets: AdsbPreset[]
  onChange: (vehicle: AdsbVehicleConfig) => void
  onSavePreset: (preset: AdsbPreset) => void
  onClearPresets: () => void
  onNotify: (message: string) => void
}

export function VehicleForm({ vehicle, state, fcPosition, userPresets, onChange, onSavePreset, onClearPresets, onNotify }: Props): ReactNode {
  const set = (patch: Partial<AdsbVehicleConfig>): void => onChange({ ...vehicle, ...patch })
  const [icaoText, setIcaoText] = useState(hex6(vehicle.icao))
  const [squawkText, setSquawkText] = useState(octal4(vehicle.squawk))
  useEffect(() => setIcaoText(hex6(vehicle.icao)), [vehicle.icao, vehicle.id])
  useEffect(() => setSquawkText(octal4(vehicle.squawk)), [vehicle.squawk, vehicle.id])

  const icaoValid = /^[0-9a-f]{1,6}$/i.test(icaoText) && parseInt(icaoText, 16) !== 0
  const squawkValid = /^[0-7]{4}$/.test(squawkText)
  const presets = [...BUILTIN_PRESETS, ...userPresets]
  const moving = vehicle.route.length > 1 && vehicle.speedMs > 0
  const lapM = routeLengthM(vehicle.route, vehicle.routeMode)
  const distance = state && fcPosition ? distanceM(state, fcPosition) : null
  const setPoint = (index: number, patch: Partial<LatLon>): void => set({ route: vehicle.route.map((p, i) => (i === index ? { ...p, ...patch } : p)) })

  return (
    <div className="panel-scroll">
      <div className="section">
        <h3>Fill from saved data</h3>
        <div className="row">
          <SelectField
            className="grow"
            value=""
            onChange={(name) => {
              const preset = presets.find((p) => p.name === name)
              if (!preset) return
              const { name: _name, ...values } = preset
              set(values)
              onNotify(`Filled in "${preset.name}"`)
            }}
            options={[
              { value: '', label: 'Choose an aircraft preset…' },
              ...BUILTIN_PRESETS.map((p) => ({ value: p.name, label: `${p.name} · ${p.callsign}` })),
              ...userPresets.map((p) => ({ value: p.name, label: `★ ${p.name}` }))
            ]}
          />
          <IconButton
            icon="bookmark_add"
            label="Save this aircraft as a preset"
            onClick={() => {
              const name = `${vehicle.callsign || hex6(vehicle.icao)} (${EMITTER_TYPES[vehicle.emitterType] ?? 'type ' + vehicle.emitterType})`
              onSavePreset({ name, callsign: vehicle.callsign, icao: vehicle.icao, emitterType: vehicle.emitterType, altitudeM: vehicle.altitudeM, speedMs: vehicle.speedMs, verticalSpeedMs: vehicle.verticalSpeedMs, squawk: vehicle.squawk })
              onNotify(`Saved preset "${name}"`)
            }}
          />
          {userPresets.length > 0 && <IconButton icon="bookmark_remove" label={`Delete your ${userPresets.length} saved preset${userPresets.length === 1 ? '' : 's'}`} onClick={onClearPresets} />}
        </div>
      </div>

      <div className="section">
        <h3>Identity</h3>
        <div className="form-grid">
          <TextField label="Callsign" mono value={vehicle.callsign} maxLength={8} onChange={(t) => set({ callsign: t.toUpperCase().replace(/[^A-Z0-9 ]/g, '') })} fieldTitle="Up to 8 characters: A-Z, 0-9 and space" />
          <TextField
            label="ICAO address (hex)"
            mono
            value={icaoText}
            maxLength={6}
            invalid={!icaoValid}
            fieldTitle="24-bit address, 000001 to FFFFFF. INAV ignores address 0 and tracks aircraft by this value."
            onChange={(t) => {
              setIcaoText(t.toUpperCase())
              if (/^[0-9a-f]{1,6}$/i.test(t) && parseInt(t, 16) !== 0) set({ icao: parseInt(t, 16) })
            }}
            trailing={<IconButton icon="casino" label="Random fake address" size="xs" onClick={() => set({ icao: randomIcao() })} />}
          />
          <SelectField className="wide" label="Emitter type" value={String(vehicle.emitterType)} onChange={(v) => set({ emitterType: Number(v) })} options={EMITTER_TYPES.map((name, i) => ({ value: String(i), label: `${i} · ${name}` }))} />
          <TextField
            label="Squawk (octal)"
            mono
            value={squawkText}
            maxLength={4}
            invalid={!squawkValid}
            fieldTitle="Four digits 0-7, e.g. 7000 (VFR), 7700 (emergency)"
            onChange={(t) => {
              setSquawkText(t)
              if (/^[0-7]{4}$/.test(t)) set({ squawk: parseInt(t, 8) })
            }}
          />
        </div>
      </div>

      <div className="section">
        <h3>Flight</h3>
        <div className="form-grid">
          <NumField label="Altitude" value={vehicle.altitudeM} onChange={(altitudeM) => set({ altitudeM })} min={-500} max={30000} suffix="m" />
          <SelectField
            label="Altitude type"
            value={String(vehicle.altitudeType)}
            onChange={(v) => set({ altitudeType: Number(v) })}
            options={[
              { value: '0', label: 'Pressure (QNH)' },
              { value: '1', label: 'Geometric' }
            ]}
          />
          <NumField label="Ground speed" value={vehicle.speedMs * 3.6} onChange={(v) => set({ speedMs: v / 3.6 })} min={0} max={2300} suffix="km/h" title="0 to 2300 km/h. The aircraft flies its route at this speed." />
          <NumField label="Vertical speed" value={vehicle.verticalSpeedMs} onChange={(verticalSpeedMs) => set({ verticalSpeedMs })} min={-300} max={300} decimals={1} suffix="m/s" title="Reported climb rate, positive up. The simulated altitude itself does not change." />
          <NumField
            label={moving ? 'Heading (from route)' : 'Heading'}
            value={moving && state ? state.headingDeg : vehicle.headingDeg}
            onChange={(headingDeg) => set({ headingDeg })}
            min={0}
            max={359}
            suffix="°"
            disabled={moving}
            title="Used while the aircraft has no route to follow"
          />
          <SelectField
            label="At the end of the route"
            value={vehicle.routeMode}
            onChange={(v) => set({ routeMode: v as AdsbVehicleConfig['routeMode'] })}
            options={[
              { value: 'loop', label: 'Fly back to the start (loop)' },
              { value: 'pingpong', label: 'Turn around (there and back)' },
              { value: 'once', label: 'Stop at the last waypoint' }
            ]}
          />
        </div>
      </div>

      <div className="section">
        <h3>
          <span className="grow">Route · {vehicle.route.length} waypoint{vehicle.route.length === 1 ? '' : 's'}</span>
          {vehicle.route.length > 1 && (
            <Button variant="text" dense icon="route" onClick={() => set({ route: vehicle.route.slice(0, 1) })}>
              Clear route
            </Button>
          )}
        </h3>
        {vehicle.route.map((point, index) => (
          <div className="wp-row" key={index}>
            <span className="label-medium muted" style={{ textAlign: 'right' }}>
              {index + 1}
            </span>
            <NumField dense value={point.lat} onChange={(lat) => setPoint(index, { lat })} min={-90} max={90} decimals={6} suffix="lat" />
            <NumField dense value={point.lon} onChange={(lon) => setPoint(index, { lon })} min={-180} max={180} decimals={6} suffix="lon" />
            <IconButton icon="close" label="Delete this waypoint" size="sm" disabled={vehicle.route.length < 2} onClick={() => set({ route: vehicle.route.filter((_, i) => i !== index) })} />
          </div>
        ))}
        <div className="body-small muted">
          {vehicle.route.length < 2
            ? 'One waypoint: the aircraft stays in place. Click the map to add more.'
            : `${(lapM / 1000).toFixed(1)} km per ${vehicle.routeMode === 'once' ? 'flight' : 'lap'}${vehicle.speedMs > 0 ? `, ${Math.round(lapM / vehicle.speedMs)} s at this speed` : ''}.`}
        </div>
      </div>

      <div className="section">
        <h3>Message details</h3>
        <div className="form-grid" style={{ marginBottom: 12 }}>
          <NumField label="Time since last contact" value={vehicle.tslc} onChange={(tslc) => set({ tslc })} min={0} max={255} suffix="s" title={`TSLC field. INAV drops an aircraft when this is above ${INAV_ADSB_MAX_TSLC} s.`} />
        </div>
        <div className="bits">
          {ADSB_FLAGS.map((f) => (
            <FilterChip key={f.bit} dense label={f.name} selected={(vehicle.flags & f.bit) !== 0} onClick={() => set({ flags: vehicle.flags ^ f.bit })} title={'required' in f ? 'INAV ignores the aircraft without this flag' : `Flag 0x${f.bit.toString(16)}`} />
          ))}
        </div>
        {(vehicle.flags & 3) !== 3 && (
          <div className="notice warn body-small" style={{ marginTop: 12 }}>
            <Icon name="warning" className="sm" />
            INAV ignores aircraft whose coordinates or altitude are not flagged as valid.
          </div>
        )}
        {vehicle.tslc > INAV_ADSB_MAX_TSLC && (
          <div className="notice warn body-small" style={{ marginTop: 12 }}>
            <Icon name="warning" className="sm" />
            With more than {INAV_ADSB_MAX_TSLC} s since last contact INAV removes the aircraft from its list.
          </div>
        )}
      </div>

      {state && (
        <div className="section">
          <h3>Now</h3>
          <dl className="kv body-medium selectable">
            <dt>Position</dt>
            <dd className="mono">
              {state.lat.toFixed(6)}, {state.lon.toFixed(6)}
            </dd>
            <dt>Heading</dt>
            <dd className="mono">{state.headingDeg.toFixed(0)}°</dd>
            {distance !== null && (
              <>
                <dt>Distance to FC</dt>
                <dd className={distance > INAV_ADSB_LIMIT_M ? 'mono error-text' : 'mono'}>
                  {(distance / 1000).toFixed(2)} km{distance > INAV_ADSB_LIMIT_M ? ` (beyond INAV's ${INAV_ADSB_LIMIT_M / 1000} km limit)` : ''}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
    </div>
  )
}
