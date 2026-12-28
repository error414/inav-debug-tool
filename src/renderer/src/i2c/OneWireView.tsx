import { useState, type ReactNode } from 'react'
import { decodeDs2482, type Ds2482Slave } from '@shared/ds2482'
import type { I2cDeviceConfig, I2cDeviceType } from '@shared/i2cDevices'
import { ONE_WIRE_TYPES, newOneWireDevice, oneWireParams, oneWireType, owRom, owRomText, validSerial, type OneWireDeviceConfig, type OneWireType } from '@shared/oneWire'
import { ConditionInputs } from './RegmapView'
import { Button, Checkbox, Icon, IconButton, SelectField, Switch, TextField, type MenuProps } from '../components/ui'

interface Props {
  device: I2cDeviceConfig
  type: I2cDeviceType
  /** The memory of the master in the bridge: its registers and what the 1-Wire devices hold. Null before the first copy. */
  memory: Uint8Array | null
  onChange: (device: I2cDeviceConfig) => void
  onMenu: (menu: MenuProps) => void
  /** The bridge is connected and simulating: only then do the functions run. */
  live: boolean
}

/** What a thermometer is doing right now, from its record in the bridge. */
function liveText(type: OneWireType, slave: Ds2482Slave | undefined, config: OneWireDeviceConfig): string {
  if (!slave || !slave.rom.every((b, i) => b === owRom(type.family, config.serial)[i])) return 'not in the bridge yet'
  if (!slave.present) return 'off the line'
  const parts = [`scratchpad ${type.temperature(slave.scratchpad)} °C`, `${slave.conversions} conversion${slave.conversions === 1 ? '' : 's'}`]
  if (slave.converting) parts.push('converting')
  if (slave.copying) parts.push('writing its EEPROM')
  if (slave.alarm) parts.push('alarm')
  return parts.join(' · ')
}

/** The 1-Wire lines of a DS2482 and the devices on them. */
export function OneWireBus({ device, type, memory, onChange, onMenu, live }: Props): ReactNode {
  const channels = type.oneWire?.channels ?? 1
  const list = device.oneWire ?? []
  const shorted = device.oneWireShorted ?? 0
  const state = memory ? decodeDs2482(memory) : null
  // Text being typed; the device only gets values that are valid.
  const [draft, setDraft] = useState<Record<string, string>>({})
  const maxDevices = type.oneWire?.maxDevices ?? 1
  const full = list.length >= maxDevices
  const update = (next: OneWireDeviceConfig): void => onChange({ ...device, oneWire: list.map((d) => (d.id === next.id ? next : d)) })
  const add = (owType: OneWireType, channel: number): void => {
    const created = newOneWireDevice(owType, list, channel)
    if (created) onChange({ ...device, oneWire: [...list, created] })
  }
  const rows = memory && type.describe ? type.describe(memory) : null

  return (
    <div className="sensor-stage">
      {Array.from({ length: channels }, (_, channel) => {
        const onLine = list.filter((d) => d.channel === channel)
        const isShorted = (shorted & (1 << channel)) !== 0
        return (
          <div key={channel} className="sensor-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <Icon name="timeline" />
              <span className="title-small grow">
                {channels > 1 ? `Line IO${channel}` : '1-Wire line'}
                {state && channels > 1 && state.channel === channel && <span className="body-small muted"> · selected by the flight controller</span>}
              </span>
              <Switch
                checked={isShorted}
                onChange={(on) => onChange({ ...device, oneWireShorted: on ? shorted | (1 << channel) : shorted & ~(1 << channel) })}
                label="Shorted"
                title="The line is shorted to ground: a 1-Wire reset reports a short (SD) instead of a presence pulse and everything reads 0"
              />
              <Button
                variant="tonal"
                dense
                icon="add"
                disabled={full}
                title={full ? (maxDevices === 1 ? `The simulated ${type.name} takes one 1-Wire device` : `A simulated 1-Wire master has room for ${maxDevices} devices`) : 'Put a 1-Wire device on this line'}
                onClick={(e) => {
                  if (ONE_WIRE_TYPES.length === 1) return add(ONE_WIRE_TYPES[0], channel)
                  const r = e.currentTarget.getBoundingClientRect()
                  onMenu({ x: r.left, y: r.bottom + 4, items: ONE_WIRE_TYPES.map((t) => ({ label: t.name, icon: t.icon, onClick: () => add(t, channel) })), onClose: () => undefined })
                }}
              >
                {ONE_WIRE_TYPES.length === 1 ? `Add ${ONE_WIRE_TYPES[0].name}` : 'Add'}
              </Button>
            </div>
            {onLine.length === 0 && <div className="body-medium muted">Nothing on this line: a 1-Wire reset gets no presence pulse.</div>}
            {onLine.map((d) => {
              const owType = oneWireType(d.type)
              if (!owType) return null
              const params = oneWireParams(owType, d)
              const serialText = draft[`${d.id}.serial`] ?? d.serial
              const serialTaken = list.some((x) => x.id !== d.id && x.type === d.type && x.serial.toUpperCase() === serialText.toUpperCase())
              return (
                <div key={d.id} className="sensor-box">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Icon name={owType.icon} className="sm" />
                    <span className="label-large grow">{owType.name}</span>
                    <Switch checked={d.connected} onChange={(connected) => update({ ...d, connected })} title={d.connected ? 'On the line' : 'Unplugged: it answers nothing; plugged in again it starts like after power-on'} />
                    <IconButton icon="delete" label="Remove this 1-Wire device" size="sm" tone="error" onClick={() => onChange({ ...device, oneWire: list.filter((x) => x.id !== d.id) })} />
                  </div>
                  <div className="body-small muted mono selectable" title="The 64-bit ROM code as it is usually printed: CRC, serial number, family code. On the wire the family code goes first.">
                    ROM {owRomText(owRom(owType.family, d.serial))}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
                    <TextField
                      label="Serial number"
                      mono
                      value={serialText}
                      invalid={!validSerial(serialText) || serialTaken}
                      fieldTitle={serialTaken ? 'Another device of this master has this serial number' : '48 bits as 12 hex digits. Changing it makes a new device: it starts like after power-on.'}
                      onChange={(v) => {
                        const text = v.trim()
                        setDraft({ ...draft, [`${d.id}.serial`]: text })
                        if (validSerial(text) && !list.some((x) => x.id !== d.id && x.type === d.type && x.serial.toUpperCase() === text.toUpperCase())) update({ ...d, serial: text.toUpperCase() })
                      }}
                      onBlur={() => setDraft({})}
                    />
                    {channels > 1 && (
                      <SelectField label="Line" value={String(d.channel)} onChange={(v) => update({ ...d, channel: Number(v) })} options={Array.from({ length: channels }, (_, n) => ({ value: String(n), label: `IO${n}` }))} />
                    )}
                  </div>
                  <ConditionInputs
                    device={{ ...device, params, generators: d.generators }}
                    type={{ ...type, params: owType.params }}
                    onParams={(next) => update({ ...d, params: next })}
                    onGenerators={(generators) => update({ ...d, generators })}
                    live={live}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <Checkbox checked={d.parasite} onChange={(parasite) => update({ ...d, parasite })} label="Parasite power" title="Powered from the data line: it answers read power supply with 0 and cannot signal the end of a conversion" />
                    <span className="body-small muted mono grow" style={{ textAlign: 'right' }}>
                      {state ? liveText(owType, state.slaves.find((s) => s.slot === d.slot), d) : 'simulator stopped'}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        )
      })}
      {rows && (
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
      )}
      <div className="notice body-small">
        <Icon name="info" className="sm" />
        The temperature set here is what the next conversion (Convert T) gives; until the first one a thermometer holds the 85 °C of power-on. The app follows the flight controller about 50 ms behind: a new resolution counts for conversions started after that.
      </div>
    </div>
  )
}

/** What the 1-Wire devices of a master hold, for the State tab. */
export function OneWireStateList({ memory, device }: { memory: Uint8Array; device: I2cDeviceConfig }): ReactNode {
  const state = decodeDs2482(memory)
  const hex = (bytes: number[]): string => bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
  const shown = state.slaves.filter((s) => (device.oneWire ?? []).some((d) => d.slot === s.slot))
  if (shown.length === 0) return <div className="body-medium muted">No 1-Wire devices on this master.</div>
  return (
    <>
      {shown.map((s) => {
        const config = (device.oneWire ?? []).find((d) => d.slot === s.slot)!
        const type = oneWireType(config.type)
        return (
          <dl key={s.slot} className="kv body-medium selectable" style={{ marginBottom: 16 }}>
            <dt>{type?.name ?? config.type}</dt>
            <dd className="mono">
              {state.channels > 1 ? `IO${s.channel} · ` : ''}
              {s.present ? 'on the line' : 'off the line'}
              {s.parasite ? ' · parasite power' : ''}
            </dd>
            <dt>ROM (as sent)</dt>
            <dd className="mono">{hex(s.rom)}</dd>
            <dt>Scratchpad</dt>
            <dd className="mono">{hex(s.scratchpad.slice(0, 8))}</dd>
            <dt>EEPROM</dt>
            <dd className="mono">{hex(s.eeprom)}</dd>
            {(type?.describe(s.scratchpad) ?? []).map(([name, value]) => (
              <div key={name} style={{ display: 'contents' }}>
                <dt>{name}</dt>
                <dd className="mono">{value}</dd>
              </div>
            ))}
            <dt>State</dt>
            <dd className="mono">{[s.converting && 'converting', s.copying && 'writing its EEPROM', s.alarm && 'alarm', `${s.conversions} conversions`].filter(Boolean).join(' · ')}</dd>
          </dl>
        )
      })}
    </>
  )
}
