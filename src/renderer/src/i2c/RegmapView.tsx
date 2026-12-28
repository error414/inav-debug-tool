import { useEffect, useState, type ReactNode } from 'react'
import {
  defaultGenerator,
  deviceParams,
  deviceParamsAt,
  hasGenerators,
  I2C_PARAM_FUNCTIONS,
  MAX_GENERATOR_PERIOD_S,
  MIN_GENERATOR_PERIOD_S,
  paramGenerator,
  validGenerator,
  type I2cDeviceConfig,
  type I2cDeviceType,
  type I2cParamGenerator
} from '@shared/i2cDevices'
import { Icon, SelectField, TextField } from '../components/ui'

const hex = (value: number, digits = 2): string => value.toString(16).toUpperCase().padStart(digits, '0')

interface ConditionsProps {
  device: I2cDeviceConfig
  type: I2cDeviceType
  /** Current device memory; null before the first copy arrives. */
  memory: Uint8Array | null
  onParams: (params: Record<string, number>) => void
  onGenerators: (generators: Record<string, I2cParamGenerator>) => void
  /** The bridge is connected and simulating: only then do the functions run. */
  live: boolean
  /** Extra line under the inputs, e.g. a derived quantity. */
  note?: ReactNode
}

/** The conditions a device measures: for each a value, or a function that moves it in time. Only `type.params`, `device.params` and `device.generators` are looked at. */
export function ConditionInputs({ device, type, onParams, onGenerators, live }: Omit<ConditionsProps, 'memory' | 'note'>): ReactNode {
  const params = deviceParams(type, device)
  const animated = live && hasGenerators(type, device)
  // Values that follow a function move by themselves: keep what is shown here moving with them.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!animated) return
    const timer = setInterval(() => setTick((t) => t + 1), 100)
    return () => clearInterval(timer)
  }, [animated])
  const now = animated ? deviceParamsAt(type, device, Date.now()) : params
  const num = (text: string): number => (text.trim() === '' ? NaN : Number(text.replace(',', '.')))
  const digits = (step: number): number => (step >= 1 ? 0 : step >= 0.1 ? 1 : 2)
  // Text being typed; the device only gets values that are valid.
  const [draft, setDraft] = useState<Record<string, string>>({})
  return (
        <div className="sensor-inputs">
          {(type.params ?? []).map((p) => {
            const text = draft[p.key] ?? String(params[p.key])
            const value = Number(text.replace(',', '.'))
            const valid = text.trim() !== '' && Number.isFinite(value) && value >= p.min && value <= p.max
            const generator = paramGenerator(p, device)
            const select = (
              <SelectField
                label="Changes in time"
                value={generator ? generator.fn : 'constant'}
                options={I2C_PARAM_FUNCTIONS}
                title="How the value changes in time. The app computes it and keeps the sensor up to date."
                onChange={(fn) => {
                  setDraft({})
                  const rest = { ...(device.generators ?? {}) }
                  if (fn === 'sine') rest[p.key] = defaultGenerator(p, params[p.key])
                  else delete rest[p.key]
                  onGenerators(rest)
                }}
              />
            )
            const functionBox = (
              <div className="sensor-box">
                <span className="sensor-box-title label-medium">
                  <Icon name="function" className="sm" />
                  Function
                </span>
                {select}
              </div>
            )
            if (generator) {
              const fields: { field: 'min' | 'max' | 'periodS'; label: string; unit: string; title: string }[] = [
                { field: 'min', label: 'Min', unit: p.unit, title: `Lowest value of the wave, ${p.min} to ${p.max} ${p.unit}` },
                { field: 'max', label: 'Max', unit: p.unit, title: `Highest value of the wave, ${p.min} to ${p.max} ${p.unit}` },
                { field: 'periodS', label: 'Period', unit: 's', title: `Time of one whole wave, ${MIN_GENERATOR_PERIOD_S} to ${MAX_GENERATOR_PERIOD_S} s` }
              ]
              const texts = Object.fromEntries(fields.map((f) => [f.field, draft[`${p.key}.${f.field}`] ?? String(generator[f.field])]))
              const typed: I2cParamGenerator = { fn: 'sine', min: num(texts.min), max: num(texts.max), periodS: num(texts.periodS) }
              const ok = validGenerator(p, typed)
              return (
                <div key={p.key} className="sensor-input">
                  <span className="title-small">{p.label}</span>
                  {functionBox}
                  <div className="sensor-box">
                    <span className="sensor-box-title label-medium">
                      <Icon name="tune" className="sm" />
                      Values
                    </span>
                  {fields.map((f) => (
                    <TextField
                      key={f.field}
                      label={f.label}
                      mono
                      value={texts[f.field]}
                      invalid={!ok}
                      fieldTitle={f.title}
                      trailing={<span className="body-small muted">{f.unit}</span>}
                      onChange={(v) => {
                        setDraft({ ...draft, [`${p.key}.${f.field}`]: v })
                        const next: I2cParamGenerator = { ...typed, [f.field]: num(v) }
                        if (validGenerator(p, next)) onGenerators({ ...(device.generators ?? {}), [p.key]: next })
                      }}
                      onBlur={() => setDraft({})}
                    />
                  ))}
                  <span className="body-small muted mono">
                    {live ? `now ${now[p.key].toFixed(digits(p.step))} ${p.unit}` : 'stopped: the bridge is not connected'}
                  </span>
                  </div>
                </div>
              )
            }
            return (
              <div key={p.key} className="sensor-input">
                <span className="title-small">{p.label}</span>
                {functionBox}
                <div className="sensor-box">
                <span className="sensor-box-title label-medium">
                  <Icon name="tune" className="sm" />
                  Value
                </span>
                <TextField
                  label="Value"
                  mono
                  value={text}
                  invalid={!valid}
                  fieldTitle={`${p.min} to ${p.max} ${p.unit}`}
                  trailing={<span className="body-small muted">{p.unit}</span>}
                  onChange={(v) => {
                    setDraft({ ...draft, [p.key]: v })
                    const n = Number(v.replace(',', '.'))
                    if (v.trim() !== '' && Number.isFinite(n) && n >= p.min && n <= p.max) onParams({ ...params, [p.key]: n })
                  }}
                  onBlur={() => setDraft({})}
                />
                <input
                  type="range"
                  min={p.min}
                  max={p.max}
                  step={p.step}
                  value={params[p.key]}
                  onChange={(e) => {
                    setDraft({})
                    onParams({ ...params, [p.key]: Number(e.target.value) })
                  }}
                />
                </div>
              </div>
            )
          })}
        </div>
  )
}

/** A sensor: the conditions it measures, set by the user, and what the flight controller makes of them. */
export function DeviceConditions({ device, type, memory, onParams, onGenerators, live, note }: ConditionsProps): ReactNode {
  const rows = memory && type.describe ? type.describe(memory) : null
  return (
    <div className="sensor-stage">
      <div className="sensor-card">
        <ConditionInputs device={device} type={type} onParams={onParams} onGenerators={onGenerators} live={live} />
        {note && <div className="body-medium muted">{note}</div>}
      </div>
      {rows ? (
        <div className="sensor-card">
          <dl className="kv body-medium selectable">
            {rows.map(([name, value]) => (
              <div key={name} style={{ display: 'contents' }}>
                <dt>{name}</dt>
                <dd className="mono">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <div className="notice body-small">
          <Icon name="info" className="sm" />
          The values take effect as soon as the device is on the bus; what the flight controller has configured appears here.
        </div>
      )}
    </div>
  )
}

/** The named registers of a register-map device with their current contents. */
export function RegisterTable({ type, memory }: { type: I2cDeviceType; memory: Uint8Array }): ReactNode {
  const access = (a: I2cDeviceType['defaultAccess']): string => (a === 'rw' ? 'R/W' : a === 'ro' ? 'R' : `R/W ${hex(a)}`)
  // With register pages the memory holds page after page: show the page in front of the register address.
  // With wide registers the memory holds several bytes per register address.
  const address = (offset: number): string =>
    type.registerBytes && type.registerBytes > 1 ? hex(Math.floor(offset / type.registerBytes)) : type.pageRegister !== undefined && offset > 0xff ? `${offset >> 8}:${hex(offset & 0xff)}` : hex(offset)
  return (
    <table className="regs body-small selectable">
      <thead>
        <tr>
          <th title={type.pageRegister !== undefined ? 'Register address; on another page than 0 as page:address' : undefined}>Addr</th>
          <th>Register</th>
          <th title="What the flight controller may do. A hex number is the mask of the bits it can write.">Access</th>
          <th>Value</th>
        </tr>
      </thead>
      <tbody>
        {type.registers.map((r) => (
          <tr key={r.name} title={r.description}>
            <td className="mono">{address(r.offset)}</td>
            <td>{r.name}</td>
            <td className="mono muted">{access(r.access)}</td>
            <td className="mono">
              {Array.from(memory.subarray(r.offset, r.offset + r.size))
                .map((b) => hex(b))
                .join(' ')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
