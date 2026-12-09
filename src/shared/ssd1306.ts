import { OLED_STATE_SIZE, oledRamSize, SSD1306_GEOMETRY, SSD1306_UNKNOWN_MAX, type OledGeometry } from './i2cDevices'

export const SSD1306_WIDTH = 128
export const SSD1306_HEIGHT = 64

/**
 * Controller state the bridge keeps behind the display RAM (firmware/src/device.h, Ssd1306State). The SH1106 and
 * SH1107 use the same bytes; what they do not have (addressing windows, scrolling) stays at its reset value.
 */
export interface Ssd1306State {
  displayOn: boolean
  contrast: number
  invert: boolean
  entireOn: boolean
  /** 0 horizontal, 1 vertical, 2 page. */
  addressingMode: number
  colStart: number
  colEnd: number
  pageStart: number
  pageEnd: number
  col: number
  page: number
  startLine: number
  segRemap: boolean
  comScanDec: boolean
  /** Multiplex ratio - 1, i.e. the number of the last active COM line. */
  multiplex: number
  offset: number
  clockDiv: number
  precharge: number
  comPins: number
  vcomh: number
  /** SSD1306: argument of the charge pump command (0x8D). SH1106, SH1107: argument of DC-DC control (0xAD). */
  chargePump: number
  scrolling: boolean
  unknownCommands: number
  /** The latest of them, oldest first. Null when the bridge firmware (before 0.6) does not keep them. */
  unknownLog: number[] | null
  lastCommand: number
  commandCount: number
  dataCount: number
}

export function decodeOledState(mem: Uint8Array, geometry: OledGeometry): Ssd1306State {
  const stateOffset = oledRamSize(geometry)
  const unknownOffset = stateOffset + OLED_STATE_SIZE
  if (mem.length < unknownOffset) throw new Error(`${geometry.controller} memory image is too short`)
  const s = mem.subarray(stateOffset)
  let unknownLog: number[] | null = null
  if (mem.length >= unknownOffset + 1 + SSD1306_UNKNOWN_MAX) {
    const kept = Math.min(s[22], SSD1306_UNKNOWN_MAX)
    const next = mem[unknownOffset]
    unknownLog = Array.from({ length: kept }, (_, i) => mem[unknownOffset + 1 + ((next - kept + i + SSD1306_UNKNOWN_MAX) % SSD1306_UNKNOWN_MAX)])
  }
  const u32 = (at: number): number => (s[at] | (s[at + 1] << 8) | (s[at + 2] << 16) | (s[at + 3] << 24)) >>> 0
  return {
    displayOn: s[0] !== 0,
    contrast: s[1],
    invert: s[2] !== 0,
    entireOn: s[3] !== 0,
    addressingMode: s[4],
    colStart: s[5],
    colEnd: s[6],
    pageStart: s[7],
    pageEnd: s[8],
    col: s[9],
    page: s[10],
    startLine: s[11],
    segRemap: s[12] !== 0,
    comScanDec: s[13] !== 0,
    multiplex: s[14],
    offset: s[15],
    clockDiv: s[16],
    precharge: s[17],
    comPins: s[18],
    vcomh: s[19],
    chargePump: s[20],
    scrolling: s[21] !== 0,
    unknownCommands: s[22],
    unknownLog,
    lastCommand: s[23],
    commandCount: u32(24),
    dataCount: u32(28)
  }
}

export const decodeSsd1306State = (mem: Uint8Array): Ssd1306State => decodeOledState(mem, SSD1306_GEOMETRY)

/**
 * What the panel shows: width x height values, 1 = lit, row by row from the top left corner of a module mounted
 * the usual way (the one that needs "segment re-map" and "COM scan decrement" to be upright).
 *
 * The display RAM is stored by segment, so segment re-map is already applied by the bridge when data is written,
 * exactly like in the real controller; start line, display offset, COM scan direction, multiplex ratio, inversion
 * and "entire display on" apply to what is already stored. A sleeping display (display off) shows nothing.
 * Scrolling is not simulated. Of a display RAM wider than the panel (SH1106) only the connected columns show.
 */
export function renderOled(mem: Uint8Array, geometry: OledGeometry, state: Ssd1306State = decodeOledState(mem, geometry)): Uint8Array {
  const { width, height, ramColumns, columnOffset } = geometry
  const lines = geometry.pages * 8
  const out = new Uint8Array(width * height)
  if (!state.displayOn) return out
  const mux = state.multiplex + 1
  for (let y = 0; y < height; y++) {
    // COM0 is at the bottom of the glass; lines above the multiplex ratio are not driven.
    const com = height - 1 - y
    if (com >= mux) continue
    const row = state.comScanDec ? mux - 1 - com : com
    const ramRow = (row + state.offset + state.startLine) & (lines - 1)
    const page = ramRow >> 3
    const bit = 1 << (ramRow & 7)
    for (let x = 0; x < width; x++) {
      // Segment 0 is at the right edge.
      const lit = state.entireOn || (mem[page * ramColumns + columnOffset + (width - 1 - x)] & bit) !== 0
      out[y * width + x] = lit !== state.invert ? 1 : 0
    }
  }
  return out
}

export const renderSsd1306 = (mem: Uint8Array, state: Ssd1306State = decodeSsd1306State(mem)): Uint8Array => renderOled(mem, SSD1306_GEOMETRY, state)

export const ADDRESSING_MODES = ['horizontal', 'vertical', 'page']
