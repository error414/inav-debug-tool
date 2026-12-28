import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes
} from 'react'

export const cx = (...parts: (string | false | null | undefined)[]): string => parts.filter(Boolean).join(' ')

export function Icon({ name, className }: { name: string; className?: string }): ReactNode {
  return (
    <span className={cx('icon', className)} aria-hidden="true">
      {name}
    </span>
  )
}

/** Colour of a raised control; see the .tone-* classes. */
export type Tone = 'primary' | 'secondary' | 'tertiary' | 'error' | 'success' | 'warning'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'filled' | 'tonal' | 'outlined' | 'text' | 'danger' | 'success'
  tone?: Tone
  icon?: string
  dense?: boolean
}

export function Button({ variant = 'text', icon, dense, tone, className, children, ...rest }: ButtonProps): ReactNode {
  return (
    <button type="button" className={cx('btn state', `btn-${variant}`, icon && 'with-icon', dense && 'dense', tone && `tone-${tone}`, className)} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  )
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string
  label: string
  size?: 'md' | 'sm' | 'xs'
  selected?: boolean
  tone?: Tone
}

export function IconButton({ icon, label, size = 'md', selected, tone, className, ...rest }: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={cx('icon-btn state', size !== 'md' && size, selected && 'selected', tone && `tone-${tone}`, className)}
      title={label}
      aria-label={label}
      aria-pressed={selected}
      {...rest}
    >
      <Icon name={icon} className={size === 'xs' ? 'sm' : undefined} />
    </button>
  )
}

interface FieldShellProps {
  label?: string
  dense?: boolean
  mono?: boolean
  invalid?: boolean
  disabled?: boolean
  leadingIcon?: string
  className?: string
  style?: React.CSSProperties
  title?: string
  children: ReactNode
}

function FieldShell({ label, dense, mono, invalid, disabled, leadingIcon, className, style, title, children }: FieldShellProps): ReactNode {
  return (
    <label className={cx('field', dense && 'dense', mono && 'mono', invalid && 'invalid', disabled && 'disabled', className)} style={style} title={title}>
      {label && <span className="field-label">{label}</span>}
      {leadingIcon && <Icon name={leadingIcon} />}
      {children}
    </label>
  )
}

interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'style' | 'className'> {
  label?: string
  value: string
  onChange: (value: string) => void
  dense?: boolean
  mono?: boolean
  invalid?: boolean
  leadingIcon?: string
  trailing?: ReactNode
  className?: string
  style?: React.CSSProperties
  fieldTitle?: string
}

export function TextField({ label, value, onChange, dense, mono, invalid, leadingIcon, trailing, className, style, fieldTitle, ...rest }: TextFieldProps): ReactNode {
  return (
    <FieldShell label={label} dense={dense} mono={mono} invalid={invalid} disabled={rest.disabled} leadingIcon={leadingIcon} className={className} style={style} title={fieldTitle}>
      <input spellCheck={false} autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} {...rest} />
      {trailing}
    </FieldShell>
  )
}

interface SelectFieldProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'style' | 'className'> {
  label?: string
  value: string
  onChange: (value: string) => void
  options: { value: string; label: string }[]
  dense?: boolean
  className?: string
  style?: React.CSSProperties
}

export function SelectField({ label, value, onChange, options, dense, className, style, ...rest }: SelectFieldProps): ReactNode {
  return (
    <FieldShell label={label} dense={dense} disabled={rest.disabled} className={className} style={style}>
      <select value={value} onChange={(e) => onChange(e.target.value)} {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldShell>
  )
}

interface ChipProps {
  label: ReactNode
  selected?: boolean
  onClick?: () => void
  icon?: string
  dense?: boolean
  title?: string
  tone?: Tone
}

/** M3 filter chip: shows a check mark while selected. */
export function FilterChip({ label, selected, onClick, icon, dense, title, tone }: ChipProps): ReactNode {
  return (
    <button type="button" className={cx('chip state', dense && 'dense', selected && 'selected with-check', tone && `tone-${tone}`)} aria-pressed={selected} onClick={onClick} title={title}>
      {selected ? <Icon name="check" className="sm" /> : icon ? <Icon name={icon} className="sm" /> : null}
      {label}
    </button>
  )
}

interface SegmentedProps<T extends string> {
  value: T
  onChange: (value: T) => void
  options: { value: T; label: string; icon?: string; disabled?: boolean; title?: string }[]
  dense?: boolean
  disabled?: boolean
}

export function Segmented<T extends string>({ value, onChange, options, dense, disabled }: SegmentedProps<T>): ReactNode {
  return (
    <div className={cx('segmented', dense && 'dense', disabled && 'disabled')} role="group">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={cx('state', value === o.value && 'selected')}
          aria-pressed={value === o.value}
          disabled={disabled || o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.icon && <Icon name={o.icon} className="sm" />}
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; icon: string }[] }): ReactNode {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.value} type="button" role="tab" aria-selected={value === t.value} className={cx('tab state', value === t.value && 'selected')} onClick={() => onChange(t.value)}>
          <Icon name={t.icon} />
          {t.label}
        </button>
      ))}
    </div>
  )
}

export function Switch({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; title?: string }): ReactNode {
  return (
    <label className="switch" title={title}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="track" />
      {label && <span>{label}</span>}
    </label>
  )
}

export function Checkbox({ checked, onChange, label, disabled, title }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean; title?: string }): ReactNode {
  return (
    <label className="check" title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label && <span>{label}</span>}
    </label>
  )
}

export interface MenuEntry {
  label: string
  icon?: string
  disabled?: boolean
  onClick: () => void
}

/** An entry that opens a second menu to its right, on hover, click or the right arrow key. */
export interface MenuSubmenu {
  label: string
  icon?: string
  submenu: MenuEntry[]
}

export interface MenuProps {
  x: number
  y: number
  items: (MenuEntry | MenuSubmenu | 'divider' | { header: string })[]
  onClose: () => void
  children?: ReactNode
}

/** Popup menu anchored at a screen position; closes on outside click, Escape or selection. */
export function Menu({ x, y, items, onClose, children }: MenuProps): ReactNode {
  // The two menus are siblings: the first one scrolls, and would cut off a submenu inside it.
  const wrap = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })
  // The open submenu: index of its entry, the rectangle of that entry, and where the submenu ended up.
  const [sub, setSub] = useState<{ index: number; anchor: DOMRect; x: number; y: number; placed: boolean } | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({ x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) })
  }, [x, y])

  // To the right of its entry, first item level with it; to the left when there is no room on the right.
  useLayoutEffect(() => {
    const el = subRef.current
    if (!el || !sub || sub.placed) return
    const r = el.getBoundingClientRect()
    const right = sub.anchor.right + r.width + 8 <= window.innerWidth
    setSub({ ...sub, placed: true, x: Math.max(8, right ? sub.anchor.right : sub.anchor.left - r.width), y: Math.max(8, Math.min(sub.anchor.top - 8, window.innerHeight - r.height - 8)) })
  }, [sub])

  const openSub = (index: number, el: HTMLElement, focus = false): void => {
    const anchor = el.getBoundingClientRect()
    setSub((s) => (s?.index === index ? s : { index, anchor, x: anchor.right, y: anchor.top - 8, placed: false }))
    if (focus) requestAnimationFrame(() => subRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus())
  }
  const subItems = sub && typeof items[sub.index] === 'object' && 'submenu' in (items[sub.index] as object) ? (items[sub.index] as MenuSubmenu).submenu : null

  useEffect(() => {
    const down = (e: MouseEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
      // Back from a submenu to the entry that opened it.
      if (e.key === 'ArrowLeft' && subRef.current?.contains(document.activeElement)) {
        ref.current?.querySelector<HTMLButtonElement>('.menu-item.active')?.focus()
        setSub(null)
      }
    }
    window.addEventListener('mousedown', down, true)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  const entry = (item: MenuEntry, i: number, onEnter?: () => void): ReactNode => (
    <button
      key={i}
      type="button"
      role="menuitem"
      className="menu-item state"
      disabled={item.disabled}
      onMouseEnter={onEnter}
      onClick={() => {
        onClose()
        item.onClick()
      }}
    >
      {item.icon && <Icon name={item.icon} />}
      {item.label}
    </button>
  )

  return (
    <div ref={wrap}>
      <div ref={ref} className="menu" role="menu" style={{ left: pos.x, top: pos.y }} onScroll={() => setSub(null)}>
        {items.map((item, i) =>
          item === 'divider' ? (
            <div key={i} className="menu-divider" />
          ) : 'header' in item ? (
            <div key={i} className="menu-label label-medium">
              {item.header}
            </div>
          ) : 'submenu' in item ? (
            <button
              key={i}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={sub?.index === i}
              className={`menu-item state${sub?.index === i ? ' active' : ''}`}
              onMouseEnter={(e) => openSub(i, e.currentTarget)}
              onClick={(e) => openSub(i, e.currentTarget, e.detail === 0)}
              onKeyDown={(e) => e.key === 'ArrowRight' && openSub(i, e.currentTarget, true)}
            >
              {item.icon && <Icon name={item.icon} />}
              <span className="grow">{item.label}</span>
              <Icon name="chevron_right" />
            </button>
          ) : (
            entry(item, i, () => setSub(null))
          )
        )}
        {children}
      </div>
      {sub && subItems && (
        <div ref={subRef} className="menu" role="menu" style={{ left: sub.x, top: sub.y, visibility: sub.placed ? 'visible' : 'hidden' }}>
          {subItems.map((item, i) => entry(item, i))}
        </div>
      )}
    </div>
  )
}

export function Dialog({ title, onClose, actions, children }: { title: string; onClose: () => void; actions: ReactNode; children: ReactNode }): ReactNode {
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <div className="dialog-body body-medium">{children}</div>
        <div className="dialog-actions">{actions}</div>
      </div>
    </div>
  )
}

export function Snackbar({ message, onClose }: { message: string; onClose: () => void }): ReactNode {
  useEffect(() => {
    const t = setTimeout(onClose, 6000)
    return () => clearTimeout(t)
  }, [message, onClose])
  return (
    <div className="snackbar body-medium selectable" role="status">
      <span>{message}</span>
      <IconButton icon="close" label="Dismiss" size="sm" onClick={onClose} />
    </div>
  )
}
