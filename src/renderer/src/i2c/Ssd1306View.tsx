import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { OledGeometry } from '@shared/i2cDevices'
import { ADDRESSING_MODES, decodeOledState, renderOled, type Ssd1306State } from '@shared/ssd1306'
import { Button, Icon } from '../components/ui'

export type OledColour = 'white' | 'blue' | 'yellowBlue'

/** Canvas pixels per display pixel; the tall panels get fewer so that they still fit. */
const scaleOf = (g: OledGeometry): number => (g.height > 64 ? 4 : 6)
const GLASS = '#04060a'
const COLOURS: Record<OledColour, (row: number) => string> = {
  white: () => '#eaf3ff',
  blue: () => '#4fc3ff',
  // Two-colour modules: the top quarter of the glass is yellow, the rest blue.
  yellowBlue: (row) => (row < 16 ? '#ffd640' : '#4fc3ff')
}

interface Props {
  /** Display RAM followed by the controller state, as kept by the bridge. Null before the first copy arrives. */
  memory: Uint8Array | null
  geometry: OledGeometry
  colour: OledColour
  grid: boolean
}

/** The picture a real display module would show. */
export function Ssd1306Display({ memory, geometry, colour, grid }: Props): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null)
  const state = useMemo(() => (memory ? decodeOledState(memory, geometry) : null), [memory, geometry])
  const { width, height } = geometry
  const SCALE = scaleOf(geometry)

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    ctx.globalAlpha = 1
    ctx.fillStyle = GLASS
    ctx.fillRect(0, 0, width * SCALE, height * SCALE)
    if (!memory || !state) return
    const pixels = renderOled(memory, geometry, state)
    // Contrast sets the segment current; even the lowest setting is clearly visible on a real panel.
    ctx.globalAlpha = 0.45 + (0.55 * state.contrast) / 255
    const size = grid ? SCALE - 1 : SCALE
    for (let y = 0; y < height; y++) {
      ctx.fillStyle = COLOURS[colour](y)
      for (let x = 0; x < width; x++) {
        if (pixels[y * width + x]) ctx.fillRect(x * SCALE, y * SCALE, size, size)
      }
    }
  }, [memory, state, geometry, width, height, SCALE, colour, grid])

  return (
    <div className="oled-stage">
      <div className="oled-module" style={height > 64 ? { width: 'min(100%, 460px)' } : undefined}>
        <canvas ref={canvas} className="oled" style={{ aspectRatio: `${width} / ${height}` }} width={width * SCALE} height={height * SCALE} />
        {state && !state.displayOn && (
          <div className="oled-note body-small">
            <Icon name="bedtime" className="sm" />
            Display off (sleep mode){state.dataCount > 0 ? ' · the display RAM is kept' : ''}
          </div>
        )}
        {!memory && (
          <div className="oled-note body-small">
            <Icon name="hourglass_empty" className="sm" />
            Waiting for the bridge
          </div>
        )}
      </div>
    </div>
  )
}

const hex = (value: number): string => `0x${value.toString(16).toUpperCase().padStart(2, '0')}`

/** Everything the flight controller has told the display controller so far. */
export function Ssd1306StateList({ state, geometry }: { state: Ssd1306State; geometry: OledGeometry }): ReactNode {
  const ssd1306 = geometry.controller === 'SSD1306'
  const allRows: ([string, ReactNode] | null)[] = [
    ['Display', state.displayOn ? 'on' : 'off (sleep)'],
    ['Contrast', `${state.contrast} / 255`],
    ['Picture', [state.invert ? 'inverted' : 'normal', state.entireOn ? 'all pixels forced on' : null, state.scrolling ? 'scrolling (not simulated)' : null].filter(Boolean).join(', ')],
    ['Addressing mode', ADDRESSING_MODES[state.addressingMode] ?? `invalid (${state.addressingMode})`],
    ssd1306 ? ['Column window', `${state.colStart} – ${state.colEnd}`] : null,
    ssd1306 ? ['Page window', `${state.pageStart} – ${state.pageEnd}`] : null,
    ['Write pointer', `column ${state.col}, page ${state.page}`],
    ['Segment re-map', state.segRemap ? 'on (A1)' : 'off (A0)'],
    ['COM scan', state.comScanDec ? 'decrement (C8)' : 'increment (C0)'],
    ['Multiplex ratio', `${state.multiplex + 1}`],
    ['Start line / offset', `${state.startLine} / ${state.offset}`],
    ['Clock divide', hex(state.clockDiv)],
    ['Pre-charge', hex(state.precharge)],
    geometry.controller === 'SH1107' ? null : ['COM pins', hex(state.comPins)],
    ['VCOMH', hex(state.vcomh)],
    ssd1306 ? ['Charge pump', `${hex(state.chargePump)} (${state.chargePump & 0x04 ? 'enabled' : 'disabled'})`] : ['DC-DC control', `${hex(state.chargePump)} (${state.chargePump & 0x01 ? 'on' : 'off'})`],
    ['Commands received', `${state.commandCount}, last ${hex(state.lastCommand)}`],
    ['Data bytes received', `${state.dataCount}`]
  ]
  const rows = allRows.filter((r): r is [string, ReactNode] => r !== null)
  const [showUnknown, setShowUnknown] = useState(false)
  const log = state.unknownLog
  return (
    <>
      <dl className="kv body-medium selectable">
        {rows.map(([name, value]) => (
          <div key={name} style={{ display: 'contents' }}>
            <dt>{name}</dt>
            <dd className="mono">{value}</dd>
          </div>
        ))}
      </dl>
      {state.unknownCommands > 0 && (
        <div className="notice warn body-small" style={{ marginTop: 12 }}>
          <Icon name="info" className="sm" />
          <div className="grow">
            {state.unknownCommands === 255 ? '255 or more' : state.unknownCommands} command bytes were not {geometry.controller} commands. A command argument sent as data, or a different controller expected?
            {!ssd1306 && ' INAV initialises every display like an SSD1306, so a few of them are normal here (0xD4, 0x80, 0x8D).'}
            {log ? (
              <div style={{ marginTop: 6 }}>
                <Button variant="text" dense icon={showUnknown ? 'expand_less' : 'expand_more'} onClick={() => setShowUnknown(!showUnknown)}>
                  {showUnknown ? 'Hide the commands' : 'Show the commands'}
                </Button>
                {showUnknown && (
                  <div className="mono selectable" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
                    {state.unknownCommands > log.length && <div>The latest {log.length}, oldest first:</div>}
                    {log.map(hex).join(' ')}
                  </div>
                )}
              </div>
            ) : (
              <div style={{ marginTop: 6 }}>Bridge firmware 0.6 or newer can list them; flash the firmware from the firmware folder.</div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
