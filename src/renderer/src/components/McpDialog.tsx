import { useEffect, useState, type ReactNode } from 'react'
import type { McpSettings, McpStatus } from '@shared/types'
import { Button, Checkbox, Dialog, Icon, IconButton, Switch, TextField } from './ui'

interface Props {
  status: McpStatus
  onApply: (settings: McpSettings) => Promise<void>
  onClose: () => void
  onNotify: (message: string) => void
}

const validPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) >= 1024 && Number(text) < 65536

/** Settings of the built-in MCP server that lets AI agents read the capture, send MSP and drive the I2C device simulator. */
export function McpDialog({ status, onApply, onClose, onNotify }: Props): ReactNode {
  const { settings } = status
  const [port, setPort] = useState(String(settings.port))
  useEffect(() => setPort(String(settings.port)), [settings.port])

  const portOk = validPort(port)
  const portChanged = portOk && Number(port) !== settings.port
  const url = portChanged ? status.url.replace(`:${settings.port}/`, `:${port}/`) : status.url
  const command = `claude mcp add --transport http inav-debug-tool ${url}`
  const apply = (patch: Partial<McpSettings>): void => void onApply({ ...settings, port: portOk ? Number(port) : settings.port, ...patch })
  const copy = (text: string, what: string): void => {
    void navigator.clipboard.writeText(text)
    onNotify(`${what} copied to clipboard`)
  }

  return (
    <Dialog
      title="MCP server"
      onClose={onClose}
      actions={
        <Button variant="filled" onClick={onClose}>
          Done
        </Button>
      }
    >
      <p style={{ marginTop: 0 }}>
        Lets an AI agent (Claude Code, Claude Desktop or any other MCP client) look at the captured traffic, look up message definitions and send MSP through this app, and drive the I2C device simulator (devices, timing, faults, bus log). It is one server for all screens. The server only listens on this computer.
      </p>

      <div className="row" style={{ margin: '16px 0', color: 'var(--md-sys-color-on-surface)' }}>
        <Switch checked={settings.enabled} onChange={(enabled) => apply({ enabled })} label="Enable MCP server" />
        <span className="spacer" />
        <TextField
          label="Port"
          mono
          value={port}
          onChange={setPort}
          invalid={!portOk}
          style={{ width: 96 }}
          onKeyDown={(e) => e.key === 'Enter' && portOk && apply({})}
          fieldTitle="1024-65535"
        />
        <Button variant="tonal" disabled={!portChanged} onClick={() => apply({})}>
          Apply
        </Button>
      </div>

      <div style={{ color: 'var(--md-sys-color-on-surface)' }}>
        <Checkbox
          checked={settings.allowWrite}
          onChange={(allowWrite) => apply({ allowWrite })}
          label="Allow the agent to send MSP, start or stop the session and change the I2C simulator"
          title="Without this only the read-only tools are offered: status, captured messages, summary and definitions, and for the I2C simulator its status, bus log and device memory"
        />
      </div>

      {status.error && (
        <div className="notice error body-medium" style={{ marginTop: 16 }}>
          <Icon name="error" />
          {/EADDRINUSE/.test(status.error) ? `Port ${settings.port} is already in use by another program. Choose a different port.` : `The server could not start: ${status.error}`}
        </div>
      )}

      {settings.enabled && !status.error && (
        <>
          <div className="notice body-medium" style={{ marginTop: 16, alignItems: 'center' }}>
            <span className={`tag ${status.running ? 'ok' : 'warn'}`}>{status.running ? 'RUNNING' : 'STOPPED'}</span>
            <span className="mono selectable grow" style={{ overflowWrap: 'anywhere' }}>
              {status.url}
            </span>
            <IconButton icon="content_copy" label="Copy the server address" size="sm" onClick={() => copy(status.url, 'Address')} />
          </div>
          <p style={{ marginBottom: 6 }}>Add it to Claude Code with:</p>
          <div className="notice body-small" style={{ alignItems: 'center' }}>
            <span className="mono selectable grow" style={{ overflowWrap: 'anywhere' }}>
              {command}
            </span>
            <IconButton icon="content_copy" label="Copy the command" size="sm" onClick={() => copy(command, 'Command')} />
          </div>
        </>
      )}

      {settings.enabled && settings.allowWrite && (
        <div className="notice warn body-small" style={{ marginTop: 16 }}>
          <Icon name="warning" className="sm" />
          An agent with sending enabled can change settings on the connected flight controller. Remove the propellers before letting it send commands.
        </div>
      )}
    </Dialog>
  )
}
