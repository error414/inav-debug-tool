import { useState, type ReactNode } from 'react'
import { toHex } from '@shared/msp'
import type { SessionStatus } from '@shared/types'
import { formatTime, hexCode, printable, PROTO_LABEL, useMsp } from '../msp/context'
import type { DecodedNode } from '@shared/defs/decode'
import { logStore, useLogVersion, type LogEntry } from '../store/logStore'
import { DirectionLabel } from './LogView'
import { Button, cx, Icon, Segmented } from './ui'

interface Range {
  offset: number
  length: number
}

/** Offset of the MSP payload inside the complete frame. */
function payloadOffset(entry: LogEntry): number {
  if (entry.kind !== 'msp' || !entry.payload) return 0
  const trailer = entry.proto === 'v2overv1' ? 2 : 1
  return entry.raw.length - entry.payload.length - trailer
}

function HexView({ bytes, highlight, payload }: { bytes: Uint8Array; highlight: Range | null; payload: Range | null }): ReactNode {
  if (bytes.length === 0) return <div className="hex muted">(empty)</div>
  const lines: ReactNode[] = []
  for (let off = 0; off < bytes.length; off += 16) {
    const cells: ReactNode[] = []
    let ascii = ''
    for (let i = off; i < Math.min(off + 16, bytes.length); i++) {
      const b = bytes[i]
      const hl = highlight && i >= highlight.offset && i < highlight.offset + highlight.length
      const inPayload = !payload || (i >= payload.offset && i < payload.offset + payload.length)
      cells.push(
        <span key={i} className={cx('b', hl ? 'hl' : inPayload ? 'payload' : 'frame')}>
          {b.toString(16).padStart(2, '0').toUpperCase()}
        </span>
      )
      if (i % 16 === 7) cells.push(' ')
      ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.'
    }
    const missing = off + 16 - Math.min(off + 16, bytes.length)
    lines.push(
      <div key={off}>
        <span className="off">{off.toString(16).padStart(4, '0').toUpperCase()} </span>
        {cells}
        {' '.repeat(missing * 3 + (missing > 8 ? 1 : 0))}
        <span className="ascii"> {ascii}</span>
      </div>
    )
  }
  return <div className="hex selectable">{lines}</div>
}

function FieldRows({ nodes, depth, hover, onHover }: { nodes: DecodedNode[]; depth: number; hover: DecodedNode | null; onHover: (n: DecodedNode | null) => void }): ReactNode {
  return nodes.map((node, i) => {
    const container = node.kind === 'group' || node.kind === 'item'
    return [
      <tr
        key={`${depth}-${i}`}
        className={cx(hover === node && 'hl', container && 'groupRow', node.missing && 'missing')}
        onMouseEnter={() => onHover(node)}
        onMouseLeave={() => onHover(null)}
      >
        <td style={{ paddingLeft: 8 + depth * 14 }}>
          <div className="fname">{node.name}</div>
          {node.field?.desc && (
            <div className="fdesc body-small" title={node.field.desc}>
              {node.field.desc}
            </div>
          )}
        </td>
        <td className="muted body-small" style={{ whiteSpace: 'nowrap' }}>
          {container ? '' : `${node.field?.ctype ?? '?'}${node.field?.array ? `[${node.field.array_size || ''}]` : ''}`}
        </td>
        <td>
          <div className={cx('fval selectable', node.error && 'error-text')}>
            {node.display}
            {node.field?.units && !node.missing && !container ? <span className="muted"> {node.field.units}</span> : null}
          </div>
          {node.detail && <div className="fdetail selectable">{node.detail}</div>}
          {node.error && <div className="fdetail error-text">{node.error}</div>}
        </td>
      </tr>,
      node.children && <FieldRows key={`${depth}-${i}-c`} nodes={node.children} depth={depth + 1} hover={hover} onHover={onHover} />
    ]
  })
}

interface Props {
  entryId: number | null
  status: SessionStatus
  onSelect: (id: number) => void
  onOpenInBuilder: (entry: LogEntry) => void
  onResend: (entry: LogEntry) => void
  onNotify: (message: string) => void
}

export function DetailPanel({ entryId, status, onSelect, onOpenInBuilder, onResend, onNotify }: Props): ReactNode {
  const ctx = useMsp()
  useLogVersion()
  const [hover, setHover] = useState<DecodedNode | null>(null)
  const [hexMode, setHexMode] = useState<'payload' | 'frame'>('payload')
  const entry = logStore.get(entryId)

  if (!entry) {
    return (
      <div className="panel-scroll">
        <div className="empty">
          <Icon name="ads_click" />
          <span className="title-medium">No message selected</span>
          <span className="body-medium">Select a row in the log to see its decoded fields and raw bytes.</span>
        </div>
      </div>
    )
  }

  const msp = entry.kind === 'msp'
  const msg = ctx.message(entry.code)
  const decoded = ctx.decode(entry)
  const payload = entry.payload ?? new Uint8Array(0)
  const pOff = payloadOffset(entry)
  const showFrame = hexMode === 'frame' || !msp
  const highlight: Range | null = hover && msp ? { offset: hover.offset + (showFrame ? pOff : 0), length: hover.length } : null
  const pair = logStore.get(entry.pairId)
  const copy = (text: string, what: string): void => {
    void navigator.clipboard.writeText(text)
    onNotify(`${what} copied to clipboard`)
  }

  return (
    <div className="panel-scroll">
      <div className="section">
        <div className="row wrap" style={{ marginBottom: 4 }}>
          <span className="title-large selectable" style={{ overflowWrap: 'anywhere' }}>
            {ctx.name(entry)}
          </span>
        </div>
        <div className="row wrap" style={{ marginBottom: 12 }}>
          <DirectionLabel dir={entry.dir} />
          {msp ? <span className={cx('tag', entry.type)}>{entry.type === 'request' ? 'REQUEST <' : entry.type === 'response' ? 'RESPONSE >' : 'ERROR !'}</span> : <span className="tag neutral">NON-MSP DATA</span>}
          {msp && <span className="tag neutral">MSP {PROTO_LABEL[entry.proto!]}</span>}
          {entry.crcOk === false && <span className="tag error">BAD CHECKSUM</span>}
          {entry.injected && <span className="tag warn">INJECTED</span>}
          {entry.swallowed && <span className="tag warn">HIDDEN FROM CONFIGURATOR</span>}
          {!entry.forwarded && !entry.swallowed && <span className="tag error">NOT FORWARDED</span>}
          {msg?.notImplemented && <span className="tag neutral">NOT IMPLEMENTED</span>}
        </div>

        <dl className="kv body-medium selectable">
          <dt>Entry</dt>
          <dd className="mono">
            #{entry.id} at {formatTime(entry.ts)}
          </dd>
          {msp && (
            <>
              <dt>Code</dt>
              <dd className="mono">
                {entry.code} ({hexCode(entry.code!)})
              </dd>
              <dt>Payload</dt>
              <dd className="mono">
                {payload.length} bytes, frame {entry.raw.length} bytes
              </dd>
              {entry.proto !== 'v1' && entry.proto !== 'v1jumbo' && (
                <>
                  <dt>Flags</dt>
                  <dd className="mono">{hexCode(entry.flags ?? 0)}</dd>
                </>
              )}
            </>
          )}
          {entry.rtt !== undefined && (
            <>
              <dt>Round trip</dt>
              <dd className="mono">{entry.rtt.toFixed(2)} ms</dd>
            </>
          )}
          {decoded?.variant && (
            <>
              <dt>Variant</dt>
              <dd>{decoded.variant.key}</dd>
            </>
          )}
        </dl>

        <div className="row wrap" style={{ marginTop: 12 }}>
          {msp && (
            <Button variant="tonal" dense icon="build" onClick={() => onOpenInBuilder(entry)}>
              Open in builder
            </Button>
          )}
          <Button variant="outlined" dense icon="replay" disabled={!status.running} onClick={() => onResend(entry)}>
            Send again
          </Button>
          {pair && (
            <Button variant="text" dense icon={entry.type === 'request' ? 'south' : 'north'} onClick={() => onSelect(pair.id)}>
              {entry.type === 'request' ? 'Go to response' : 'Go to request'}
            </Button>
          )}
        </div>
      </div>

      {msg && (msg.description || msg.notes) && (
        <div className="section selectable">
          <h3>Description</h3>
          <div className="body-medium">{msg.description}</div>
          {msg.notes && (
            <div className="body-small muted" style={{ marginTop: 6 }}>
              {msg.notes}
            </div>
          )}
          {msg.replacedBy && (
            <div className="body-small muted" style={{ marginTop: 6 }}>
              Deprecated{msg.replacedBy.length ? `, replaced by ${msg.replacedBy.join(', ')}` : ''}.
            </div>
          )}
        </div>
      )}

      {msp && (
        <div className="section">
          <h3>Decoded payload</h3>
          {entry.type === 'error' ? (
            <div className="notice error body-medium">
              <Icon name="error" />
              The flight controller rejected this command (error reply). It is either unsupported or its payload was invalid.
            </div>
          ) : !msg ? (
            <div className="notice body-medium">
              <Icon name="help" />
              Code {entry.code} is not in the loaded definitions ({ctx.source.fileName}). Load a newer definition file to decode it.
            </div>
          ) : !decoded?.part ? (
            <div className="notice body-medium">
              <Icon name="info" />
              {payload.length === 0
                ? `This ${entry.type === 'request' ? 'request' : 'response'} carries no payload.`
                : `The definition says this ${entry.type === 'request' ? 'request' : 'response'} has no payload, but ${payload.length} bytes were sent.`}
            </div>
          ) : (
            <>
              {decoded.error && (
                <div className="notice error body-medium" style={{ marginBottom: 8 }}>
                  <Icon name="error" />
                  {decoded.error}
                </div>
              )}
              {!decoded.error && decoded.leftover > 0 && (
                <div className="notice warn body-medium" style={{ marginBottom: 8 }}>
                  <Icon name="warning" />
                  {decoded.leftover} trailing byte{decoded.leftover === 1 ? ' is' : 's are'} not described by the definition.
                </div>
              )}
              {decoded.nodes.length === 0 ? (
                <div className="body-medium muted">Empty payload.</div>
              ) : (
                <div className="card" style={{ overflow: 'hidden' }}>
                  <table className="fields body-medium">
                    <thead>
                      <tr>
                        <th>Field</th>
                        <th>Type</th>
                        <th>Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      <FieldRows nodes={decoded.nodes} depth={0} hover={hover} onHover={setHover} />
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="section">
        <h3>
          <span className="grow">Raw bytes</span>
          {msp && (
            <Segmented
              dense
              value={hexMode}
              onChange={setHexMode}
              options={[
                { value: 'payload', label: 'Payload' },
                { value: 'frame', label: 'Frame' }
              ]}
            />
          )}
          <Button variant="text" dense icon="content_copy" onClick={() => copy(toHex(showFrame ? entry.raw : payload), showFrame ? 'Frame' : 'Payload')}>
            Copy
          </Button>
        </h3>
        <div className="card">
          <HexView bytes={showFrame ? entry.raw : payload} highlight={highlight} payload={showFrame && msp ? { offset: pOff, length: payload.length } : null} />
        </div>
        {!msp && (
          <div className="body-small muted selectable" style={{ marginTop: 8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {printable(entry.raw, 2000)}
          </div>
        )}
      </div>
    </div>
  )
}
