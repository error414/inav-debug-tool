import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BRIDGE_DEFAULT_BAUD, MAX_DELAY_US, MAX_FAULT_OF, MAX_SDA_DELAY_NS, MIN_HOLD_US, type BridgeHold, type I2cHoldLines, type I2cTiming } from '@shared/i2cBridge'
import {
  decodePcf8574,
  deviceFaults,
  deviceParamsAt,
  hasGenerators,
  deviceType,
  hexAddress,
  deviceTypesByGroup,
  idleI2cStatus,
  newI2cDevice,
  oledRamSize,
  PCF8574_INPUTS,
  validateDevices,
  validFaultRate,
  type I2cDeviceConfig,
  type I2cDeviceType,
  type I2cFaults,
  type I2cMemorySnapshot,
  type I2cSimSettings,
  type I2cSimStatus,
  type I2cTraceRecord
} from '@shared/i2cDevices'
import { pressureAltitudeM } from '@shared/bmp280'
import { airspeedMs } from '@shared/ms4525'
import { evoDistanceRaw, evoReadingText } from '@shared/terarangerEvo'
import { us42DistanceRaw } from '@shared/gyUs42'
import { decodeOledState } from '@shared/ssd1306'
import type { McpSettings, McpStatus, PortInfo } from '@shared/types'
import { LeaveDialog } from '../components/LeaveDialog'
import { McpDialog } from '../components/McpDialog'
import { Button, cx, FilterChip, Icon, IconButton, Menu, Segmented, SelectField, Snackbar, Switch, Tabs, TextField, type MenuProps } from '../components/ui'
import { usePersistentState } from '../store/hooks'
import { Pcf8574Port, Pcf8574StateList } from './Pcf8574View'
import { DeviceConditions, RegisterTable } from './RegmapView'
import { OneWireBus, OneWireStateList } from './OneWireView'
import { Ssd1306Display, Ssd1306StateList, type OledColour } from './Ssd1306View'

interface LinkSettings {
  kind: 'serial' | 'tcp'
  serialPath: string
  baudRate: string
  host: string
  port: string
  trace: boolean
  /** The bridge answers nothing and only watches the real devices on the bus. */
  listenOnly?: boolean
}

const defaultLink: LinkSettings = { kind: 'serial', serialPath: '', baudRate: String(BRIDGE_DEFAULT_BAUD), host: '127.0.0.1', port: '5770', trace: false, listenOnly: false }

const BAUD_RATES = ['115200', '230400', '460800', '921600', '1000000', '1500000', '2000000', '3000000']
// More is kept than shown, so that a quiet device still has lines left when the log is narrowed to it.
const TRACE_KEEP = 4000
const TRACE_SHOWN = 400
const TRACE_BYTES_SHOWN = 24
const validPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) > 0 && Number(text) < 65536
const cleanError = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function toSimSettings(s: LinkSettings): I2cSimSettings | string {
  if (s.kind === 'serial') {
    if (!s.serialPath) return 'Select the serial port of the ESP32 bridge'
    return { link: { kind: 'serial', path: s.serialPath, baudRate: Number(s.baudRate) || BRIDGE_DEFAULT_BAUD }, trace: s.trace, listenOnly: !!s.listenOnly }
  }
  if (!s.host.trim() || !validPort(s.port)) return 'Enter the host and port of the bridge simulator'
  return { link: { kind: 'tcp', host: s.host.trim(), port: Number(s.port) }, trace: s.trace, listenOnly: !!s.listenOnly }
}

interface TimingFieldDef {
  key: keyof I2cTiming
  label: string
  unit: string
  max: number
  title: string
}

const TIMING_FIELDS: TimingFieldDef[] = [
  { key: 'powerOnUs', label: 'Power-on delay', unit: 'µs', max: MAX_DELAY_US, title: 'After the device is switched on it does not acknowledge its address for this long.' },
  { key: 'busyAfterWriteUs', label: 'Busy after write', unit: 'µs', max: MAX_DELAY_US, title: 'After a write the device does not acknowledge its address for this long, like an EEPROM during its write cycle or a sensor during a conversion.' },
  { key: 'addrStretchUs', label: 'Stretch on address', unit: 'µs', max: MAX_DELAY_US, title: 'The device holds SCL low for this long before it acknowledges its address.' },
  { key: 'writeStretchUs', label: 'Stretch per written byte', unit: 'µs', max: MAX_DELAY_US, title: 'The device holds SCL low for this long before it acknowledges each byte written to it.' },
  { key: 'readStretchUs', label: 'Stretch per read byte', unit: 'µs', max: MAX_DELAY_US, title: 'The device holds SCL low for this long before each byte it sends.' },
  { key: 'sdaDelayNs', label: 'SDA output delay', unit: 'ns', max: MAX_SDA_DELAY_NS, title: 'Time from the falling edge of SCL to the change of SDA (tVD;DAT / tVD;ACK). The bridge adds its own reaction time on top.' }
]

function TimingEditor({ device, type, onChange }: { device: I2cDeviceConfig; type: I2cDeviceType; onChange: (timing: I2cTiming) => void }): ReactNode {
  // Text being typed; the device only gets values that are valid.
  const [draft, setDraft] = useState<Record<string, string>>({})
  const isDefault = JSON.stringify(device.timing) === JSON.stringify(type.timing)
  return (
    <>
      <div className="form-grid">
        {TIMING_FIELDS.map((f) => {
          const text = draft[f.key] ?? String(device.timing[f.key])
          const valid = /^\d+$/.test(text.trim()) && Number(text) <= f.max
          return (
            <TextField
              key={f.key}
              label={f.label}
              mono
              value={text}
              invalid={!valid}
              fieldTitle={f.title}
              trailing={<span className="body-small muted">{f.unit}</span>}
              onChange={(v) => {
                setDraft({ ...draft, [f.key]: v })
                if (/^\d+$/.test(v.trim()) && Number(v) <= f.max) onChange({ ...device.timing, [f.key]: Number(v) })
              }}
              onBlur={() => setDraft({})}
            />
          )
        })}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <span className="body-small muted grow">Changes apply immediately, between two bus transactions.</span>
        <Button
          variant="text"
          dense
          icon="restart_alt"
          disabled={isDefault}
          onClick={() => {
            setDraft({})
            onChange({ ...type.timing })
          }}
        >
          Datasheet values
        </Button>
      </div>
    </>
  )
}

/** Faults the device shows on purpose. Each has a rate: how many times out of how many, at random. */
function FaultEditor({ device, dropped, onChange }: { device: I2cDeviceConfig; dropped: number | undefined; onChange: (faults: I2cFaults) => void }): ReactNode {
  const faults = deviceFaults(device)
  const { count, of } = faults.noAnswer
  // Text being typed; the device only gets a pair of numbers that makes sense.
  const [draft, setDraft] = useState<{ count?: string; of?: string }>({})
  const text = { count: draft.count ?? String(count), of: draft.of ?? String(of) }
  const parse = (t: { count: string; of: string }): { count: number; of: number } | null => {
    if (!/^\d+$/.test(t.count.trim()) || !/^\d+$/.test(t.of.trim())) return null
    const rate = { count: Number(t.count), of: Number(t.of) }
    return validFaultRate(rate) ? rate : null
  }
  const valid = parse(text) !== null
  const edit = (next: { count?: string; of?: string }): void => {
    const merged = { ...draft, ...next }
    setDraft(merged)
    const rate = parse({ count: merged.count ?? String(count), of: merged.of ?? String(of) })
    if (rate) onChange({ ...faults, noAnswer: rate })
  }
  const percent = (count / of) * 100
  return (
    <>
      <div className="form-grid">
        <TextField
          label="No answer"
          mono
          value={text.count}
          invalid={!valid}
          fieldTitle="How many times the device does not acknowledge its address. 0 switches the fault off."
          trailing={<span className="body-small muted">times</span>}
          onChange={(v) => edit({ count: v })}
          onBlur={() => setDraft({})}
        />
        <TextField
          label="Out of"
          mono
          value={text.of}
          invalid={!valid}
          fieldTitle={`Out of how many times it is addressed, 1 to ${MAX_FAULT_OF}. Must not be less than the number on the left.`}
          trailing={<span className="body-small muted">addressings</span>}
          onChange={(v) => edit({ of: v })}
          onBlur={() => setDraft({})}
        />
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <span className="body-small muted grow">
          {count === 0
            ? 'The device always answers.'
            : count === of
              ? 'The device never answers.'
              : `At random the device stays silent when addressed, ${percent.toFixed(percent < 10 ? 1 : 0)} % of the time; the flight controller sees a missing device.`}
          {dropped !== undefined && dropped > 0 && ` Not answered so far: ${dropped}.`}
        </span>
        <Button variant="text" dense icon="restart_alt" disabled={count === 0} onClick={() => edit({ count: '0' })}>
          No faults
        </Button>
      </div>
    </>
  )
}

const HOLD_NAMES: Record<I2cHoldLines, string> = { sda: 'SDA', scl: 'SCL', both: 'SDA and SCL' }

/** What the hold is doing, and what the flight controller did about it. */
function holdText(hold: BridgeHold): string {
  const lines = hold.lines ? HOLD_NAMES[hold.lines] : 'A line'
  const seen = `${hold.sclPulses} SCL pulses, ${hold.sdaFalls} SDA falling edges by the master`
  if (hold.state === 'active') return `${lines} held low for ${(hold.durationUs / 1e6).toFixed(1)} s · ${seen}`
  if (hold.state === 'waitingForBus') return `Waiting for the end of the transaction in progress to pull ${lines} low`
  if (hold.state === 'waitingForDevice') return `Waiting for the next transaction of the device to pull ${lines} low`
  const levels = hold.sdaHigh === null ? '' : ` · now SDA ${hold.sdaHigh ? 'high' : 'low'}, SCL ${hold.sclHigh ? 'high' : 'low'}`
  return hold.count ? `Last hold: ${lines}, ${(hold.durationUs / 1000).toFixed(2)} ms · ${seen}${levels}` : `No line held yet${levels}`
}

/** `markForeign`: point out the lines another device answered, where the bridge answers for its own as well. */
function TraceLine({ record, first, markForeign }: { record: I2cTraceRecord; first: number; markForeign: boolean }): ReactNode {
  const shown = record.bytes.slice(0, TRACE_BYTES_SHOWN)
  const more = record.bytes.length - shown.length
  if (record.hold) {
    return (
      <div className="trace-line hold">
        <span className="muted">{((record.timeUs - first) / 1000).toFixed(3)}</span>
        <span className="trace-hold">
          {HOLD_NAMES[record.hold.lines]} {record.hold.begin ? 'held low by the bridge' : 'released'}
          {record.hold.durationUs !== undefined && <span className="muted"> after {(record.hold.durationUs / 1000).toFixed(3)} ms</span>}
        </span>
      </div>
    )
  }
  return (
    <div className={cx('trace-line', !record.acked && 'nack', record.end === 'timeout' && 'timeout')}>
      <span className="muted">{((record.timeUs - first) / 1000).toFixed(3)}</span>
      <span>{hexAddress(record.address)}</span>
      <span className={record.read ? 'trace-r' : 'trace-w'}>{record.read ? 'R' : 'W'}</span>
      <span className="trace-bytes">
        {!record.acked ? (
          <span className="muted">no answer</span>
        ) : (
          <>
            {shown.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}
            {more > 0 && <span className="muted"> … +{more}</span>}
            {record.acked && record.bytes.length === 0 && <span className="muted">no data</span>}
          </>
        )}
        {!record.read && record.acked && record.lastNacked && <span className="error-text"> · last byte refused</span>}
        {markForeign && record.foreign && <span className="muted"> · other device</span>}
        {record.end === 'restart' && <span className="muted"> · Sr</span>}
        {record.end === 'timeout' && <span className="error-text"> · bus stalled</span>}
      </span>
    </div>
  )
}

/** A quantity derived from the conditions of a sensor, shown under its inputs. */
function conditionsNote(device: I2cDeviceConfig, live: boolean): string | undefined {
  const type = deviceType(device.type)
  // Without the bridge the functions stand still: nothing to derive from a value nobody measures.
  if (type && !live && hasGenerators(type, device)) return undefined
  const p = type ? deviceParamsAt(type, device, Date.now()) : (device.params ?? {})
  if (device.type === 'bmp280' || device.type === 'bmp388' || device.type === 'bmp085' || device.type === 'bmp180') return `Standard atmosphere altitude at this pressure: ${pressureAltitudeM(p.pressureHpa ?? 1013.25).toFixed(0)} m`
  if (device.type === 'ist8310' || device.type === 'ist8308' || device.type === 'mag3110' || device.type === 'qmc5883l' || device.type === 'ak8963') {
    const [x, y, z] = [p.fieldX ?? 20, p.fieldY ?? 0, p.fieldZ ?? 43]
    return `Total field ${Math.hypot(x, y, z).toFixed(1)} µT (the Earth's field is 25-65 µT) · direction in the sensor's X-Y plane ${((Math.atan2(y, x) * 180) / Math.PI).toFixed(0)}°`
  }
  if (device.type === 'ms4525') {
    const speed = airspeedMs(p.pressurePa ?? 0)
    return `Indicated airspeed ${speed.toFixed(1)} m/s (${(speed * 3.6).toFixed(0)} km/h). Flight controllers take the pressure at start-up as zero, so start at 0 Pa and raise it afterwards.`
  }
  if (device.type === 'vl53l0x') {
    const cm = Math.floor(Math.round(p.distanceMm ?? 0) / 10)
    return `INAV works in whole centimetres and takes 250 cm and more as out of range: this distance is ${cm < 250 ? `${cm} cm` : 'out of range'} for it.`
  }
  if (device.type === 'vl53l1x') {
    const cm = Math.floor(Math.round(p.distanceMm ?? 0) / 10)
    return `INAV works in whole centimetres and takes 300 cm and more as out of range: this distance is ${cm < 300 ? `${cm} cm` : 'out of range'} for it.`
  }
  if (device.type === 'teraranger_evo') return `With these conditions the sensor reports: ${evoReadingText(evoDistanceRaw(p))}.`
  if (device.type === 'gy_us42') return `With these conditions the sensor reports: ${us42DistanceRaw(p)} cm.`
  return undefined
}

interface Props {
  themeButton: ReactNode
  onBack: () => void
}

type SideTab = 'device' | 'state' | 'bus'

/** Virtual I2C devices: an ESP32 on the flight controller's I2C bus answers as the devices configured here. */
export function I2cSimulator({ themeButton, onBack }: Props): ReactNode {
  const [link, setLink] = usePersistentState('i2c.link', defaultLink)
  const [devices, setDevices] = usePersistentState<I2cDeviceConfig[]>('i2c.devices', [])
  const [look, setLook] = usePersistentState<{ colour: OledColour; grid: boolean }>('i2c.look', { colour: 'white', grid: true })
  const [traceAll, setTraceAll] = usePersistentState('i2c.traceAll', false)
  const [holdForm, setHoldForm] = usePersistentState<{ lines: I2cHoldLines; ms: string }>('i2c.hold', { lines: 'sda', ms: '100' })
  // False until the device list of the main process has been looked at: see the effect that pushes the list.
  const [hydrated, setHydrated] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [status, setStatus] = useState<I2cSimStatus>(idleI2cStatus)
  const [memory, setMemory] = useState<Record<string, I2cMemorySnapshot>>({})
  const [trace, setTrace] = useState<I2cTraceRecord[]>([])
  const [ports, setPorts] = useState<PortInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [snack, setSnack] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuProps | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [tab, setTab] = useState<SideTab>('device')
  const lastError = useRef<string | null>(null)
  const traceEnd = useRef<HTMLDivElement>(null)
  const fromMain = useRef<string | null>(null)
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [mcpOpen, setMcpOpen] = useState(false)
  const applyMcp = useCallback(async (settings: McpSettings) => setMcp(await window.mspDebug.setMcp(settings)), [])
  useEffect(() => {
    void window.mspDebug.getMcp().then(setMcp)
  }, [])

  const notify = useCallback((message: string) => setSnack(message), [])
  const closeSnack = useCallback(() => setSnack(null), [])
  const running = status.running
  const setL = <K extends keyof LinkSettings>(key: K, value: LinkSettings[K]): void => setLink({ ...link, [key]: value })
  const selected = devices.find((d) => d.id === selectedId) ?? devices[0] ?? null
  const selectedType = selected ? deviceType(selected.type) : undefined
  const problem = useMemo(() => validateDevices(devices), [devices])

  const refreshPorts = useCallback(async () => {
    try {
      setPorts(await window.mspDebug.listPorts())
    } catch {
      setPorts([])
    }
  }, [])

  useEffect(() => {
    void refreshPorts()
    const offStatus = window.mspDebug.onI2cStatus(setStatus)
    const offMemory = window.mspDebug.onI2cMemory((snapshot) => setMemory((prev) => ({ ...prev, [snapshot.id]: snapshot })))
    const offTrace = window.mspDebug.onI2cTrace((records) => setTrace((prev) => [...prev, ...records].slice(-TRACE_KEEP)))
    void window.mspDebug.i2cStatus().then(setStatus)
    // The list of the main process wins where it has one: it may have been changed through the MCP server
    // while this screen was closed. Otherwise the list saved here is the one to simulate.
    const adopt = (list: I2cDeviceConfig[]): void => {
      fromMain.current = JSON.stringify(list)
      setDevices(list)
    }
    const offDevices = window.mspDebug.onI2cDevices(adopt)
    void window.mspDebug
      .i2cGetDevices()
      .then((list) => {
        if (list.length > 0) adopt(list)
      })
      .finally(() => setHydrated(true))
    // Coming back to a simulator that kept running: show what the devices hold right now.
    void window.mspDebug.i2cMemory().then((snapshots) => setMemory((prev) => ({ ...Object.fromEntries(snapshots.map((s) => [s.id, s])), ...prev })))
    return () => {
      offStatus()
      offMemory()
      offTrace()
      offDevices()
    }
  }, [refreshPorts, setDevices])

  useEffect(() => {
    if (!link.serialPath && ports.length > 0) setLink({ ...link, serialPath: ports[0].path })
  }, [ports, link, setLink])

  // The bridge always simulates the devices as currently edited.
  useEffect(() => {
    if (!hydrated) return
    // A list that just came from the main process is not sent back: it may have moved on there already.
    const echo = JSON.stringify(devices) === fromMain.current
    fromMain.current = null
    if (!echo) void window.mspDebug.i2cSetDevices(devices).then(setStatus)
  }, [devices, hydrated])

  useEffect(() => {
    if (status.error && status.error !== lastError.current && running) notify(status.error)
    lastError.current = status.error
  }, [status.error, running, notify])

  // A picture from the previous session says nothing about the bus now.
  useEffect(() => {
    if (!status.ready) setMemory({})
  }, [status.ready])

  useEffect(() => {
    if (tab === 'bus') traceEnd.current?.scrollIntoView({ block: 'end' })
  }, [trace, tab, traceAll, selectedId])

  const updateDevice = (next: I2cDeviceConfig): void => setDevices(devices.map((d) => (d.id === next.id ? next : d)))

  const addDevice = (type: I2cDeviceType): void => {
    const device = newI2cDevice(
      type,
      devices.map((d) => d.address)
    )
    setDevices([...devices, device])
    setSelectedId(device.id)
  }

  const start = async (): Promise<void> => {
    const settings = toSimSettings(link)
    if (typeof settings === 'string') return notify(settings)
    if (problem) return notify(problem)
    setBusy(true)
    setTrace([])
    try {
      setStatus(await window.mspDebug.i2cStart(settings, devices))
    } catch (e) {
      notify(`Could not start: ${cleanError(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await window.mspDebug.i2cStop())
    } finally {
      setBusy(false)
    }
  }

  const setTraceOn = (on: boolean): void => {
    setL('trace', on)
    void window.mspDebug.i2cSetTrace(on)
  }

  const setListenOnly = (on: boolean): void => {
    // Listening is for reading the log, so recording goes on with it.
    setLink({ ...link, listenOnly: on, trace: on || link.trace })
    if (on && !link.trace) void window.mspDebug.i2cSetTrace(true)
    void window.mspDebug.i2cSetListenOnly(on).then((s) => {
      setStatus(s)
      // A bridge that cannot do it keeps answering: do not show it as listening.
      if (on && s.ready && s.bus && !s.bus.listenOnly) setLink({ ...link, listenOnly: false, trace: true })
    })
  }

  const holdMs = Number(holdForm.ms)
  const holdMsValid = holdForm.ms.trim() === '' || (Number.isFinite(holdMs) && holdMs * 1000 >= MIN_HOLD_US && holdMs * 1000 <= MAX_DELAY_US)
  const holdLines = async (): Promise<void> => {
    const res = await window.mspDebug.i2cHoldLines(holdForm.lines, holdForm.ms.trim() === '' ? 0 : Math.round(holdMs * 1000))
    if (!res.ok) notify(res.error ?? 'Could not hold the line')
  }
  const releaseHold = async (): Promise<void> => {
    const res = await window.mspDebug.i2cReleaseHold()
    if (!res.ok) notify(res.error ?? 'Could not release the line')
  }

  const clearDisplayRam = async (id: string, size: number): Promise<void> => {
    const res = await window.mspDebug.i2cWriteMemory(id, 0, new Uint8Array(size))
    if (!res.ok) notify(`Could not write the display RAM: ${res.error ?? 'unknown error'}`)
  }

  const setPcfInputs = async (id: string, inputs: number): Promise<void> => {
    const res = await window.mspDebug.i2cWriteMemory(id, PCF8574_INPUTS, Uint8Array.of(inputs))
    if (!res.ok) notify(`Could not set the pins: ${res.error ?? 'unknown error'}`)
  }

  const portOptions = [
    ...(ports.length === 0 && !link.serialPath ? [{ value: '', label: 'No serial ports found' }] : []),
    ...(link.serialPath && !ports.some((p) => p.path === link.serialPath) ? [{ value: link.serialPath, label: `${link.serialPath} (not present)` }] : []),
    ...ports.map((p) => ({ value: p.path, label: p.label }))
  ]

  const bridge = status.bridge
  const linkDot = status.ready ? 'ok' : status.link === 'off' ? '' : 'warn'
  const listening = running ? (status.bus?.listenOnly ?? !!link.listenOnly) : !!link.listenOnly
  const linkText = status.ready ? (status.bus?.listenOnly ? 'listening only' : 'ready') : status.link === 'off' ? 'offline' : status.link === 'open' ? 'looking for the bridge' : status.link
  const holding = !!status.hold && status.hold.state !== 'idle'
  const selectedStatus = selected ? status.devices.find((d) => d.id === selected.id) : undefined
  const selectedMemory = selected ? (memory[selected.id]?.data ?? null) : null
  const oled = selectedType?.oled
  const ssdState = useMemo(() => (oled && selectedMemory ? decodeOledState(selectedMemory, oled) : null), [oled, selectedMemory])
  const pcfState = useMemo(() => (selected?.type === 'pcf8574' && selectedMemory ? decodePcf8574(selectedMemory) : null), [selected?.type, selectedMemory])
  // The log follows the selected device unless all of the bus is asked for.
  const traceAddress = traceAll || !selected ? null : selected.address
  const shownTrace = useMemo(() => (traceAddress === null ? trace : trace.filter((r) => r.hold || r.address === traceAddress)).slice(-TRACE_SHOWN), [trace, traceAddress])
  const traceStart = shownTrace[0]?.timeUs ?? 0

  return (
    <div className="app">
      <header className="topbar">
        <IconButton icon="arrow_back" label="Back to the simulators" onClick={() => (running ? setLeaving(true) : onBack())} />
        <div className="brand">
          <Icon name="lan" />
          <span className="title-large">I2C device simulator</span>
        </div>
        <span className="chip static" title={status.error ?? 'Link to the ESP32 that plays the I2C devices'}>
          <span className={cx('dot', linkDot)} />
          <Icon name="developer_board" className="sm" />
          Bridge · {linkText}
        </span>
        {bridge && (
          <span className="chip static mono" title="What the bridge reported about itself">
            {bridge.chip === 1 ? `ESP32 ${bridge.cpuMhz} MHz · SDA ${bridge.sdaPin} · SCL ${bridge.sclPin}` : 'PC simulator'} · fw {bridge.firmware}
          </span>
        )}
        {status.bus && (
          <span className="chip static mono" title="START conditions seen on the bus · addresses nobody answered, neither the bridge nor another device · transactions abandoned because the bus stalled">
            {status.bus.starts} starts · {status.bus.addrNacks} unanswered{status.bus.timeouts > 0 ? ` · ${status.bus.timeouts} stalled` : ''}
          </span>
        )}
        <span className="spacer" />
        <Button variant="text" icon="smart_toy" onClick={() => setMcpOpen(true)} title={mcp?.running ? `MCP server is running at ${mcp.url}: an AI agent can drive this simulator with the i2c_* tools` : 'MCP server for AI agents (off)'}>
          MCP
          <span className={cx('dot', mcp?.error ? 'err' : mcp?.running ? 'ok' : '')} />
        </Button>
        {themeButton}
      </header>

      <div className="connbar">
        <div className="connbar-fields">
          <div className="group">
            <span className="group-title label-large">
              <Icon name="developer_board" />
              Bridge
            </span>
            <Segmented
              dense
              disabled={running}
              value={link.kind}
              onChange={(v) => setL('kind', v)}
              options={[
                { value: 'serial', label: 'Serial', title: 'ESP32 flashed with the firmware from the firmware folder, connected over USB' },
                { value: 'tcp', label: 'TCP', title: 'The PC build of the bridge firmware (firmware/host/tcp-bridge.mjs), for trying things without hardware' }
              ]}
            />
            {link.kind === 'serial' ? (
              <>
                <SelectField label="Port" value={link.serialPath} onChange={(v) => setL('serialPath', v)} options={portOptions} disabled={running} style={{ width: 220 }} />
                <IconButton icon="refresh" label="Rescan serial ports" size="sm" onClick={() => void refreshPorts()} disabled={running} />
                <SelectField
                  label="Baud rate"
                  value={link.baudRate}
                  onChange={(v) => setL('baudRate', v)}
                  options={BAUD_RATES.map((b) => ({ value: b, label: b }))}
                  disabled={running}
                  style={{ width: 116 }}
                  title="Must match BRIDGE_BAUD in firmware/platformio.ini (921600 unless changed)"
                />
              </>
            ) : (
              <>
                <TextField label="Host" value={link.host} onChange={(v) => setL('host', v)} disabled={running} style={{ width: 150 }} />
                <TextField label="Port" value={link.port} onChange={(v) => setL('port', v)} disabled={running} invalid={!validPort(link.port)} style={{ width: 80 }} />
              </>
            )}
          </div>
          <div className="group">
            <Switch
              checked={!!link.listenOnly}
              onChange={setListenOnly}
              label="Listen only"
              title="The ESP32 answers for none of the devices and never touches the bus. Wire it in parallel to the real devices (SDA, SCL, GND) and the bus log shows what they and the flight controller say to each other. Needs bridge firmware 0.10. Before switching it off, unplug the real devices that share an address with a simulated one."
            />
          </div>
          <div className="group body-small muted" style={{ maxWidth: 420 }}>
            {listening
              ? 'Flight controller ↔ real devices, with the ESP32 listening on the same wires. It answers nothing; what it hears is in the bus log.'
              : 'App → USB → ESP32 → I2C → flight controller. The ESP32 answers on the bus by itself; the app describes the devices and mirrors their memory.'}
          </div>
        </div>
        {running ? (
          <Button variant="danger" icon="stop" onClick={() => void stop()} disabled={busy}>
            Stop
          </Button>
        ) : (
          <Button variant="success" icon="play_arrow" onClick={() => void start()} disabled={busy}>
            Start
          </Button>
        )}
      </div>

      <main className="i2c-main">
        <section className="pane">
          <div className="pane-head">
            <span className="title-medium grow">Devices · {devices.length}</span>
            <Button
              variant="tonal"
              dense
              icon="add"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                setMenu({
                  x: r.left,
                  y: r.bottom + 4,
                  onClose: () => setMenu(null),
                  items: deviceTypesByGroup().map((g) => ({ label: g.label, icon: g.types[0].icon, submenu: g.types.map((t) => ({ label: t.name, icon: t.icon, onClick: () => addDevice(t) })) }))
                })
              }}
            >
              Add
            </Button>
          </div>
          <div className="ac-list">
            {devices.map((d) => {
              const type = deviceType(d.type)
              const live = status.devices.find((s) => s.id === d.id)
              return (
                <div key={d.id} role="button" tabIndex={0} className={cx('ac-item state', d.id === selected?.id && 'selected', !d.online && 'off')} onClick={() => setSelectedId(d.id)} onKeyDown={(e) => e.key === 'Enter' && setSelectedId(d.id)}>
                  <Icon name={type?.icon ?? 'memory'} />
                  <div className="ac-text">
                    <div className="label-large">{type?.name ?? d.type}</div>
                    <div className="body-small muted mono">address {hexAddress(d.address)}</div>
                    <div className="body-small muted">{live ? `${live.transactions} transactions${live.busyNacks ? ` · ${live.busyNacks} refused while busy` : ''}${live.faultNacks ? ` · ${live.faultNacks} not answered (fault)` : ''}${live.measureOverlaps ? ` · ${live.measureOverlaps} measurement triggers while measuring` : ''}` : running ? 'not on the bus yet' : 'simulator stopped'}</div>
                  </div>
                  <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    <Switch checked={d.online} onChange={(online) => updateDevice({ ...d, online })} title={d.online ? 'Answers on the bus' : 'Unplugged: the address is not acknowledged'} />
                    <IconButton icon="delete" label="Remove this device" size="sm" tone="error" onClick={() => setDevices(devices.filter((x) => x.id !== d.id))} />
                  </span>
                </div>
              )
            })}
            {devices.length === 0 && (
              <div className="body-medium muted" style={{ padding: '24px 12px', textAlign: 'center' }}>
                No devices yet. Press <b>Add</b> and pick what the ESP32 should pretend to be.
              </div>
            )}
          </div>
          {problem && (
            <div className="notice error body-small" style={{ margin: '0 12px 12px' }}>
              <Icon name="error" className="sm" />
              {problem}
            </div>
          )}
        </section>

        <section className="pane" style={{ position: 'relative' }}>
          {selected && selectedType ? (
            <>
              <div className="pane-head">
                <Icon name={selectedType.icon} />
                <span className="title-medium grow">
                  {selectedType.name} <span className="muted mono">@ {hexAddress(selected.address)}</span>
                </span>
                {oled && (
                  <>
                    <Segmented
                      dense
                      value={look.colour}
                      onChange={(colour) => setLook({ ...look, colour })}
                      options={[
                        { value: 'white', label: 'White' },
                        { value: 'blue', label: 'Blue' },
                        { value: 'yellowBlue', label: 'Yellow / blue', title: 'Two-colour module: the top 16 rows are yellow' }
                      ]}
                    />
                    <FilterChip dense icon="grid_on" label="Pixel grid" selected={look.grid} onClick={() => setLook({ ...look, grid: !look.grid })} />
                    <IconButton icon="ink_eraser" label="Clear the display RAM from the app (the flight controller does not notice)" size="sm" tone="warning" disabled={!selectedStatus} onClick={() => void clearDisplayRam(selected.id, oledRamSize(oled))} />
                  </>
                )}
              </div>
              {oled && <Ssd1306Display memory={selectedMemory} geometry={oled} colour={look.colour} grid={look.grid} />}
              {selectedType.params && (
                <DeviceConditions
                  key={selected.id}
                  device={selected}
                  type={selectedType}
                  memory={selectedMemory}
                  onParams={(params) => updateDevice({ ...selected, params })}
                  onGenerators={(generators) => updateDevice({ ...selected, generators })}
                  live={status.ready}
                  note={conditionsNote(selected, status.ready)}
                />
              )}
              {selectedType.oneWire && <OneWireBus key={selected.id} device={selected} type={selectedType} memory={selectedMemory} onChange={updateDevice} onMenu={(m) => setMenu({ ...m, onClose: () => setMenu(null) })} live={status.ready} />}
              {selected.type === 'pcf8574' && <Pcf8574Port memory={selectedMemory} onInputs={(inputs) => void setPcfInputs(selected.id, inputs)} />}
              <div className="statusline body-small mono">
                {selectedStatus ? (
                  <>
                    <span>{selectedStatus.online ? 'on the bus' : 'unplugged'}</span>
                    <span>{selectedStatus.transactions} transactions</span>
                    <span>{selectedStatus.bytesWritten} bytes written</span>
                    <span>{selectedStatus.bytesRead} bytes read</span>
                    {selectedType.measure && bridge && bridge.firmwareMinor >= 19 && (
                      <>
                        <span title="A measurement the flight controller started is running right now">{selectedStatus.measuring ? 'measuring' : 'not measuring'}</span>
                        <span
                          className={selectedStatus.measureOverlaps ? 'error-text' : undefined}
                          title="Writes that asked for a measurement while a single measurement was still running. A driver that waits for its results keeps this at 0."
                        >
                          {selectedStatus.measureOverlaps} triggers while measuring
                        </span>
                      </>
                    )}
                    <span className="grow" />
                    <span title="Generation of the device memory: changes with every transaction that writes it">memory #{selectedStatus.seq >>> 1}</span>
                  </>
                ) : (
                  <span>{running ? 'Waiting for the bridge…' : 'Press Start to put the device on the bus.'}</span>
                )}
              </div>
            </>
          ) : (
            <div className="empty">
              <Icon name="lan" />
              <span className="title-medium">No device on the simulated bus</span>
              <span className="body-medium">Add a device, connect the ESP32 bridge to the I2C pads of the flight controller and press Start.</span>
            </div>
          )}
        </section>

        <section className="pane">
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { value: 'device', label: 'Device', icon: 'tune' },
              { value: 'state', label: 'State', icon: 'data_object' },
              { value: 'bus', label: 'Bus log', icon: 'receipt_long' }
            ]}
          />
          {tab === 'device' && (
            <div className="panel-scroll">
              {selected && selectedType ? (
                <>
                  <div className="section">
                    <h3>Device</h3>
                    <p className="body-medium muted" style={{ margin: '0 0 12px' }}>
                      {selectedType.description}
                    </p>
                    <SelectField
                      label="I2C address"
                      value={String(selected.address)}
                      onChange={(v) => updateDevice({ ...selected, address: Number(v) })}
                      options={selectedType.addresses.map((a) => ({ value: String(a), label: `${hexAddress(a)} (7-bit) · ${hexAddress(a << 1)} / ${hexAddress((a << 1) | 1)} on the wire` }))}
                      style={{ width: '100%' }}
                    />
                  </div>
                  <div className="section">
                    <h3>Timing</h3>
                    <TimingEditor key={selected.id} device={selected} type={selectedType} onChange={(timing) => updateDevice({ ...selected, timing })} />
                  </div>
                  <div className="section">
                    <h3>Faults</h3>
                    <FaultEditor key={selected.id} device={selected} dropped={selectedStatus?.faultNacks} onChange={(faults) => updateDevice({ ...selected, faults })} />
                    <div className="body-small muted hold-title">Whole bus: hold a line low between two transactions</div>
                    <div className="hold-bar">
                      <SelectField
                        dense
                        label="Hold low"
                        value={holdForm.lines}
                        onChange={(v) => setHoldForm({ ...holdForm, lines: v as I2cHoldLines })}
                        options={[
                          { value: 'sda', label: 'SDA' },
                          { value: 'scl', label: 'SCL' },
                          { value: 'both', label: 'SDA + SCL' }
                        ]}
                        disabled={holding}
                        style={{ flex: 1 }}
                        title="Bus fault: the bridge pulls the line low while no transaction is running, like a device that hangs, and keeps it low whatever the flight controller does. Needs bridge firmware 0.14."
                      />
                      <TextField
                        dense
                        label="For (ms)"
                        value={holdForm.ms}
                        onChange={(v) => setHoldForm({ ...holdForm, ms: v })}
                        invalid={!holdMsValid}
                        disabled={holding}
                        placeholder="until released"
                        style={{ flex: 1 }}
                        fieldTitle="1 to 10000 ms. Empty: until Release."
                      />
                      {holding ? (
                        <Button variant="danger" dense icon="link_off" onClick={() => void releaseHold()}>
                          Release
                        </Button>
                      ) : (
                        <Button variant="tonal" dense icon="vertical_align_bottom" onClick={() => void holdLines()} disabled={!status.ready || !holdMsValid || listening}>
                          Hold
                        </Button>
                      )}
                      <span className={cx('body-small hold-state', status.hold?.state === 'active' ? 'error-text' : 'muted')}>
                        {status.hold ? holdText(status.hold) : status.ready && bridge && bridge.firmwareMinor < 14 ? 'Holding a line needs bridge firmware 0.14.' : 'Pulls a bus line low between two transactions.'}
                      </span>
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty">
                  <Icon name="tune" />
                  <span className="body-medium">Select a device to set its address and timing.</span>
                </div>
              )}
            </div>
          )}
          {tab === 'state' && (
            <div className="panel-scroll">
              {ssdState && oled ? (
                <div className="section">
                  <h3>Controller state</h3>
                  <Ssd1306StateList state={ssdState} geometry={oled} />
                </div>
              ) : pcfState ? (
                <div className="section">
                  <h3>Port</h3>
                  <Pcf8574StateList state={pcfState} />
                </div>
              ) : selected && selectedType?.oneWire && selectedMemory ? (
                <div className="section">
                  <h3>1-Wire devices</h3>
                  <OneWireStateList memory={selectedMemory} device={selected} />
                </div>
              ) : selectedType && selectedMemory && selectedType.registers.length > 0 ? (
                <div className="section">
                  <h3>Registers</h3>
                  <RegisterTable type={selectedType} memory={selectedMemory} />
                </div>
              ) : selectedType && selectedMemory ? (
                <div className="section">
                  <h3>Memory in the bridge</h3>
                  <div className="mono body-small selectable">
                    {Array.from(selectedMemory, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}
                  </div>
                </div>
              ) : (
                <div className="empty">
                  <Icon name="data_object" />
                  <span className="body-medium">{running ? 'Nothing received from the bridge yet.' : 'The state of the device appears here while the simulator runs.'}</span>
                </div>
              )}
            </div>
          )}
          {tab === 'bus' && (
            <>
              <div className="pane-head" style={{ paddingTop: 8 }}>
                <Switch checked={link.trace} onChange={setTraceOn} label="Record transactions" title="The bridge reports every START, byte and STOP it sees, also for addresses it does not simulate. It never slows the bus down; when the UART cannot keep up, records are dropped." />
                <span className="grow" />
                {selected && (
                  <FilterChip
                    dense
                    icon="filter_alt_off"
                    label="Show all"
                    selected={traceAll}
                    onClick={() => setTraceAll(!traceAll)}
                    title={traceAll ? `Showing every address on the bus. Switch off to see only ${hexAddress(selected.address)}.` : `Showing only the selected device, ${hexAddress(selected.address)}. Switch on to see every address on the bus.`}
                  />
                )}
                {status.bus && status.bus.traceDropped > 0 && <span className="body-small error-text">{status.bus.traceDropped} entries dropped</span>}
                <IconButton icon="delete_sweep" label="Clear the log" size="sm" disabled={trace.length === 0} onClick={() => setTrace([])} />
              </div>
              <div className="trace mono selectable">
                {shownTrace.map((r) => (
                  <TraceLine key={r.id} record={r} first={traceStart} markForeign={!listening} />
                ))}
                {trace.length === 0 && <div className="body-medium muted trace-empty">{link.trace ? (running ? 'No transactions on the bus.' : 'Start the simulator to see the bus.') : 'Recording is off.'}</div>}
                {trace.length > 0 && shownTrace.length === 0 && traceAddress !== null && <div className="body-medium muted trace-empty">No transactions for {hexAddress(traceAddress)}. Show all to see the rest of the bus.</div>}
                <div ref={traceEnd} />
              </div>
            </>
          )}
        </section>
      </main>

      {menu && <Menu {...menu} />}
      {mcpOpen && mcp && <McpDialog status={mcp} onApply={applyMcp} onClose={() => setMcpOpen(false)} onNotify={notify} />}
      {leaving && <LeaveDialog what="The I2C bridge" onCancel={() => setLeaving(false)} onKeep={onBack} onDisconnect={() => void window.mspDebug.i2cStop().then(onBack)} />}
      {snack && <Snackbar message={snack} onClose={closeSnack} />}
    </div>
  )
}
