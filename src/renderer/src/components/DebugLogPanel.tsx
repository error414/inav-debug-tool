import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatTime } from '../msp/context'
import { logStore, useLogVersion, type DebugLine, type LogStore } from '../store/logStore'
import { Checkbox, Icon, IconButton, TextField } from './ui'

/** Lines kept in the DOM; older ones stay in the store and in exports. */
const MAX_RENDERED = 2000

interface Props {
  /** Which capture to show; defaults to the MSP pass-through session. */
  store?: LogStore
  /** Whether MSP_DEBUGMSG frames are currently hidden from the message log (omit where there is no message log). */
  hiddenInLog?: boolean
  onHiddenInLogChange?: (hide: boolean) => void
  onShowFrame?: (entryId: number) => void
  onNotify: (message: string) => void
}

const asText = (lines: DebugLine[]): string => lines.map((l) => `${formatTime(l.ts)} ${l.text}`).join('\n') + '\n'

/** The firmware prefixes every line with its uptime, e.g. "[     1.409] ". */
const FC_TIME = /^\[\s*\d+\.\d+\]\s?/

function LineText({ text, needle }: { text: string; needle: string }): ReactNode {
  const prefix = FC_TIME.exec(text)?.[0] ?? ''
  const rest = text.slice(prefix.length)
  const at = needle ? rest.toLowerCase().indexOf(needle) : -1
  return (
    <span className="x">
      {prefix && <span className="fct">{prefix}</span>}
      {at < 0 ? (
        rest
      ) : (
        <>
          {rest.slice(0, at)}
          <mark>{rest.slice(at, at + needle.length)}</mark>
          {rest.slice(at + needle.length)}
        </>
      )}
    </span>
  )
}

/** Firmware log (`LOG_*()` output) that the FC pushes as unsolicited MSP_DEBUGMSG frames. */
export function DebugLogPanel({ store = logStore, hiddenInLog, onHiddenInLogChange, onShowFrame, onNotify }: Props): ReactNode {
  const version = useLogVersion(store)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [follow, setFollow] = useState(true)
  const userScrollAt = useRef(0)

  const all = store.debug
  const needle = query.trim().toLowerCase()
  const matching = useMemo(
    () => (needle ? all.filter((l) => l.text.toLowerCase().includes(needle)) : all),
    // `version` changes whenever lines are added or cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [all, needle, version]
  )
  const shown = matching.length > MAX_RENDERED ? matching.slice(-MAX_RENDERED) : matching

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (follow && el) el.scrollTop = el.scrollHeight
  }, [version, follow, shown.length])

  return (
    <>
      <div className="toolbar">
        <div className="toolbar-filters">
          <TextField
            className="search"
            dense
            leadingIcon="search"
            placeholder="Search the debug log"
            value={query}
            onChange={setQuery}
            trailing={query ? <IconButton icon="close" label="Clear search" size="xs" onClick={() => setQuery('')} /> : undefined}
          />
        </div>
        <div className="toolbar-actions">
          <IconButton icon="vertical_align_bottom" tone="success" label={follow ? 'Following new lines' : 'Follow new lines'} size="sm" selected={follow} onClick={() => setFollow(!follow)} />
          <IconButton
            icon="content_copy"
            label="Copy the shown lines"
            size="sm"
            tone="primary"
            disabled={matching.length === 0}
            onClick={() => {
              void navigator.clipboard.writeText(asText(matching))
              onNotify(`${matching.length} line${matching.length === 1 ? '' : 's'} copied to clipboard`)
            }}
          />
          <IconButton
            icon="download"
            label="Save the shown lines as a text file"
            size="sm"
            tone="tertiary"
            disabled={matching.length === 0}
            onClick={() => {
              const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
              void window.mspDebug.saveFile(`inav-debug-${stamp}.log`, asText(matching)).then((saved) => saved && onNotify(`Saved ${matching.length} lines`))
            }}
          />
          <IconButton icon="delete_sweep" tone="error" label="Clear the debug log" size="sm" disabled={all.length === 0} onClick={() => store.clearDebug()} />
        </div>
      </div>

      <div
        ref={bodyRef}
        className="dbg-body selectable"
        onWheel={() => (userScrollAt.current = Date.now())}
        onMouseDown={(e) => {
          if (e.nativeEvent.offsetX >= e.currentTarget.clientWidth) userScrollAt.current = Date.now() + 60_000
        }}
        onMouseUp={() => {
          if (userScrollAt.current > Date.now()) userScrollAt.current = Date.now()
        }}
        onScroll={(e) => {
          const el = e.currentTarget
          if (Date.now() - userScrollAt.current < 400) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24)
        }}
      >
        {matching.length > shown.length && (
          <div className="dbg-line muted" style={{ gridTemplateColumns: '1fr' }}>
            {matching.length - shown.length} older lines are not displayed. Copy or save to get all of them.
          </div>
        )}
        {shown.map((line) => (
          <div key={line.n} className="dbg-line" title={onShowFrame ? 'Double-click to open the MSP frame' : undefined} onDoubleClick={onShowFrame ? () => onShowFrame(line.entryId) : undefined}>
            <span className="t">{formatTime(line.ts)}</span>
            <LineText text={line.text} needle={needle} />
          </div>
        ))}
        {all.length === 0 && (
          <div className="empty" style={{ fontFamily: 'var(--font)' }}>
            <Icon name="terminal" />
            <span className="title-medium">No debug messages yet</span>
            <span className="body-medium">
              The flight controller sends its log as MSP_DEBUGMSG once the port it is connected through has the LOG function next to MSP. In the INAV CLI (20 is the USB VCP port):
            </span>
            <pre className="dbg-code">{'serial 20 32769 115200 115200 0 115200\nset log_level = DEBUG\nset log_topics = 4294967295\nsave'}</pre>
          </div>
        )}
        {all.length > 0 && matching.length === 0 && (
          <div className="empty" style={{ fontFamily: 'var(--font)' }}>
            <Icon name="search_off" />
            <span className="body-medium">No line contains “{query.trim()}”.</span>
          </div>
        )}
      </div>

      <div className="statusline body-small">
        <span>{needle ? `${matching.length} of ${all.length} lines` : `${all.length} line${all.length === 1 ? '' : 's'}`}</span>
        <span className="spacer" />
        {onHiddenInLogChange && <Checkbox checked={!!hiddenInLog} onChange={onHiddenInLogChange} label="Hide MSP_DEBUGMSG in the message log" title="Keeps the debug frames out of the main log; they are still collected here" />}
      </div>
    </>
  )
}
