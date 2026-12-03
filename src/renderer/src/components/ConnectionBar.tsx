import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { PortInfo, SessionConfig, SessionStatus } from '@shared/types'
import { Button, Checkbox, Icon, IconButton, Segmented, SelectField, TextField } from './ui'

export interface ConnectionSettings {
  fcKind: 'serial' | 'tcp'
  serialPath: string
  baudRate: string
  fcHost: string
  fcPort: string
  netProto: 'tcp' | 'udp'
  netHost: string
  netPort: string
  dropClientOnFcLoss: boolean
}

export const defaultConnectionSettings: ConnectionSettings = {
  fcKind: 'serial',
  serialPath: '',
  baudRate: '115200',
  fcHost: '127.0.0.1',
  fcPort: '5760',
  netProto: 'tcp',
  netHost: '127.0.0.1',
  netPort: '5761',
  dropClientOnFcLoss: true
}

const BAUD_RATES = ['9600', '19200', '38400', '57600', '115200', '230400', '460800', '921600']

const validPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) > 0 && Number(text) < 65536

export function toSessionConfig(s: ConnectionSettings): SessionConfig | string {
  if (!validPort(s.netPort)) return 'Configurator port must be 1-65535'
  let fc: SessionConfig['fc']
  if (s.fcKind === 'serial') {
    if (!s.serialPath) return 'Select the serial port of the flight controller'
    fc = { kind: 'serial', path: s.serialPath, baudRate: Number(s.baudRate) || 115200 }
  } else {
    if (!s.fcHost.trim() || !validPort(s.fcPort)) return 'Enter the host and port of the flight controller'
    fc = { kind: 'tcp', host: s.fcHost.trim(), port: Number(s.fcPort) }
  }
  return {
    fc,
    net: { proto: s.netProto, host: s.netHost.trim() || '127.0.0.1', port: Number(s.netPort) },
    dropClientOnFcLoss: s.dropClientOnFcLoss
  }
}

interface Props {
  settings: ConnectionSettings
  onChange: (settings: ConnectionSettings) => void
  status: SessionStatus
  busy: boolean
  onStart: () => void
  onStop: () => void
  onCopied: (text: string) => void
}

export function ConnectionBar({ settings, onChange, status, busy, onStart, onStop, onCopied }: Props): ReactNode {
  const [ports, setPorts] = useState<PortInfo[]>([])
  const running = status.running
  const set = <K extends keyof ConnectionSettings>(key: K, value: ConnectionSettings[K]): void => onChange({ ...settings, [key]: value })

  const refreshPorts = useCallback(async () => {
    try {
      setPorts(await window.mspDebug.listPorts())
    } catch {
      setPorts([])
    }
  }, [])

  useEffect(() => {
    void refreshPorts()
  }, [refreshPorts])

  // Pick the first port automatically when nothing (valid) is selected yet.
  useEffect(() => {
    if (!settings.serialPath && ports.length > 0) onChange({ ...settings, serialPath: ports[0].path })
  }, [ports, settings, onChange])

  const portOptions = [
    ...(ports.length === 0 && !settings.serialPath ? [{ value: '', label: 'No serial ports found' }] : []),
    ...(settings.serialPath && !ports.some((p) => p.path === settings.serialPath) ? [{ value: settings.serialPath, label: `${settings.serialPath} (not present)` }] : []),
    ...ports.map((p) => ({ value: p.path, label: p.label }))
  ]

  const connectHost = settings.netHost === '0.0.0.0' || !settings.netHost ? '127.0.0.1' : settings.netHost
  const connectUrl = `${settings.netProto}://${connectHost}:${settings.netPort}`

  return (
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
          value={settings.fcKind}
          onChange={(v) => set('fcKind', v)}
          options={[
            { value: 'serial', label: 'Serial', title: 'USB VCP / UART (COM port)' },
            { value: 'tcp', label: 'TCP', title: 'FC reachable over TCP, e.g. INAV SITL' }
          ]}
        />
        {settings.fcKind === 'serial' ? (
          <>
            <SelectField label="Port" value={settings.serialPath} onChange={(v) => set('serialPath', v)} options={portOptions} disabled={running} style={{ width: 180 }} />
            <IconButton icon="refresh" label="Rescan serial ports" size="sm" onClick={() => void refreshPorts()} disabled={running} />
            <SelectField
              label="Baud rate"
              value={settings.baudRate}
              onChange={(v) => set('baudRate', v)}
              options={BAUD_RATES.map((b) => ({ value: b, label: b }))}
              disabled={running}
              style={{ width: 96 }}
            />
          </>
        ) : (
          <>
            <TextField label="Host" value={settings.fcHost} onChange={(v) => set('fcHost', v)} disabled={running} style={{ width: 150 }} />
            <TextField label="Port" value={settings.fcPort} onChange={(v) => set('fcPort', v)} disabled={running} invalid={!validPort(settings.fcPort)} style={{ width: 70 }} />
          </>
        )}
      </div>

      <Icon name="sync_alt" className="flow-arrow" />

      <div className="group">
        <span className="group-title label-large">
          <Icon name="computer" />
          Configurator
        </span>
        <Segmented
          dense
          disabled={running}
          value={settings.netProto}
          onChange={(v) => {
            // INAV Configurator binds the UDP port it connects to, which only works against another loopback address.
            const netHost = v === 'udp' && settings.netHost === '127.0.0.1' ? '127.0.0.2' : v === 'tcp' && settings.netHost === '127.0.0.2' ? '127.0.0.1' : settings.netHost
            onChange({ ...settings, netProto: v, netHost })
          }}
          options={[
            { value: 'tcp', label: 'TCP' },
            { value: 'udp', label: 'UDP' }
          ]}
        />
        <SelectField
          label="Listen on"
          value={settings.netHost}
          onChange={(v) => set('netHost', v)}
          disabled={running}
          style={{ width: 142 }}
          options={
            settings.netProto === 'udp'
              ? [
                  { value: '127.0.0.2', label: '127.0.0.2 (local)' },
                  { value: '127.0.0.1', label: '127.0.0.1 (not Configurator)' },
                  { value: '0.0.0.0', label: '0.0.0.0 (other PCs)' }
                ]
              : [
                  { value: '127.0.0.1', label: '127.0.0.1 (local)' },
                  { value: '0.0.0.0', label: '0.0.0.0 (all)' }
                ]
          }
        />
        <TextField label="Port" value={settings.netPort} onChange={(v) => set('netPort', v)} disabled={running} invalid={!validPort(settings.netPort)} style={{ width: 70 }} />
      </div>

      <Checkbox
        checked={settings.dropClientOnFcLoss}
        onChange={(v) => set('dropClientOnFcLoss', v)}
        disabled={running || settings.netProto !== 'tcp'}
        label="Drop on FC loss"
        title="Close the configurator's TCP connection when the flight controller disconnects (e.g. reboot), like a real port would disappear"
      />

      </div>

      <IconButton
        icon="content_copy"
        label={`Copy the address to enter in the configurator: ${connectUrl}`}
        size="sm"
        onClick={() => {
          void navigator.clipboard.writeText(connectUrl)
          onCopied(connectUrl)
        }}
      />

      {running ? (
        <Button variant="danger" icon="stop" onClick={onStop} disabled={busy}>
          Stop
        </Button>
      ) : (
        <Button variant="success" icon="play_arrow" onClick={onStart} disabled={busy}>
          Start
        </Button>
      )}
    </div>
  )
}
