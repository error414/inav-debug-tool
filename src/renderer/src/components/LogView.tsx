import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { toHex } from '@shared/msp'
import type { SessionStatus } from '@shared/types'
import { formatTime, hexCode, PROTO_LABEL, TYPE_LABEL, useMsp, type MspContext } from '../msp/context'
import { logStore, useLogVersion, type LogEntry } from '../store/logStore'
import { MessageFilterMenu } from './MessageFilterMenu'
import { cx, FilterChip, Icon, IconButton, Menu, TextField, type MenuProps } from './ui'

const ROW_H = 30
const OVERSCAN = 8

export interface FilterState {
  text: string
  toFc: boolean
  toCfg: boolean
  requests: boolean
  responses: boolean
  errors: boolean
  raw: boolean
  injectedOnly: boolean
  /** Message codes hidden from the log (typically polling noise). */
  hidden: number[]
  /** When not empty, only these message codes are shown. */
  only: number[]
}

export const defaultFilter: FilterState = {
  text: '',
  toFc: true,
  toCfg: true,
  requests: true,
  responses: true,
  errors: true,
  raw: true,
  injectedOnly: false,
  hidden: [],
  only: []
}

/** Search terms are OR-ed; a leading "-" excludes. Terms match the message name or its code (decimal / 0x hex). */
export function makePredicate(f: FilterState, ctx: MspContext): (e: LogEntry) => boolean {
  const include: string[] = []
  const exclude: string[] = []
  for (const term of f.text.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    if (term.startsWith('-') || term.startsWith('!')) {
      if (term.length > 1) exclude.push(term.slice(1))
    } else include.push(term)
  }
  const hidden = new Set(f.hidden)
  const only = new Set(f.only)
  const matches = (term: string, name: string, code: number): boolean =>
    name.includes(term) || String(code) === term || hexCode(code).toLowerCase() === term || '0x' + code.toString(16) === term

  return (e) => {
    if (e.dir === 'toFc' ? !f.toFc : !f.toCfg) return false
    if (f.injectedOnly && !e.injected && !e.swallowed) return false
    if (e.kind !== 'msp' || e.code === undefined) return f.raw && include.length === 0
    if (e.type === 'request' ? !f.requests : e.type === 'response' ? !f.responses : !f.errors) return false
    if (hidden.has(e.code)) return false
    if (only.size > 0 && !only.has(e.code)) return false
    if (include.length === 0 && exclude.length === 0) return true
    const name = ctx.name(e).toLowerCase()
    if (exclude.some((t) => matches(t, name, e.code!))) return false
    return include.length === 0 || include.some((t) => matches(t, name, e.code!))
  }
}

export function DirectionLabel({ dir }: { dir: LogEntry['dir'] }): ReactNode {
  return (
    <span className={cx('dir', dir)} title={dir === 'toFc' ? 'Configurator to flight controller' : 'Flight controller to configurator'}>
      <span className="end cfg">CFG</span>
      <Icon name={dir === 'toFc' ? 'arrow_right_alt' : 'arrow_left_alt'} />
      <span className="end fc">FC</span>
    </span>
  )
}

interface RowProps {
  entry: LogEntry
  top: number
  selected: boolean
  pair: boolean
  ctx: MspContext
  onSelect: (entry: LogEntry) => void
  onMenu: (entry: LogEntry, x: number, y: number) => void
}

const Row = memo(function Row({ entry, top, selected, pair, ctx, onSelect, onMenu }: RowProps): ReactNode {
  const msp = entry.kind === 'msp'
  return (
    <div
      className={cx('log-row log-grid', selected && 'selected', !selected && pair && 'pair', !msp && 'raw')}
      style={{ top }}
      onMouseDown={(e) => e.button === 0 && onSelect(entry)}
      onContextMenu={(e) => {
        e.preventDefault()
        onSelect(entry)
        onMenu(entry, e.clientX, e.clientY)
      }}
    >
      <span className="num mono muted">{entry.id}</span>
      <span className="mono">{formatTime(entry.ts)}</span>
      <span className="num mono muted">{entry.rtt !== undefined ? entry.rtt.toFixed(1) : ''}</span>
      <DirectionLabel dir={entry.dir} />
      <span>{msp ? <span className={cx('tag', entry.type)}>{TYPE_LABEL[entry.type!]}</span> : <span className="tag neutral">RAW</span>}</span>
      <span className="muted">{msp ? (entry.proto === 'v2' ? 'V2' : entry.proto === 'v2overv1' ? 'V2/1' : 'V1') : ''}</span>
      <span className="mono">{msp ? hexCode(entry.code!) : ''}</span>
      <span className="name">
        <span>{ctx.name(entry)}</span>
        {entry.crcOk === false && <Icon name="error" className="flag err" />}
        {entry.injected && <Icon name="edit_square" className="flag" />}
        {entry.swallowed && <Icon name="visibility_off" className="flag" />}
        {!entry.forwarded && !entry.swallowed && <Icon name="link_off" className="flag" />}
      </span>
      <span className="num mono muted">{msp ? entry.payload!.length : entry.raw.length}</span>
      <span className="data mono">{ctx.summary(entry)}</span>
    </div>
  )
})

interface Props {
  filter: FilterState
  onFilterChange: (filter: FilterState) => void
  selectedId: number | null
  onSelect: (id: number | null) => void
  status: SessionStatus
  onOpenInBuilder: (entry: LogEntry) => void
  onResend: (entry: LogEntry) => void
  onNotify: (message: string) => void
}

export function LogView({ filter, onFilterChange, selectedId, onSelect, status, onOpenInBuilder, onResend, onNotify }: Props): ReactNode {
  const ctx = useMsp()
  const version = useLogVersion()
  const bodyRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(400)
  const [follow, setFollow] = useState(true)
  const [menu, setMenu] = useState<MenuProps | null>(null)
  const [messageMenu, setMessageMenu] = useState<{ x: number; y: number } | null>(null)
  const userScrollAt = useRef(0)
  const messageAnchor = useRef<HTMLSpanElement>(null)

  const view = logStore.view
  const set = <K extends keyof FilterState>(key: K, value: FilterState[K]): void => onFilterChange({ ...filter, [key]: value })

  useEffect(() => {
    logStore.setPredicate(makePredicate(filter, ctx))
  }, [filter, ctx])

  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (follow && el) el.scrollTop = el.scrollHeight
  }, [version, follow, height])

  const selectEntry = useCallback((entry: LogEntry) => onSelect(entry.id), [onSelect])

  const openMenu = useCallback(
    (entry: LogEntry, x: number, y: number) => {
      const msp = entry.kind === 'msp' && entry.code !== undefined
      const name = ctx.name(entry)
      setMenu({
        x,
        y,
        onClose: () => setMenu(null),
        items: [
          { label: 'Open in builder', icon: 'build', disabled: !msp, onClick: () => onOpenInBuilder(entry) },
          { label: `Send again to ${entry.dir === 'toFc' ? 'FC' : 'configurator'}`, icon: 'replay', disabled: !status.running, onClick: () => onResend(entry) },
          'divider',
          { label: `Hide ${name}`, icon: 'visibility_off', disabled: !msp, onClick: () => onFilterChange({ ...filter, hidden: [...new Set([...filter.hidden, entry.code!])], only: filter.only.filter((c) => c !== entry.code) }) },
          { label: `Show only ${name}`, icon: 'center_focus_strong', disabled: !msp, onClick: () => onFilterChange({ ...filter, only: [entry.code!], hidden: filter.hidden.filter((c) => c !== entry.code) }) },
          { label: 'Message filter…', icon: 'filter_alt', onClick: () => setMessageMenu({ x, y }) },
          'divider',
          {
            label: 'Copy frame as hex',
            icon: 'content_copy',
            onClick: () => {
              void navigator.clipboard.writeText(toHex(entry.raw))
              onNotify('Frame copied to clipboard')
            }
          },
          {
            label: 'Copy payload as hex',
            icon: 'content_copy',
            disabled: !msp,
            onClick: () => {
              void navigator.clipboard.writeText(toHex(entry.payload ?? new Uint8Array(0)))
              onNotify('Payload copied to clipboard')
            }
          }
        ]
      })
    },
    [ctx, filter, onFilterChange, onNotify, onOpenInBuilder, onResend, status.running]
  )

  const selectedIndex = useMemo(() => {
    if (selectedId === null) return -1
    // The view is sorted by id, so a binary search finds the row.
    let lo = 0
    let hi = view.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (view[mid].id === selectedId) return mid
      if (view[mid].id < selectedId) lo = mid + 1
      else hi = mid - 1
    }
    return -1
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, view, version])

  const scrollToIndex = (index: number): void => {
    const el = bodyRef.current
    if (!el) return
    const top = index * ROW_H
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const page = Math.max(1, Math.floor(height / ROW_H) - 1)
    const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -Infinity, End: Infinity }
    const move = moves[e.key]
    if (move === undefined || view.length === 0) return
    e.preventDefault()
    const from = selectedIndex < 0 ? (move > 0 ? -1 : view.length) : selectedIndex
    const index = Math.max(0, Math.min(view.length - 1, move === Infinity ? view.length - 1 : move === -Infinity ? 0 : from + move))
    setFollow(e.key === 'End')
    onSelect(view[index].id)
    scrollToIndex(index)
  }

  const exportLog = async (): Promise<void> => {
    const rows = view.map((e) => ({
      id: e.id,
      time: new Date(e.ts).toISOString(),
      timestampMs: Number(e.ts.toFixed(3)),
      direction: e.dir === 'toFc' ? 'CFG->FC' : 'FC->CFG',
      kind: e.kind,
      type: e.type,
      protocol: e.proto ? PROTO_LABEL[e.proto] : undefined,
      code: e.code,
      name: e.kind === 'msp' ? ctx.name(e) : undefined,
      flags: e.flags,
      crcOk: e.crcOk,
      injected: e.injected || undefined,
      replyHiddenFromConfigurator: e.swallowed || undefined,
      roundTripMs: e.rtt !== undefined ? Number(e.rtt.toFixed(3)) : undefined,
      payloadHex: e.payload ? toHex(e.payload) : undefined,
      frameHex: toHex(e.raw),
      decoded: ctx.summary(e)
    }))
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
    const saved = await window.mspDebug.saveFile(`msp-capture-${stamp}.json`, JSON.stringify(rows, null, 1))
    if (saved) onNotify(`Exported ${rows.length} entries`)
  }

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN)
  const last = Math.min(view.length, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN)
  const pairId = logStore.get(selectedId)?.pairId
  const rows: ReactNode[] = []
  for (let i = first; i < last; i++) {
    const entry = view[i]
    rows.push(<Row key={entry.id} entry={entry} top={i * ROW_H} selected={entry.id === selectedId} pair={entry.id === pairId} ctx={ctx} onSelect={selectEntry} onMenu={openMenu} />)
  }

  const messageFilterActive = filter.hidden.length + filter.only.length > 0
  const openMessageMenu = (): void => {
    const r = messageAnchor.current?.getBoundingClientRect() ?? new DOMRect(200, 150, 0, 0)
    setMessageMenu({ x: r.left, y: r.bottom + 6 })
  }

  const totals = logStore.totals
  const seconds = totals.lastTs > totals.firstTs ? (totals.lastTs - totals.firstTs) / 1000 : 0

  return (
    <div className="pane">
      <div className="toolbar">
        <div className="toolbar-filters">
        <TextField
          className="search"
          dense
          leadingIcon="search"
          placeholder="Filter: STATUS 0x2000 -MSP_RC"
          fieldTitle="Message name or code (decimal / 0x hex). Several terms are OR-ed, a leading minus excludes."
          value={filter.text}
          onChange={(v) => set('text', v)}
          trailing={filter.text ? <IconButton icon="close" label="Clear filter" size="xs" onClick={() => set('text', '')} /> : undefined}
        />
        <FilterChip dense tone="primary" label="CFG → FC" selected={filter.toFc} onClick={() => set('toFc', !filter.toFc)} />
        <FilterChip dense tone="tertiary" label="FC → CFG" selected={filter.toCfg} onClick={() => set('toCfg', !filter.toCfg)} />
        <span className="divider-v" />
        <FilterChip dense tone="primary" label="REQ" selected={filter.requests} onClick={() => set('requests', !filter.requests)} title="Requests (<)" />
        <FilterChip dense tone="tertiary" label="RES" selected={filter.responses} onClick={() => set('responses', !filter.responses)} title="Responses (>)" />
        <FilterChip dense tone="error" label="ERR" selected={filter.errors} onClick={() => set('errors', !filter.errors)} title="Error replies (!)" />
        <FilterChip dense tone="secondary" label="RAW" selected={filter.raw} onClick={() => set('raw', !filter.raw)} title="Bytes that are not MSP frames (CLI text, noise)" />
        <span className="divider-v" />
        <FilterChip dense tone="warning" label="Injected" selected={filter.injectedOnly} onClick={() => set('injectedOnly', !filter.injectedOnly)} title="Show only frames sent from this app and the replies hidden from the configurator" />
        <span className="divider-v" />
        <span ref={messageAnchor} style={{ display: 'inline-flex' }}>
        <IconButton
          icon="filter_alt"
          tone="warning"
          label="Message filter: pick the messages to hide, or the only ones to show"
          size="sm"
          selected={messageFilterActive}
          onClick={openMessageMenu}
        />
        </span>
        {messageFilterActive && (
          <FilterChip
            dense
            selected
            label={[filter.only.length ? `only ${filter.only.length}` : '', filter.hidden.length ? `${filter.hidden.length} hidden` : ''].filter(Boolean).join(', ')}
            title="Message filter is active - click to edit"
            onClick={openMessageMenu}
          />
        )}
        </div>
        <div className="toolbar-actions">
        <IconButton icon="vertical_align_bottom" tone="success" label={follow ? 'Following new messages' : 'Follow new messages'} size="sm" selected={follow} onClick={() => setFollow(!follow)} />
        <IconButton
          icon={logStore.paused ? 'play_arrow' : 'pause'}
          label={logStore.paused ? 'Resume capture' : 'Pause capture (traffic keeps flowing, it is just not recorded)'}
          size="sm"
          tone="warning"
          selected={logStore.paused}
          onClick={() => logStore.setPaused(!logStore.paused)}
        />
        <IconButton icon="download" tone="tertiary" label="Export the filtered log as JSON" size="sm" disabled={view.length === 0} onClick={() => void exportLog()} />
        <IconButton
          icon="delete_sweep"
          label="Clear log"
          size="sm"
          tone="error"
          disabled={logStore.entries.length === 0}
          onClick={() => {
            logStore.clear()
            onSelect(null)
          }}
        />
        </div>
      </div>

      <div className="log-grid log-head label-medium">
        <span className="num">#</span>
        <span>Time</span>
        <span className="num" title="Round trip: time between a request and its response">
          RTT ms
        </span>
        <span>Direction</span>
        <span>Type</span>
        <span>Ver</span>
        <span>Code</span>
        <span>Message</span>
        <span className="num">Bytes</span>
        <span>Payload</span>
      </div>

      <div
        ref={bodyRef}
        className="log-body selectable"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onWheel={() => (userScrollAt.current = Date.now())}
        onMouseDown={(e) => {
          // Dragging the scrollbar counts as the user scrolling.
          if (e.nativeEvent.offsetX >= e.currentTarget.clientWidth) userScrollAt.current = Date.now() + 60_000
        }}
        onMouseUp={() => {
          if (userScrollAt.current > Date.now()) userScrollAt.current = Date.now()
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          setScrollTop(el.scrollTop)
          if (Date.now() - userScrollAt.current < 400) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H)
        }}
      >
        <div style={{ height: view.length * ROW_H }} />
        {rows}
        {view.length === 0 && (
          <div className="empty">
            <Icon name={logStore.entries.length ? 'filter_alt_off' : 'sensors'} />
            <span className="title-medium">{logStore.entries.length ? 'No messages match the filter' : status.running ? 'Waiting for traffic' : 'Nothing captured yet'}</span>
            <span className="body-medium">
              {logStore.entries.length
                ? 'Adjust the search text, the filter chips or the message filter above.'
                : status.running
                  ? 'Connect the configurator to the address shown above, or send a message from the builder.'
                  : 'Choose the flight controller port and press Start.'}
            </span>
          </div>
        )}
      </div>

      <div className="statusline body-small">
        <span>
          {view.length === logStore.entries.length ? `${view.length} entries` : `${view.length} of ${logStore.entries.length} entries shown`}
        </span>
        <span>{seconds > 1 ? `${(totals.frames / seconds).toFixed(1)} frames/s` : ''}</span>
        {totals.crcErrors > 0 && <span className="error-text">{totals.crcErrors} checksum errors</span>}
        {logStore.paused && <span className="tag warn">CAPTURE PAUSED</span>}
        <span className="spacer" />
        <span className="mono">to FC {status.bytesToFc.toLocaleString('en-US')} B</span>
        <span className="mono">to CFG {status.bytesToCfg.toLocaleString('en-US')} B</span>
      </div>

      {menu && <Menu {...menu} />}
      {messageMenu && (
        <MessageFilterMenu
          x={messageMenu.x}
          y={messageMenu.y}
          hidden={filter.hidden}
          only={filter.only}
          onChange={(lists) => onFilterChange({ ...filter, ...lists })}
          onClose={() => setMessageMenu(null)}
        />
      )}
    </div>
  )
}
