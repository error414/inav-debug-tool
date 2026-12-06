import type { ReactNode } from 'react'
import { decodePcf8574, type Pcf8574State } from '@shared/i2cDevices'
import { cx, Icon, Switch } from '../components/ui'

const PINS = [7, 6, 5, 4, 3, 2, 1, 0]
const hex = (value: number): string => `0x${value.toString(16).toUpperCase().padStart(2, '0')}`
const bin = (value: number): string => value.toString(2).padStart(8, '0')

interface Props {
  /** Output latch and outside levels, as kept by the bridge. Null before the first copy arrives. */
  memory: Uint8Array | null
  /** Sets which pins are pulled low from outside (bit = 0). */
  onInputs: (inputs: number) => void
}

/** The eight pins of the expander: what the flight controller drives, what the outside world does, what comes out. */
export function Pcf8574Port({ memory, onInputs }: Props): ReactNode {
  const state = memory ? decodePcf8574(memory) : null
  return (
    <div className="port-stage">
      <div className="port">
        {PINS.map((pin) => {
          const bit = 1 << pin
          const released = state ? (state.latch & bit) !== 0 : true
          const free = state ? (state.inputs & bit) !== 0 : true
          const high = state ? (state.pins & bit) !== 0 : true
          return (
            <div key={pin} className={cx('port-pin', !state && 'idle')}>
              <span className="label-large mono">P{pin}</span>
              <span className={cx('port-level', high ? 'high' : 'low')} title="Level of the pin, which is what the flight controller reads">
                {high ? 'H' : 'L'}
              </span>
              <span className="body-small muted" title="What the flight controller last wrote to this pin">
                {released ? 'released' : 'driven low'}
              </span>
              <Switch checked={!free} disabled={!state} onChange={(low) => state && onInputs(low ? state.inputs & ~bit : state.inputs | bit)} title="Pull the pin to ground from outside, like a pressed button or a sensor output" />
              <span className="body-small muted">{free ? 'free' : 'pulled low'}</span>
            </div>
          )
        })}
      </div>
      <div className="notice body-small" style={{ maxWidth: 640 }}>
        <Icon name="info" className="sm" />
        A pin reads high only when the flight controller has written 1 to it and nothing pulls it low. Switch a pin to “pulled low” to simulate a button or a signal on it; the flight controller sees the change with its next read.
      </div>
    </div>
  )
}

export function Pcf8574StateList({ state }: { state: Pcf8574State }): ReactNode {
  const rows: [string, number, string][] = [
    ['Output latch', state.latch, 'last byte written by the flight controller'],
    ['Outside levels', state.inputs, 'set here; 0 = pulled low'],
    ['Pins', state.pins, 'what the flight controller reads']
  ]
  return (
    <dl className="kv body-medium selectable">
      {rows.map(([name, value, note]) => (
        <div key={name} style={{ display: 'contents' }}>
          <dt>{name}</dt>
          <dd>
            <span className="mono">
              {hex(value)} · {bin(value)}
            </span>
            <div className="body-small muted">{note}</div>
          </dd>
        </div>
      ))}
    </dl>
  )
}
