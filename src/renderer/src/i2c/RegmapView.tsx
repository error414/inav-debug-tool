import { useState, type ReactNode } from 'react'
import { deviceParams, type I2cDeviceConfig, type I2cDeviceType } from '@shared/i2cDevices'
import { Icon, TextField } from '../components/ui'

const hex = (value: number, digits = 2): string => value.toString(16).toUpperCase().padStart(digits, '0')

interface ConditionsProps {
  device: I2cDeviceConfig
  type: I2cDeviceType
  /** Current device memory; null before the first copy arrives. */
  memory: Uint8Array | null
  onParams: (params: Record<string, number>) => void
  /** Extra line under the inputs, e.g. a derived quantity. */
  note?: ReactNode
}

/** A sensor: the conditions it measures, set by the user, and what the flight controller makes of them. */
export function DeviceConditions({ device, type, memory, onParams, note }: ConditionsProps): ReactNode {
  const params = deviceParams(type, device)
  // Text being typed; the device only gets values that are valid.
  const [draft, setDraft] = useState<Record<string, string>>({})
  const rows = memory && type.describe ? type.describe(memory) : null
  return (
    <div className="sensor-stage">
      <div className="sensor-card">
        <div className="sensor-inputs">
          {(type.params ?? []).map((p) => {
            const text = draft[p.key] ?? String(params[p.key])
            const value = Number(text.replace(',', '.'))
            const valid = text.trim() !== '' && Number.isFinite(value) && value >= p.min && value <= p.max
            return (
              <div key={p.key} className="sensor-input">
                <TextField
                  label={p.label}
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
            )
          })}
        </div>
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
  return (
    <table className="regs body-small selectable">
      <thead>
        <tr>
          <th>Addr</th>
          <th>Register</th>
          <th title="What the flight controller may do. A hex number is the mask of the bits it can write.">Access</th>
          <th>Value</th>
        </tr>
      </thead>
      <tbody>
        {type.registers.map((r) => (
          <tr key={r.name} title={r.description}>
            <td className="mono">{hex(r.offset)}</td>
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
