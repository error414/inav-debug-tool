import { useMemo, useState, type ReactNode } from 'react'
import { hexCode, useMsp } from '../msp/context'
import { logStore } from '../store/logStore'
import { Button, cx, Icon, Menu, Segmented, TextField } from './ui'

interface Props {
  x: number
  y: number
  hidden: number[]
  only: number[]
  onChange: (lists: { hidden: number[]; only: number[] }) => void
  onClose: () => void
}

/** Popup for picking which MSP messages the log hides, or which ones it shows exclusively. */
export function MessageFilterMenu({ x, y, hidden, only, onChange, onClose }: Props): ReactNode {
  const ctx = useMsp()
  const [mode, setMode] = useState<'hide' | 'only'>(only.length > 0 && hidden.length === 0 ? 'only' : 'hide')
  const [query, setQuery] = useState('')
  const selected = mode === 'hide' ? hidden : only
  const selectedSet = useMemo(() => new Set(selected), [selected])

  // Messages already seen in the capture come first, then the rest of the definitions.
  const { seen, rest } = useMemo(() => {
    const q = query.trim().toLowerCase()
    const asNumber = /^(0x[0-9a-f]+|\d+)$/.test(q) ? Number(q) : null
    const match = (code: number, name: string): boolean => !q || name.toLowerCase().includes(q) || code === asNumber
    const stats = logStore.stats
    const seenRows = [...stats.values()]
      .map((s) => ({ code: s.code, name: ctx.message(s.code)?.name ?? `Unknown (${s.code})`, count: s.requests + s.responses + s.errors }))
      .filter((r) => match(r.code, r.name))
      .sort((a, b) => b.count - a.count)
    const restRows = ctx.defs.messages.filter((m) => !stats.has(m.code) && match(m.code, m.name)).map((m) => ({ code: m.code, name: m.name, count: 0 }))
    return { seen: seenRows, rest: restRows }
    // The snapshot is taken when the menu opens or the search changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, ctx])

  const setSelected = (codes: number[]): void => onChange(mode === 'hide' ? { hidden: codes, only } : { hidden, only: codes })
  const toggle = (code: number): void => setSelected(selectedSet.has(code) ? selected.filter((c) => c !== code) : [...selected, code])

  const row = (r: { code: number; name: string; count: number }): ReactNode => {
    const checked = selectedSet.has(r.code)
    return (
      <button key={r.code} type="button" role="menuitemcheckbox" aria-checked={checked} className={cx('menu-item state', checked && 'active')} style={{ minHeight: 32 }} onClick={() => toggle(r.code)}>
        <Icon name={checked ? 'check_box' : 'check_box_outline_blank'} className={checked ? 'fill' : undefined} />
        <span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {r.name}
        </span>
        <span className="mono muted body-small">{hexCode(r.code)}</span>
        {r.count > 0 && (
          <span className="mono muted body-small" style={{ minWidth: 44, textAlign: 'right' }}>
            {r.count}×
          </span>
        )}
      </button>
    )
  }

  return (
    <Menu x={x} y={y} items={[]} onClose={onClose}>
      <div style={{ width: 400 }}>
        <div style={{ padding: '4px 12px 10px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Segmented
            dense
            value={mode}
            onChange={setMode}
            options={[
              { value: 'hide', label: `Hide selected${hidden.length ? ` (${hidden.length})` : ''}`, icon: 'visibility_off', title: 'Ticked messages are hidden from the log' },
              { value: 'only', label: `Show only selected${only.length ? ` (${only.length})` : ''}`, icon: 'filter_alt', title: 'Only ticked messages are shown in the log' }
            ]}
          />
          <TextField dense autoFocus leadingIcon="search" placeholder="Search by name or code" value={query} onChange={setQuery} style={{ width: '100%' }} />
        </div>
        <div style={{ maxHeight: '42vh', overflow: 'auto' }}>
          {seen.length > 0 && <div className="menu-label label-medium">Seen in this capture</div>}
          {seen.map(row)}
          {rest.length > 0 && <div className="menu-label label-medium">{seen.length > 0 ? 'Other messages' : 'All messages'}</div>}
          {rest.map(row)}
          {seen.length + rest.length === 0 && <div className="menu-label body-medium">No message matches.</div>}
        </div>
        <div className="row" style={{ padding: '8px 12px 0', borderTop: '1px solid var(--md-sys-color-outline-variant)' }}>
          <span className="body-small muted grow">
            {mode === 'hide' ? `${hidden.length} hidden` : only.length ? `showing only ${only.length}` : 'nothing selected: all messages shown'}
          </span>
          <Button variant="text" dense disabled={selected.length === 0} onClick={() => setSelected([])}>
            Clear
          </Button>
          <Button variant="text" dense disabled={hidden.length + only.length === 0} onClick={() => onChange({ hidden: [], only: [] })}>
            Reset all
          </Button>
        </div>
      </div>
    </Menu>
  )
}
