import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { toHex } from '@shared/msp'
import type { SessionStatus } from '@shared/types'
import { buildFrame, resolvePart, selectKind, selectMessage, withFreshForm, type BuilderState } from '../msp/builder'
import { hexCode, useMsp, type MspContext } from '../msp/context'
import { countFieldIndex, defaultFields, parseInteger, type FormValue } from '@shared/defs/encode'
import { flagEntries } from '@shared/defs/enums'
import { ctypeInfo, fieldLabel, type FieldDef, type MsgDef } from '@shared/defs/schema'
import { usePersistentState } from '../store/hooks'
import { Button, Checkbox, cx, FilterChip, Icon, IconButton, Menu, Segmented, SelectField, Switch, TextField } from './ui'

// ------------------------------------------------------------ message picker

export function MessagePicker({ ctx, code, onPick, label = 'Message' }: { ctx: MspContext; code: number | null; onPick: (code: number) => void; label?: string }): ReactNode {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const current = code === null ? undefined : ctx.defs.byCode.get(code)

  const options = useMemo(() => {
    const q = query.trim().toLowerCase()
    const asNumber = /^(0x[0-9a-f]+|\d+)$/.test(q) ? Number(q) : null
    const found: { code: number; msg?: MsgDef }[] = []
    for (const msg of ctx.defs.messages) {
      if (!q || msg.name.toLowerCase().includes(q) || msg.code === asNumber) found.push({ code: msg.code, msg })
      if (found.length >= 100) break
    }
    if (asNumber !== null && asNumber <= 0xffff && !ctx.defs.byCode.has(asNumber)) found.unshift({ code: asNumber })
    return found
  }, [query, ctx])

  useEffect(() => setActive(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const pick = (c: number): void => {
    onPick(c)
    setOpen(false)
    setQuery('')
  }

  return (
    <div className="combo">
      <TextField
        label={label}
        leadingIcon="search"
        style={{ width: '100%' }}
        placeholder="Search by name or code"
        value={open ? query : code === null ? '' : `${current?.name ?? 'Custom message'}  (${code} / ${hexCode(code)})`}
        onChange={(v) => {
          setQuery(v)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
            setActive((a) => Math.min(options.length - 1, a + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActive((a) => Math.max(0, a - 1))
          } else if (e.key === 'Enter' && open && options[active]) {
            e.preventDefault()
            pick(options[active].code)
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'Escape') {
            ;(e.target as HTMLInputElement).blur()
          }
        }}
      />
      {open && (
        <div className="combo-list" ref={listRef} onMouseDown={(e) => e.preventDefault()}>
          {options.length === 0 && <div className="menu-label body-medium">No message matches. Type a numeric code to send a custom message.</div>}
          {options.map((o, i) => (
            <button key={o.code} type="button" className={cx('menu-item state', i === active && 'active')} onMouseEnter={() => setActive(i)} onClick={() => pick(o.code)}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.msg?.name ?? 'Custom message (not in definitions)'}</span>
              <span className="mono muted body-small">
                {o.code} / {hexCode(o.code)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// --------------------------------------------------------------- field form

type Errors = Map<string, string>

function typeLabel(field: FieldDef): string {
  const base = field.polymorph ? 'bytes' : (field.ctype ?? 'bytes')
  if (!field.array) return base
  return `${base}[${field.array_size && field.array_size > 0 ? field.array_size : ''}]`
}

function ValueControl({ field, text, onText, error, disabled, ctx }: { field: FieldDef; text: string; onText: (t: string) => void; error?: string; disabled?: boolean; ctx: MspContext }): ReactNode {
  const info = ctypeInfo(field)
  const scalar = !!info && !field.array && !info.float
  const enumDef = field.enum ? ctx.enums.get(field.enum) : undefined
  const value = scalar ? parseInteger(text) : null

  let placeholder = ''
  if (!info) placeholder = 'hex bytes, e.g. 0A 1B 2C'
  else if (field.array && field.ctype === 'char') placeholder = field.array_size ? `text, up to ${field.array_size} chars` : 'text'
  else if (field.array) placeholder = 'values separated by commas'

  const input = (
    <TextField
      dense
      mono
      value={text}
      onChange={onText}
      invalid={!!error}
      disabled={disabled}
      placeholder={placeholder}
      maxLength={field.array && field.ctype === 'char' && field.array_size ? field.array_size : undefined}
      trailing={field.units ? <span className="body-small muted">{field.units}</span> : undefined}
    />
  )

  if (scalar && enumDef && !field.bitmask) {
    const seen = new Set<number>()
    const options = enumDef.entries.filter((e) => !seen.has(e.value) && !!seen.add(e.value)).map((e) => ({ value: String(e.value), label: `${e.name} (${e.value})` }))
    const selected = value !== null && seen.has(Number(value)) ? String(value) : ''
    if (selected === '') options.unshift({ value: '', label: 'Custom value' })
    return (
      <div className="row">
        <SelectField dense className="grow" value={selected} onChange={(v) => v !== '' && onText(v)} options={options} disabled={disabled} />
        <div style={{ width: 84, flex: 'none' }}>{input}</div>
      </div>
    )
  }

  if (scalar && field.bitmask && info) {
    const flags = enumDef?.isFlags
      ? flagEntries(enumDef).map((e) => ({ bit: Math.log2(e.value), label: e.name }))
      : info.size <= 2
        ? Array.from({ length: info.size * 8 }, (_, bit) => ({ bit, label: String(bit) }))
        : []
    const bits = BigInt.asUintN(info.size * 8, value ?? 0n)
    const toggle = (bit: number): void => {
      const next = bits ^ (1n << BigInt(bit))
      onText('0x' + next.toString(16).toUpperCase().padStart(info.size * 2, '0'))
    }
    return (
      <>
        {input}
        {flags.length > 0 && (
          <div className="bits">
            {flags
              .filter((f) => f.bit < info.size * 8)
              .map((f) => (
                <FilterChip key={f.bit} dense label={f.label} title={`Bit ${f.bit}`} selected={(bits >> BigInt(f.bit)) % 2n === 1n} onClick={disabled ? undefined : () => toggle(f.bit)} />
              ))}
          </div>
        )}
      </>
    )
  }
  return input
}

interface FieldsEditorProps {
  fields: FieldDef[]
  values: FormValue[]
  onChange: (values: FormValue[]) => void
  path: string
  errors: Errors
  ctx: MspContext
}

function FieldsEditor({ fields, values, onChange, path, errors, ctx }: FieldsEditorProps): ReactNode {
  const setAt = (index: number, value: FormValue): void => onChange(values.map((v, i) => (i === index ? value : v)))
  // The payload ends at the first optional field that is switched off.
  const cut = fields.findIndex((f, i) => f.optional && values[i]?.t === 'v' && !(values[i] as { on: boolean }).on)

  const toggleOptional = (index: number, on: boolean): void =>
    onChange(
      values.map((v, i) => {
        if (v.t !== 'v' || !fields[i].optional) return v
        if (on && i <= index) return { ...v, on: true }
        if (!on && i >= index) return { ...v, on: false }
        return v
      })
    )

  return fields.map((field, i) => {
    const fv = values[i]
    const name = fieldLabel(field, i)
    const fieldPath = `${path}${i}`
    if (!fv) return null

    if (field.payload && fv.t === 'g') {
      const linked = countFieldIndex(fields, i) >= 0
      return (
        <RepeatEditor
          key={fieldPath}
          title={name}
          hint={typeof field.repeating === 'string' && !linked ? `repeats: ${field.repeating}` : undefined}
          fields={field.payload}
          items={fv.items}
          onChange={(items) => setAt(i, { t: 'g', items })}
          path={`${fieldPath}.`}
          errors={errors}
          ctx={ctx}
        />
      )
    }
    if (fv.t !== 'v') return null

    const error = errors.get(fieldPath)
    const off = cut >= 0 && i >= cut
    const groupIndex = fields.findIndex((g, gi) => gi > i && !!g.payload && countFieldIndex(fields, gi) === i)
    const group = groupIndex >= 0 ? values[groupIndex] : undefined
    const autoCount = group?.t === 'g' ? group.items.length : null

    return (
      <div className="prop" key={fieldPath}>
        <div className="plabel" title={field.desc}>
          {field.optional && (
            <input
              type="checkbox"
              checked={fv.on}
              onChange={(e) => toggleOptional(i, e.target.checked)}
              title="Optional trailing field: untick to end the payload before it"
              style={{ accentColor: 'var(--md-sys-color-primary)' }}
            />
          )}
          <div style={{ minWidth: 0 }}>
            <div className="pname">{name}</div>
            <div className="body-small muted">
              {typeLabel(field)}
              {field.optional ? ' · optional' : ''}
              {field.value !== undefined ? ` · always ${field.value}` : ''}
            </div>
          </div>
        </div>
        <div className="pcontrol">
          {autoCount !== null ? (
            <TextField dense mono value={String(autoCount)} onChange={() => undefined} disabled trailing={<span className="body-small">auto</span>} fieldTitle="Follows the number of rows in the group below" />
          ) : (
            <ValueControl field={field} text={fv.text} onText={(text) => setAt(i, { ...fv, text })} error={off ? undefined : error} disabled={off} ctx={ctx} />
          )}
          {error && !off && <div className="pmsg error-text">{error.replace(`${name}: `, '')}</div>}
        </div>
      </div>
    )
  })
}

interface RepeatEditorProps {
  title: string
  hint?: string
  fields: FieldDef[]
  items: FormValue[][]
  onChange: (items: FormValue[][]) => void
  path: string
  errors: Errors
  ctx: MspContext
}

/** Editor for a list of repeated records (repeating payload or nested group). */
function RepeatEditor({ title, hint, fields, items, onChange, path, errors, ctx }: RepeatEditorProps): ReactNode {
  return (
    <div style={{ margin: '8px 0' }}>
      <div className="group-head">
        <Icon name="repeat" className="sm" />
        <span className="label-large grow">
          {title} × {items.length}
        </span>
        {hint && <span className="body-small">{hint}</span>}
        <Button variant="text" dense icon="add" onClick={() => onChange([...items, structuredClone(items[items.length - 1] ?? defaultFields(fields, ctx.enums))])}>
          Add
        </Button>
      </div>
      {items.map((item, n) => (
        <div className="card group-box" key={n}>
          <div className="group-head">
            <span className="label-medium mono grow">[{n}]</span>
            <IconButton icon="delete" label="Remove this item" size="xs" onClick={() => onChange(items.filter((_, k) => k !== n))} />
          </div>
          <FieldsEditor fields={fields} values={item} onChange={(v) => onChange(items.map((it, k) => (k === n ? v : it)))} path={path === '' ? `${n}:` : `${path}${n}.`} errors={errors} ctx={ctx} />
        </div>
      ))}
    </div>
  )
}

// -------------------------------------------------------------------- panel

interface Preset {
  name: string
  state: BuilderState
}

interface Props {
  state: BuilderState
  onChange: (state: BuilderState) => void
  status: SessionStatus
  onNotify: (message: string) => void
}

export function BuilderPanel({ state, onChange, status, onNotify }: Props): ReactNode {
  const ctx = useMsp()
  const [presets, setPresets] = usePersistentState<Preset[]>('mspdebug.presets', [])
  const [presetMenu, setPresetMenu] = useState<{ x: number; y: number } | null>(null)
  const [presetName, setPresetName] = useState('')
  const [repeat, setRepeat] = useState(false)
  const [intervalMs, setIntervalMs] = usePersistentState('mspdebug.repeatMs', '500')

  const { msg, variant, part } = resolvePart(ctx, state)
  const built = useMemo(() => buildFrame(ctx, state), [ctx, state])
  const errors = useMemo<Errors>(() => new Map(built.errors.map((e) => [e.path, e.message])), [built])

  const targetReady = state.target === 'fc' ? status.fc === 'open' : status.net === 'connected'
  const canSend = !!built.frame && !built.fatal && status.running && targetReady
  const blocked = built.fatal ?? (!status.running ? 'Start the session first' : !targetReady ? (state.target === 'fc' ? 'Flight controller is not connected' : 'Configurator is not connected') : null)

  const send = async (): Promise<boolean> => {
    if (!built.frame || built.fatal) return false
    const res = await window.mspDebug.inject({
      target: state.target,
      bytes: built.frame,
      swallowReply: state.target === 'fc' && state.kind === 'request' && state.swallow
    })
    if (!res.ok) onNotify(res.error ?? 'Sending failed')
    return res.ok
  }
  const sendRef = useRef(send)
  sendRef.current = send

  useEffect(() => {
    if (!repeat) return
    if (!canSend) {
      setRepeat(false)
      return
    }
    const ms = Math.max(10, Number(intervalMs) || 500)
    const id = setInterval(() => {
      void sendRef.current().then((ok) => !ok && setRepeat(false))
    }, ms)
    return () => clearInterval(id)
  }, [repeat, canSend, intervalMs])

  const set = (patch: Partial<BuilderState>): void => onChange({ ...state, ...patch })
  const frame = built.frame
  const trailer = state.proto === 'v2overv1' ? 2 : 1
  const headLen = frame ? frame.length - built.payload.length - trailer : 0

  return (
    <>
      <div className="panel-scroll">
        <div className="section">
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <div className="grow">
              <MessagePicker ctx={ctx} code={state.code} onPick={(code) => onChange(selectMessage(ctx, state, code))} />
            </div>
            <IconButton
              icon="bookmarks"
              label="Saved messages"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                setPresetMenu({ x: r.right - 300, y: r.bottom + 4 })
              }}
            />
          </div>
          {msg?.description && <div className="body-small muted selectable" style={{ marginTop: 8 }}>{msg.description}</div>}
          {msg?.notImplemented && (
            <div className="notice warn body-small" style={{ marginTop: 8 }}>
              <Icon name="warning" className="sm" />
              The definitions mark this message as not implemented in the firmware.
            </div>
          )}
        </div>

        <div className="section">
          <div className="row wrap">
            <Segmented
              dense
              value={state.kind}
              onChange={(kind) => onChange(selectKind(ctx, state, kind))}
              options={[
                { value: 'request', label: 'Request <', title: 'Command or query, normally sent to the flight controller' },
                { value: 'reply', label: 'Response >', title: 'Reply, normally sent to the configurator' },
                { value: 'error', label: 'Error !', title: 'Error reply without payload' }
              ]}
            />
            <Segmented
              dense
              value={state.proto}
              onChange={(proto) => set({ proto })}
              options={[
                { value: 'v1', label: 'V1', disabled: (state.code ?? 0) > 254, title: 'MSPv1 ($M), codes 0-254' },
                { value: 'v2', label: 'V2', title: 'MSPv2 ($X)' },
                { value: 'v2overv1', label: 'V2 over V1', title: 'MSPv2 frame wrapped in an MSPv1 frame' }
              ]}
            />
            {state.proto !== 'v1' && <TextField dense mono label="Flags" value={state.flags} onChange={(flags) => set({ flags })} style={{ width: 72 }} />}
          </div>
          {msg && msg.variants.length > 0 && state.kind !== 'error' && (
            <SelectField
              label="Variant"
              style={{ width: '100%', marginTop: 14 }}
              value={variant?.key ?? ''}
              onChange={(variantKey) => onChange(withFreshForm(ctx, { ...state, variantKey }))}
              options={msg.variants.map((v) => ({ value: v.key, label: v.description && v.description !== v.key ? `${v.key} - ${v.description}` : v.key }))}
            />
          )}
        </div>

        {state.code !== null && state.kind !== 'error' && (
          <div className="section">
            <h3>
              <span className="grow">Payload · {built.payload.length} bytes</span>
              <Segmented
                dense
                value={state.mode}
                onChange={(mode) => set(mode === 'raw' ? { mode, rawHex: toHex(built.payload) } : { mode })}
                options={[
                  { value: 'form', label: 'Fields', disabled: !msg },
                  { value: 'raw', label: 'Hex' }
                ]}
              />
            </h3>
            {state.mode === 'raw' ? (
              <label className={cx('field area mono', built.fatal === 'Payload is not valid hex' && 'invalid')} style={{ width: '100%' }}>
                <textarea spellCheck={false} rows={4} placeholder="Payload bytes in hex, e.g. 01 00 FF" value={state.rawHex} onChange={(e) => set({ rawHex: e.target.value })} />
              </label>
            ) : !part || !state.form ? (
              <div className="notice body-medium">
                <Icon name="info" />
                {`This ${state.kind === 'request' ? 'request' : 'response'} has no payload according to the definitions. Switch to Hex to send bytes anyway.`}
              </div>
            ) : part.repeating !== undefined ? (
              <RepeatEditor title="Records" hint={`repeats: ${part.repeating}`} fields={part.payload} items={state.form.items} onChange={(items) => set({ form: { items } })} path="" errors={errors} ctx={ctx} />
            ) : (
              <FieldsEditor fields={part.payload} values={state.form.items[0] ?? []} onChange={(values) => set({ form: { items: [values] } })} path="0:" errors={errors} ctx={ctx} />
            )}
          </div>
        )}

        {state.code === null && (
          <div className="notice body-medium">
            <Icon name="build" />
            Pick a message to build a frame field by field, following the loaded definitions ({ctx.source.fileName}). Unknown codes can be sent with a hex payload.
          </div>
        )}
      </div>

      <div className="sendbar">
        <div className="card">
          <div className="frame-preview selectable">
            {frame ? (
              <>
                <span className="hdr">{toHex(frame.subarray(0, headLen))}</span>
                {built.payload.length > 0 && ' ' + toHex(built.payload)} <span className="crc">{toHex(frame.subarray(frame.length - trailer))}</span>
              </>
            ) : (
              <span className="muted">Frame preview</span>
            )}
          </div>
        </div>
        {blocked && state.code !== null && (
          <div className={cx('body-small', built.fatal ? 'error-text' : 'muted')}>{blocked}</div>
        )}
        <div className="row wrap">
          <span className="label-large muted">Send to</span>
          <Segmented
            dense
            value={state.target}
            onChange={(target) => set({ target })}
            options={[
              { value: 'fc', label: 'Flight controller', icon: 'memory' },
              { value: 'cfg', label: 'Configurator', icon: 'computer' }
            ]}
          />
          <span className="spacer" />
          <Button variant="filled" icon="send" disabled={!canSend} onClick={() => void send()}>
            Send
          </Button>
        </div>
        <div className="row wrap body-medium">
          <Checkbox
            checked={state.swallow}
            onChange={(swallow) => set({ swallow })}
            disabled={state.target !== 'fc' || state.kind !== 'request'}
            label="Hide reply from configurator"
            title="The reply to this injected request is shown in the log but not forwarded, so the configurator does not receive an answer it never asked for"
          />
          <span className="spacer" />
          <Switch checked={repeat} onChange={setRepeat} disabled={!canSend} label="Repeat" />
          <TextField dense mono value={intervalMs} onChange={setIntervalMs} style={{ width: 84 }} fieldTitle="Repeat interval" trailing={<span className="body-small muted">ms</span>} />
        </div>
      </div>

      {presetMenu && (
        <Menu
          x={presetMenu.x}
          y={presetMenu.y}
          onClose={() => setPresetMenu(null)}
          items={[
            { header: presets.length ? 'Saved messages' : 'No saved messages yet' },
            ...presets.map((p) => ({ label: p.name, icon: 'bookmark', onClick: () => onChange(p.state) })),
            ...(presets.length ? [{ label: 'Delete all saved messages', icon: 'delete', onClick: () => setPresets([]) }] : []),
            'divider' as const
          ]}
        >
          <div className="row" style={{ padding: '4px 12px 8px', width: 300 }}>
            <TextField dense className="grow" placeholder="Name for the current message" value={presetName} onChange={setPresetName} />
            <Button
              variant="tonal"
              dense
              disabled={state.code === null || !presetName.trim()}
              onClick={() => {
                const name = presetName.trim()
                setPresets([...presets.filter((p) => p.name !== name), { name, state }])
                setPresetName('')
                setPresetMenu(null)
                onNotify(`Saved "${name}"`)
              }}
            >
              Save
            </Button>
          </div>
        </Menu>
      )}
    </>
  )
}
