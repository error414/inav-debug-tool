import { useMemo, useState, type ReactNode } from 'react'
import { hexCode, useMsp } from '../msp/context'
import { useTick } from '../store/hooks'
import { logStore, type CodeStats } from '../store/logStore'
import { Icon } from './ui'

type SortKey = 'name' | 'code' | 'requests' | 'responses' | 'errors' | 'rate' | 'avg' | 'max' | 'bytes'

const COLUMNS: { key: SortKey; label: string; title?: string }[] = [
  { key: 'name', label: 'Message' },
  { key: 'code', label: 'Code' },
  { key: 'requests', label: 'Req' },
  { key: 'responses', label: 'Res' },
  { key: 'errors', label: 'Err' },
  { key: 'rate', label: 'Hz', title: 'Requests per second over the whole capture' },
  { key: 'avg', label: 'Avg ms', title: 'Average round trip time' },
  { key: 'max', label: 'Max ms', title: 'Longest round trip time' },
  { key: 'bytes', label: 'Bytes' }
]

export function StatsPanel({ onShowOnly }: { onShowOnly: (code: number) => void }): ReactNode {
  const ctx = useMsp()
  const tick = useTick(500)
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'requests', desc: true })

  const totals = logStore.totals
  const seconds = totals.lastTs > totals.firstTs ? (totals.lastTs - totals.firstTs) / 1000 : 0

  const rows = useMemo(() => {
    const value = (s: CodeStats, key: SortKey): number | string => {
      switch (key) {
        case 'name': return ctx.message(s.code)?.name ?? `~${s.code}`
        case 'code': return s.code
        case 'rate': return s.requests
        case 'avg': return s.rttCount ? s.rttSum / s.rttCount : -1
        case 'max': return s.rttCount ? s.rttMax : -1
        default: return s[key]
      }
    }
    const list = [...logStore.stats.values()]
    list.sort((a, b) => {
      const va = value(a, sort.key)
      const vb = value(b, sort.key)
      const cmp = typeof va === 'string' || typeof vb === 'string' ? String(va).localeCompare(String(vb)) : va - vb
      return sort.desc ? -cmp : cmp
    })
    return list
    // `tick` refreshes the snapshot twice a second.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, sort, ctx])

  if (rows.length === 0) {
    return (
      <div className="panel-scroll">
        <div className="empty">
          <Icon name="monitoring" />
          <span className="title-medium">No statistics yet</span>
          <span className="body-medium">Per-message counts, rates and response times appear here once traffic is captured.</span>
        </div>
      </div>
    )
  }

  return (
    <div className="panel-scroll">
      <div className="section">
        <dl className="kv body-medium">
          <dt>MSP frames</dt>
          <dd className="mono">
            {totals.frames.toLocaleString('en-US')}
            {seconds > 1 ? ` (${(totals.frames / seconds).toFixed(1)} per second)` : ''}
          </dd>
          <dt>Captured</dt>
          <dd className="mono">
            {totals.bytes.toLocaleString('en-US')} bytes in {seconds.toFixed(1)} s
          </dd>
          <dt>Non-MSP data</dt>
          <dd className="mono">{totals.rawBytes.toLocaleString('en-US')} bytes</dd>
          <dt>Checksum errors</dt>
          <dd className={totals.crcErrors ? 'mono error-text' : 'mono'}>{totals.crcErrors}</dd>
        </dl>
      </div>
      <table className="stats body-small">
        <thead>
          <tr>
            {COLUMNS.map((c) => (
              <th key={c.key} title={c.title} onClick={() => setSort({ key: c.key, desc: sort.key === c.key ? !sort.desc : c.key !== 'name' })}>
                {c.label}
                {sort.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.code} onClick={() => onShowOnly(s.code)} title="Click to show only this message in the log" style={{ cursor: 'pointer' }}>
              <td>{ctx.message(s.code)?.name ?? 'Unknown'}</td>
              <td className="mono">{hexCode(s.code)}</td>
              <td className="mono">{s.requests}</td>
              <td className="mono">{s.responses}</td>
              <td className={s.errors ? 'mono error-text' : 'mono'}>{s.errors}</td>
              <td className="mono">{seconds > 1 ? (s.requests / seconds).toFixed(1) : ''}</td>
              <td className="mono">{s.rttCount ? (s.rttSum / s.rttCount).toFixed(1) : ''}</td>
              <td className="mono">{s.rttCount ? s.rttMax.toFixed(1) : ''}</td>
              <td className="mono">{s.bytes.toLocaleString('en-US')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
