import { I2cKind, MAX_FAULT_OF, NO_DELAYS, type MeasureRule, type ReadClearRule, type WriteClearRule, type BridgeDeviceStats, type BridgeHold, type BridgeInfo, type BridgeStats, type I2cTiming, type I2cTraceRecord } from './i2cBridge'
import { BMP280_MEM_SIZE, BMP280_REGISTERS, bmp280Behaviour, describeBmp280, BMP280_MEASURE, bmp280MeasureUs } from './bmp280'
import { BMP388_MEASURE, BMP388_MEM_SIZE, BMP388_READ_CLEAR, BMP388_REGISTERS, BMP388_WRITE_CLEAR, bmp388Behaviour, bmp388MeasureUs, describeBmp388 } from './bmp388'
import { BMP085_MEASURE, BMP085_MEM_SIZE, BMP085_PAGE_REGISTER, bmp085Behaviour, bmp085Registers, describeBmp085 } from './bmp085'
import { describeIst8310, IST8310_MEASURE, IST8310_MEM_SIZE, IST8310_READ_CLEAR, IST8310_REGISTERS, ist8310Behaviour } from './ist8310'
import { describeUs42, US42_ADDRESS, US42_MAX_CM, US42_MEM_SIZE, US42_MIN_CM, US42_REGISTER_BYTES, US42_REGISTERS, us42Behaviour } from './gyUs42'
import { describeIst8308, IST8308_MEASURE, IST8308_MEM_SIZE, IST8308_READ_CLEAR, IST8308_REGISTERS, IST8308_WRITE_CLEAR, ist8308Behaviour, ist8308MeasureRule } from './ist8308'
import { describeMag3110, MAG3110_MEASURE, MAG3110_MEM_SIZE, MAG3110_READ_CLEAR, MAG3110_REGISTERS, mag3110Behaviour, mag3110MeasureRule } from './mag3110'
import { describeQmc5883l, QMC5883L_MEASURE, QMC5883L_MEM_SIZE, QMC5883L_READ_CLEAR, QMC5883L_REGISTERS, QMC5883L_WRITE_CLEAR, qmc5883lBehaviour, qmc5883lPeriodUs } from './qmc5883l'
import { AK8963_MEASURE, AK8963_MEM_SIZE, AK8963_RANGE_UT, AK8963_READ_CLEAR, AK8963_REGISTERS, AK8963_WRITE_CLEAR, ak8963Behaviour, describeAk8963 } from './ak8963'
import { describeMs4525, MS4525_MEM_SIZE, ms4525Behaviour } from './ms4525'
import { describeVl53l0x, VL53L0X_MAX_RANGE_MM, VL53L0X_MEASURE, VL53L0X_MEM_SIZE, VL53L0X_PAGE_REGISTER, VL53L0X_REGISTERS, VL53L0X_WRITE_CLEAR, vl53l0xBehaviour, vl53l0xBudgetUs } from './vl53l0x'
import { describeVl53l1x, VL53L1X_MAX_RANGE_MM, VL53L1X_MEASURE, VL53L1X_MEM_SIZE, VL53L1X_REGISTERS, VL53L1X_WRITE_CLEAR, vl53l1xBehaviour, vl53l1xPeriodUs } from './vl53l1x'
import { describeLm75, LM75_MEM_SIZE, LM75_REGISTER_BYTES, LM75_REGISTERS, lm75Behaviour } from './lm75'
import { describeEvo, EVO_ADDRESS, EVO_MAX_RANGE_MM, EVO_MEM_SIZE, EVO_REGISTER_BYTES, EVO_REGISTERS, evoBehaviour } from './terarangerEvo'
import { DS2482_MEM_SIZE, describeDs2482, ds2482Behaviour } from './ds2482'
import { MAX_ONE_WIRE_DEVICES, oneWireType, validateOneWire, type OneWireDeviceConfig, type OneWireType } from './oneWire'
import type { FcLinkConfig } from './types'

/** `rw`, `ro`, or a mask of the bits the I2C master may change. */
export type RegisterAccess = 'rw' | 'ro' | number

export interface I2cRegisterDef {
  name: string
  /** Index in the device memory; with register pages: page * 256 + register address; with wide registers: register address * width. */
  offset: number
  /** Bytes; a multi-byte register is always read and written by the app as a whole. */
  size: number
  access: RegisterAccess
  /** Value after power-on, one number per byte. Missing bytes are 0. */
  reset?: number[]
  description?: string
}

export interface I2cMemoryWrite {
  offset: number
  bytes: number[]
}

/** A condition of the simulated world the user sets, e.g. the temperature a sensor measures. */
export interface I2cParamDef {
  key: string
  label: string
  unit: string
  min: number
  max: number
  step: number
  initial: number
}

/**
 * A kind of I2C device the bridge can pretend to be. A register-map device is described completely by this
 * definition (memory size, registers, timing); other kinds have their behaviour built into the bridge firmware.
 */
/** What a device is for; the lists of device types are divided by it. */
export type I2cDeviceGroup = 'display' | 'baro' | 'mag' | 'airspeed' | 'rangefinder' | 'temperature' | 'io' | 'onewire'

/** The groups in the order they are listed in. */
export const I2C_DEVICE_GROUPS: { id: I2cDeviceGroup; label: string }[] = [
  { id: 'display', label: 'Displays' },
  { id: 'baro', label: 'Barometers' },
  { id: 'mag', label: 'Magnetometers' },
  { id: 'airspeed', label: 'Airspeed sensors' },
  { id: 'rangefinder', label: 'Rangefinders' },
  { id: 'temperature', label: 'Temperature sensors' },
  { id: 'io', label: 'I/O expanders' },
  { id: 'onewire', label: '1-Wire masters' }
]

export interface I2cDeviceType {
  id: string
  group: I2cDeviceGroup
  name: string
  description: string
  icon: string
  kind: number
  /** 7-bit addresses the real part can be strapped to; the first one is the default. */
  addresses: number[]
  memSize: number
  regAddrBytes: 0 | 1 | 2
  autoIncrement: boolean
  /** Writes are (register address, value) pairs instead of an address followed by data. */
  writePairs?: boolean
  /** Access of memory not covered by `registers`. */
  defaultAccess: RegisterAccess
  registers: I2cRegisterDef[]
  timing: I2cTiming
  /** The register that selects a page of 256 registers; the memory then holds page after page (bridge firmware 0.7). */
  pageRegister?: number
  /** Bytes of memory behind every register address when that is more than one (bridge firmware 0.9). */
  registerBytes?: number
  /** Status bits a read clears; done by the bridge, at the moment of the read. */
  readClear?: ReadClearRule[]
  /** Status bits a register write clears; done by the bridge, at the moment of the write (bridge firmware 0.7). */
  writeClear?: WriteClearRule[]
  /** A measurement the master starts with a register write; timed and finished by the bridge. */
  measure?: MeasureRule
  /** Measurement time for the current register settings, when it is not always `measure.delayUs`. */
  measureDelayUs?: (memory: Uint8Array) => number
  /**
   * The whole rule for the current register settings, when more than its time depends on them (a sensor with several
   * continuous modes); null while nothing can be measured. `measure` is what the device starts with. The bridge
   * starts a measurement with a rule that arrives after its trigger value from firmware 0.18.
   */
  measureRule?: (memory: Uint8Array) => MeasureRule | null
  params?: I2cParamDef[]
  /**
   * The part of the device that is more than memory, run by the app: given the conditions set by the user and the
   * current memory, the memory writes that bring the device where the real part would be. Must return nothing once
   * the memory is consistent. Each write is applied in one piece between two bus transactions.
   */
  behaviour?: (params: Record<string, number>, memory: Uint8Array, device?: I2cDeviceConfig) => I2cMemoryWrite[]
  /** Summary of the device state for the UI. */
  describe?: (memory: Uint8Array) => [string, string][]
  /** A display controller: the layout of its display RAM and of the panel it drives. */
  oled?: OledGeometry
  /** A 1-Wire master: the number of 1-Wire lines it has. The devices on them are in the device configuration. */
  oneWire?: { channels: number; maxDevices: number }
}

/** How often a fault happens: at random, `count` times out of `of`. */
export interface I2cFaultRate {
  count: number
  of: number
}

/** Things a device does wrong on purpose, to see how the flight controller copes. */
export interface I2cFaults {
  /** The device does not acknowledge its address, as if it were not there for one transaction. */
  noAnswer: I2cFaultRate
}

export const NO_FAULTS: I2cFaults = { noAnswer: { count: 0, of: 10 } }

export const validFaultRate = (r: I2cFaultRate): boolean => Number.isInteger(r.count) && Number.isInteger(r.of) && r.of >= 1 && r.of <= MAX_FAULT_OF && r.count >= 0 && r.count <= r.of

/** A device placed on the simulated bus. */
export interface I2cDeviceConfig {
  id: string
  type: string
  address: number
  online: boolean
  timing: I2cTiming
  params?: Record<string, number>
  /** Conditions that change in time by themselves, by parameter key; the others keep the value in `params`. */
  generators?: Record<string, I2cParamGenerator>
  faults?: I2cFaults
  /** Behind a 1-Wire master: the 1-Wire devices on its lines. */
  oneWire?: OneWireDeviceConfig[]
  /** Behind a 1-Wire master: its lines that are shorted to ground, bit n for IOn. */
  oneWireShorted?: number
}

/** How a condition changes in time. The app computes the value and keeps the device memory up to date. */
export type I2cParamFunction = 'constant' | 'sine'

export interface I2cParamGenerator {
  fn: I2cParamFunction
  /** Sine: the value swings between these two ... */
  min: number
  max: number
  /** ... once in this many seconds. */
  periodS: number
}

export const I2C_PARAM_FUNCTIONS: { value: I2cParamFunction; label: string }[] = [
  { value: 'constant', label: 'Constant' },
  { value: 'sine', label: 'Sine' }
]
/** The app refreshes a changing value about 25 times a second, so a faster wave would only be steps. */
export const MIN_GENERATOR_PERIOD_S = 0.5
export const MAX_GENERATOR_PERIOD_S = 3600

export const validGenerator = (p: I2cParamDef, g: I2cParamGenerator): boolean =>
  [g.min, g.max, g.periodS].every(Number.isFinite) && g.min >= p.min && g.max <= p.max && g.min <= g.max && g.periodS >= MIN_GENERATOR_PERIOD_S && g.periodS <= MAX_GENERATOR_PERIOD_S

/** The function that drives a condition, or null when it simply has the value the user set. */
export function paramGenerator(p: I2cParamDef, device: { generators?: Record<string, I2cParamGenerator> }): I2cParamGenerator | null {
  const g = device.generators?.[p.key]
  return g && g.fn === 'sine' && validGenerator(p, g) ? g : null
}

export const hasGenerators = (type: I2cDeviceType, device: I2cDeviceConfig): boolean =>
  (type.params ?? []).some((p) => paramGenerator(p, device) !== null) || (device.oneWire ?? []).some((o) => (oneWireType(o.type)?.params ?? []).some((p) => paramGenerator(p, o) !== null))

/** A sensible wave to start from: around the current value, a tenth of the range either way, every 2 seconds. */
export function defaultGenerator(p: I2cParamDef, value: number): I2cParamGenerator {
  const swing = (p.max - p.min) / 10
  const round = (v: number): number => Number(v.toFixed(3))
  return { fn: 'sine', min: round(Math.max(p.min, value - swing)), max: round(Math.min(p.max, value + swing)), periodS: 2 }
}

/** The faults of a device; anything missing or impossible counts as no fault. */
export function deviceFaults(device: I2cDeviceConfig): I2cFaults {
  const noAnswer = device.faults?.noAnswer
  return { noAnswer: noAnswer && validFaultRate(noAnswer) ? { count: noAnswer.count, of: noAnswer.of } : { ...NO_FAULTS.noAnswer } }
}

export const SSD1306_RAM_SIZE = 1024
export const SSD1306_STATE_OFFSET = 1024
/** Where the controller state ends; all there is before bridge firmware 0.6. */
export const SSD1306_STATE_END = 1056
/** Command bytes the controller did not know (firmware 0.6): index of the next entry, then a ring of the latest. */
export const SSD1306_UNKNOWN_OFFSET = 1056
export const SSD1306_UNKNOWN_MAX = 32
export const SSD1306_MEM_SIZE = SSD1306_UNKNOWN_OFFSET + 1 + SSD1306_UNKNOWN_MAX

/**
 * A display controller and the panel on it. The memory image the bridge keeps is the display RAM (page x RAM columns
 * + segment), then OLED_STATE_SIZE bytes of controller state, then the command bytes the controller did not know.
 */
export interface OledGeometry {
  controller: 'SSD1306' | 'SH1106' | 'SH1107'
  /** Segments per page of display RAM. */
  ramColumns: number
  /** Pages of 8 lines; a power of two. */
  pages: number
  /** Pixels of the panel. */
  width: number
  height: number
  /** The RAM column behind the first column of the panel. */
  columnOffset: number
}
export const OLED_STATE_SIZE = 32
export const oledRamSize = (g: OledGeometry): number => g.ramColumns * g.pages
export const oledMemSize = (g: OledGeometry): number => oledRamSize(g) + OLED_STATE_SIZE + 1 + SSD1306_UNKNOWN_MAX

export const SSD1306_GEOMETRY: OledGeometry = { controller: 'SSD1306', ramColumns: 128, pages: 8, width: 128, height: 64, columnOffset: 0 }
/** 132 columns of RAM; the 128 columns of the panel are connected to the middle ones. */
export const SH1106_GEOMETRY: OledGeometry = { controller: 'SH1106', ramColumns: 132, pages: 8, width: 128, height: 64, columnOffset: 2 }
export const SH1107_GEOMETRY: OledGeometry = { controller: 'SH1107', ramColumns: 128, pages: 16, width: 128, height: 128, columnOffset: 0 }

/** PCF8574 memory image kept by the bridge. */
export const PCF8574_LATCH = 0
export const PCF8574_INPUTS = 1
export const PCF8574_MEM_SIZE = 2

export interface Pcf8574State {
  /** Last byte the I2C master wrote: 0 = pin driven low, 1 = pin released (weak pull-up, usable as input). */
  latch: number
  /** What the outside world does, set from the app: 0 = pin pulled low, 1 = pin left alone. */
  inputs: number
  /** Level of the pins, which is what the master reads. */
  pins: number
}

export function decodePcf8574(mem: Uint8Array): Pcf8574State {
  if (mem.length < PCF8574_MEM_SIZE) throw new Error('PCF8574 memory image is too short')
  return { latch: mem[PCF8574_LATCH], inputs: mem[PCF8574_INPUTS], pins: mem[PCF8574_LATCH] & mem[PCF8574_INPUTS] }
}

/**
 * BMP085 and BMP180: one part for the I2C master (see bmp085.ts), apart from the soft reset register of the BMP180.
 * Bridge firmware 0.7 for the register pages that tell a temperature command from a pressure command.
 */
const bmp085Type = (id: string, name: string, softReset: boolean, description: string): I2cDeviceType => ({
  id,
  group: 'baro',
  name,
  description,
  icon: 'speed',
  kind: I2cKind.REGMAP,
  // No address pin.
  addresses: [0x77],
  memSize: BMP085_MEM_SIZE,
  regAddrBytes: 1,
  autoIncrement: true,
  defaultAccess: 'ro',
  registers: bmp085Registers(softReset),
  // No clock stretching and no busy time; the datasheets ask for 10 ms after power-on before the first communication.
  timing: { ...NO_DELAYS, powerOnUs: 10000 },
  pageRegister: BMP085_PAGE_REGISTER,
  measure: BMP085_MEASURE,
  params: [
    { key: 'temperatureC', label: 'Temperature', unit: '°C', min: -40, max: 85, step: 0.1, initial: 25 },
    { key: 'pressureHpa', label: 'Pressure', unit: 'hPa', min: 300, max: 1100, step: 0.1, initial: 1013.25 }
  ],
  behaviour: bmp085Behaviour,
  describe: describeBmp085
})

export const I2C_DEVICE_TYPES: I2cDeviceType[] = [
  {
    id: 'ssd1306',
    group: 'display',
    name: 'SSD1306 OLED 128×64',
    description: 'Monochrome OLED display controller. The bridge interprets its commands and keeps the display RAM; the app shows the picture.',
    icon: 'tv_displays',
    kind: I2cKind.SSD1306,
    addresses: [0x3c, 0x3d],
    memSize: SSD1306_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    // The SSD1306 never stretches the clock and is ready for the next transaction right away. After power-on the
    // datasheet asks for a reset pulse and stable VDD first, which takes a few milliseconds on real modules.
    timing: { ...NO_DELAYS },
    oled: SSD1306_GEOMETRY
  },
  {
    id: 'sh1106',
    group: 'display',
    name: 'SH1106 OLED 128×64',
    description:
      'Monochrome OLED display controller of the common 1.3" modules. Its display RAM is 132 columns wide and the panel shows columns 2 to 129, so a driver has to write two columns further right than on an SSD1306; INAV does so when the low nibble of the status byte is 8, which this device returns. Page addressing only: no addressing modes, windows or charge pump command of the SSD1306. Bridge firmware 0.11.',
    icon: 'tv_displays',
    kind: I2cKind.SH1106,
    addresses: [0x3c, 0x3d],
    memSize: oledMemSize(SH1106_GEOMETRY),
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    timing: { ...NO_DELAYS },
    oled: SH1106_GEOMETRY
  },
  {
    id: 'sh1107',
    group: 'display',
    name: 'SH1107 OLED 128×128',
    description:
      'Monochrome OLED display controller for 128×128 panels. INAV recognises it by the status byte (low nibble 7) but drives it like a 128×64 display: it sets a multiplex ratio of 64 and writes pages 0 to 7 only, so half of the panel stays dark. Where that half sits on a real module depends on how its panel is wired. Bridge firmware 0.11.',
    icon: 'tv_displays',
    kind: I2cKind.SH1107,
    addresses: [0x3c, 0x3d],
    memSize: oledMemSize(SH1107_GEOMETRY),
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    timing: { ...NO_DELAYS },
    oled: SH1107_GEOMETRY
  },
  {
    id: 'pcf8574',
    group: 'io',
    name: 'PCF8574 I/O expander',
    description:
      '8-bit quasi-bidirectional port (PCF8574, PCF8574T; A2-A0 select the address). A write sets the port, a read returns the pin levels. A pin written 1 is only weakly pulled up, so it can be pulled low from outside: that is how it works as an input. Standard-mode part: 100 kHz. The INT output is not simulated.',
    icon: 'settings_input_component',
    kind: I2cKind.PCF8574,
    addresses: [0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27],
    memSize: PCF8574_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    // No clock stretching, no busy time: the port follows the acknowledge of the written byte within 4 us.
    timing: { ...NO_DELAYS }
  },
  {
    id: 'ds2482_100',
    group: 'onewire',
    name: 'DS2482-100 1-Wire master',
    description:
      'Maxim I2C to 1-Wire bridge with one 1-Wire line; AD1 and AD0 select the address. Put a 1-Wire thermometer on its line here (the simulated part takes one): the flight controller resets the line, searches for their ROM codes and reads them through the commands of the part. The bridge firmware answers every 1-Wire time slot itself, with the timing of the datasheet (bridge firmware 0.19).',
    icon: 'account_tree',
    kind: I2cKind.DS2482,
    addresses: [0x18, 0x19, 0x1a, 0x1b],
    memSize: DS2482_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    // The part never stretches the clock; what takes time is the 1-Wire line, and that shows as the 1WB status bit.
    timing: { ...NO_DELAYS },
    oneWire: { channels: 1, maxDevices: 1 },
    behaviour: (_params, memory, device) => ds2482Behaviour(1, memory, device, (t, o) => oneWireParamsAt(t, o, Date.now())),
    describe: describeDs2482
  },
  {
    id: 'ds2482_800',
    group: 'onewire',
    name: 'DS2482-800 1-Wire master',
    description:
      'Maxim I2C to 1-Wire bridge with eight 1-Wire lines (IO0-IO7), one selected at a time; AD2-AD0 select the address. Put 1-Wire thermometers on its lines here: the flight controller resets the line, searches for their ROM codes and reads them through the commands of the part. The bridge firmware answers every 1-Wire time slot itself, with the timing of the datasheet (bridge firmware 0.19).',
    icon: 'account_tree',
    kind: I2cKind.DS2482,
    addresses: [0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f],
    memSize: DS2482_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'rw',
    registers: [],
    // The part never stretches the clock; what takes time is the 1-Wire line, and that shows as the 1WB status bit.
    timing: { ...NO_DELAYS },
    oneWire: { channels: 8, maxDevices: MAX_ONE_WIRE_DEVICES },
    behaviour: (_params, memory, device) => ds2482Behaviour(8, memory, device, (t, o) => oneWireParamsAt(t, o, Date.now())),
    describe: describeDs2482
  },
  {
    id: 'bmp280',
    group: 'baro',
    name: 'BMP280 barometer',
    description:
      'Bosch pressure and temperature sensor. Set the temperature and pressure here; the flight controller reads the matching raw values and compensates them with the calibration data of the datasheet example. SDO selects the address.',
    icon: 'speed',
    kind: I2cKind.REGMAP,
    addresses: [0x76, 0x77],
    memSize: BMP280_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    writePairs: true,
    defaultAccess: 'ro',
    registers: BMP280_REGISTERS,
    // No clock stretching and no busy time; the sensor needs 2 ms after power-on before it answers.
    timing: { ...NO_DELAYS, powerOnUs: 2000 },
    measure: BMP280_MEASURE,
    measureDelayUs: bmp280MeasureUs,
    params: [
      { key: 'temperatureC', label: 'Temperature', unit: '°C', min: -40, max: 85, step: 0.1, initial: 25 },
      { key: 'pressureHpa', label: 'Pressure', unit: 'hPa', min: 300, max: 1100, step: 0.1, initial: 1013.25 }
    ],
    behaviour: bmp280Behaviour,
    describe: describeBmp280
  },
  bmp085Type(
    'bmp085',
    'BMP085 barometer',
    false,
    'Bosch pressure and temperature sensor, the predecessor of the BMP180 with the same registers, chip id (0x55) and commands. Set the temperature and pressure here; the flight controller asks for one of them at a time (0x2E or 0x34 written to 0xF4), reads the matching raw value from 0xF6 and compensates it with the calibration data of the datasheet example. One address only. The EOC and XCLR pins are not simulated. Bridge firmware 0.7.'
  ),
  bmp085Type(
    'bmp180',
    'BMP180 barometer',
    true,
    'Bosch pressure and temperature sensor; for the flight controller a BMP085 (same registers, chip id 0x55 and commands, in INAV baro_hardware = BMP085) with a soft reset register on top. Set the temperature and pressure here; the flight controller asks for one of them at a time (0x2E or 0x34 written to 0xF4), reads the matching raw value from 0xF6 and compensates it with the calibration data of the datasheet example. One address only. Bridge firmware 0.7.'
  ),
  {
    id: 'bmp388',
    group: 'baro',
    name: 'BMP388 barometer',
    description:
      'Bosch pressure and temperature sensor with 24-bit results. Set the temperature and pressure here; the flight controller reads the matching raw values and compensates them with the trimming coefficients in 0x31-0x45 (example values, the datasheet gives none) and the formulas of the datasheet appendix. A forced measurement (mode 01 in PWR_CTRL) takes the time the datasheet gives for the oversampling, then the result and the data-ready bits appear and the mode is sleep again; reading the data clears the data-ready bits, 0xB6 in CMD is a soft reset. In normal mode the data follow the conditions about 20 times a second, not at the output data rate. SDO selects the address. The FIFO, the sensor time, the INT pin and the IIR filter are not simulated. Bridge firmware 0.7.',
    icon: 'speed',
    kind: I2cKind.REGMAP,
    addresses: [0x76, 0x77],
    memSize: BMP388_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    writePairs: true,
    defaultAccess: 'ro',
    registers: BMP388_REGISTERS,
    // No clock stretching and no busy time; datasheet: first communication 2 ms after power-on.
    timing: { ...NO_DELAYS, powerOnUs: 2000 },
    readClear: BMP388_READ_CLEAR,
    writeClear: BMP388_WRITE_CLEAR,
    measure: BMP388_MEASURE,
    measureDelayUs: bmp388MeasureUs,
    params: [
      { key: 'temperatureC', label: 'Temperature', unit: '°C', min: -40, max: 85, step: 0.1, initial: 25 },
      { key: 'pressureHpa', label: 'Pressure', unit: 'hPa', min: 300, max: 1250, step: 0.1, initial: 1013.25 }
    ],
    behaviour: bmp388Behaviour,
    describe: describeBmp388
  },
  {
    id: 'ist8310',
    group: 'mag',
    name: 'IST8310 magnetometer',
    description:
      'iSentek 3-axis compass. Set the magnetic field along the three axes of the sensor; every single measurement the flight controller starts returns it after 5 ms, 0.3 µT per LSB; reading the data clears the data-ready bit. CAD0 / CAD1 select the address (0x0E when left floating).',
    icon: 'explore',
    kind: I2cKind.REGMAP,
    addresses: [0x0e, 0x0c, 0x0d, 0x0f],
    memSize: IST8310_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: IST8310_REGISTERS,
    // Datasheet: power-on reset takes up to 50 ms. No clock stretching.
    timing: { ...NO_DELAYS, powerOnUs: 50000 },
    readClear: IST8310_READ_CLEAR,
    measure: IST8310_MEASURE,
    params: [
      { key: 'fieldX', label: 'Field X', unit: 'µT', min: -1600, max: 1600, step: 0.3, initial: 20 },
      { key: 'fieldY', label: 'Field Y', unit: 'µT', min: -1600, max: 1600, step: 0.3, initial: 0 },
      { key: 'fieldZ', label: 'Field Z', unit: 'µT', min: -2500, max: 2500, step: 0.3, initial: 43 }
    ],
    behaviour: ist8310Behaviour,
    describe: describeIst8310
  },
  {
    id: 'ist8308',
    group: 'mag',
    name: 'IST8308 magnetometer',
    description:
      'iSentek 3-axis compass with 14-bit output. Set the magnetic field along the three axes of the sensor. A single measurement the flight controller starts returns it after 5 ms; in a continuous mode the part measures on its own, 0.5 to 200 times a second as the mode says, 6.6 LSB/µT in the ±500 µT range and 13.2 in the ±200 µT range; reading the status or the data clears the data-ready bit, a result nobody read sets the data-skipped bit. CAD0 / CAD1 select the address (0x0C when left floating). The datasheet has no register map: the registers follow the ArduPilot and PX4 drivers. Bridge firmware 0.18.',
    icon: 'explore',
    kind: I2cKind.REGMAP,
    addresses: [0x0c, 0x0d, 0x0e, 0x0f],
    memSize: IST8308_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: IST8308_REGISTERS,
    // Datasheet: power-on reset takes up to 50 ms. No clock stretching.
    timing: { ...NO_DELAYS, powerOnUs: 50000 },
    readClear: IST8308_READ_CLEAR,
    writeClear: IST8308_WRITE_CLEAR,
    measure: IST8308_MEASURE,
    measureRule: ist8308MeasureRule,
    params: [
      // Past the ±500 µT of the sensor, so that the end of the range can be seen.
      { key: 'fieldX', label: 'Field X', unit: 'µT', min: -600, max: 600, step: 0.1, initial: 20 },
      { key: 'fieldY', label: 'Field Y', unit: 'µT', min: -600, max: 600, step: 0.1, initial: 0 },
      { key: 'fieldZ', label: 'Field Z', unit: 'µT', min: -600, max: 600, step: 0.1, initial: 43 }
    ],
    behaviour: ist8308Behaviour,
    describe: describeIst8308
  },
  {
    id: 'mag3110',
    group: 'mag',
    name: 'MAG3110 magnetometer',
    description:
      'Freescale / NXP 3-axis compass, ±1000 µT at 0.1 µT per LSB. Set the magnetic field along the three axes of the sensor and the die temperature. In active mode the part measures on its own, 80 Hz down to 0.08 Hz as the data rate and oversampling say; in standby a triggered measurement gives one result. Reading the data clears the data-ready bits, a result nobody read sets the overwrite bits; the user offset registers are subtracted unless RAW is set. Address 0x0E (0x0F is the FXMS3110). Bridge firmware 0.18.',
    icon: 'explore',
    kind: I2cKind.REGMAP,
    addresses: [0x0e, 0x0f],
    memSize: MAG3110_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: MAG3110_REGISTERS,
    // Datasheet: boot time 1.7 ms. The part can stretch the clock; how long is not given, so not by default.
    timing: { ...NO_DELAYS, powerOnUs: 1700 },
    readClear: MAG3110_READ_CLEAR,
    measure: MAG3110_MEASURE,
    measureRule: mag3110MeasureRule,
    params: [
      // Past the ±1000 µT of the sensor, so that the end of the range can be seen.
      { key: 'fieldX', label: 'Field X', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 20 },
      { key: 'fieldY', label: 'Field Y', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 0 },
      { key: 'fieldZ', label: 'Field Z', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 43 },
      { key: 'temperature', label: 'Die temperature', unit: '°C', min: -40, max: 125, step: 1, initial: 25 }
    ],
    behaviour: mag3110Behaviour,
    describe: describeMag3110
  },
  {
    id: 'qmc5883l',
    group: 'mag',
    name: 'QMC5883L magnetometer',
    description:
      'QST 3-axis compass of the common GY-271 modules. Set the magnetic field along the three axes of the sensor. In continuous mode it measures on its own, 10 to 200 times a second as the flight controller has set it, 3000 LSB per gauss in the ±8 G range and 12000 in the ±2 G range; reading the data clears the data-ready bit, a result nobody read sets the data-skipped bit. One address only. Bridge firmware 0.13.',
    icon: 'explore',
    kind: I2cKind.REGMAP,
    addresses: [0x0d],
    memSize: QMC5883L_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: QMC5883L_REGISTERS,
    // Datasheet: ready for I2C 350 us after power-on. No clock stretching.
    timing: { ...NO_DELAYS, powerOnUs: 350 },
    readClear: QMC5883L_READ_CLEAR,
    writeClear: QMC5883L_WRITE_CLEAR,
    measure: QMC5883L_MEASURE,
    measureDelayUs: qmc5883lPeriodUs,
    params: [
      // Past the 8 G of the sensor, so that the overflow flag can be seen in both ranges.
      { key: 'fieldX', label: 'Field X', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 20 },
      { key: 'fieldY', label: 'Field Y', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 0 },
      { key: 'fieldZ', label: 'Field Z', unit: 'µT', min: -1200, max: 1200, step: 0.1, initial: 43 },
      { key: 'temperatureC', label: 'Temperature', unit: '°C', min: -40, max: 85, step: 0.1, initial: 25 }
    ],
    behaviour: qmc5883lBehaviour,
    describe: describeQmc5883l
  },
  {
    id: 'ak8963',
    group: 'mag',
    name: 'MPU-9250 magnetometer (AK8963)',
    description:
      'The 3-axis compass inside an InvenSense MPU-9250, an AKM AK8963, as the flight controller finds it on the I2C bus: a device of its own at 0x0C. The gyro and accelerometer of the MPU-9250 (0x68) are not simulated, and no bypass has to be switched on for the compass to show. Set the magnetic field along the three axes of the AK8963; every single measurement the flight controller starts returns it after 7.2 ms, 0.15 µT per LSB with 16 bits and 0.6 with 14, to be corrected with the sensitivity adjustment values of the fuse ROM; reading the data clears the data-ready bit, a field of 4912 µT in total sets the overflow bit. In INAV mag_hardware = AK8963; its MPU9250 compass driver needs the MPU-9250 on SPI. The continuous modes and the self test are not simulated. Bridge firmware 0.7.',
    icon: 'explore',
    kind: I2cKind.REGMAP,
    // Fixed inside the MPU-9250; CAD0 / CAD1 of an AK8963C on its own select the others.
    addresses: [0x0c, 0x0d, 0x0e, 0x0f],
    memSize: AK8963_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    defaultAccess: 'ro',
    registers: AK8963_REGISTERS,
    // No clock stretching. The datasheet asks for 100 us before a mode is set.
    timing: { ...NO_DELAYS, powerOnUs: 100 },
    readClear: AK8963_READ_CLEAR,
    writeClear: AK8963_WRITE_CLEAR,
    measure: AK8963_MEASURE,
    params: [
      // Up to the range on every axis, so that the overflow flag can be seen.
      { key: 'fieldX', label: 'Field X', unit: 'µT', min: -AK8963_RANGE_UT, max: AK8963_RANGE_UT, step: 0.15, initial: 20 },
      { key: 'fieldY', label: 'Field Y', unit: 'µT', min: -AK8963_RANGE_UT, max: AK8963_RANGE_UT, step: 0.15, initial: 0 },
      { key: 'fieldZ', label: 'Field Z', unit: 'µT', min: -AK8963_RANGE_UT, max: AK8963_RANGE_UT, step: 0.15, initial: 43 }
    ],
    behaviour: ak8963Behaviour,
    describe: describeAk8963
  },
  {
    id: 'ms4525',
    group: 'airspeed',
    name: 'MS4525DO airspeed sensor',
    description:
      'TE differential pressure sensor for pitot tubes (MS4525DO-DS5AI001DP, ±1 psi). No registers: every read returns pressure and temperature. Set the pressure of the airflow; the flight controller turns it into airspeed. A sample read twice within 0.5 ms comes back marked stale, like from the real part.',
    icon: 'air',
    kind: I2cKind.SAMPLE,
    // Part number suffix I = 0x28, J = 0x36, K = 0x46.
    addresses: [0x28, 0x36, 0x46],
    memSize: MS4525_MEM_SIZE,
    regAddrBytes: 0,
    autoIncrement: false,
    defaultAccess: 'ro',
    registers: [],
    // No clock stretching; the first sample is there a few milliseconds after power-on.
    timing: { ...NO_DELAYS, powerOnUs: 8400 },
    params: [
      { key: 'pressurePa', label: 'Differential pressure', unit: 'Pa', min: -6894, max: 6894, step: 1, initial: 0 },
      { key: 'temperatureC', label: 'Temperature', unit: '°C', min: -50, max: 150, step: 0.1, initial: 25 }
    ],
    behaviour: ms4525Behaviour,
    describe: describeMs4525
  },
  {
    id: 'vl53l0x',
    group: 'rangefinder',
    name: 'VL53L0X laser rangefinder',
    description:
      'ST time-of-flight ranging sensor. Set the distance of the target; every single ranging the flight controller starts returns it in millimetres after the timing budget it has configured (about 33 ms). With nothing in sight the real part reports about 8190 mm. The register pages (0xFF), the start bit, the interrupt status and its clear command are handled by the bridge (firmware 0.8). Continuous ranging is not simulated.',
    icon: 'straighten',
    kind: I2cKind.REGMAP,
    // The address can be changed over I2C (register 0x8A) on the real part; the simulated one stays where it is put.
    addresses: [0x29],
    memSize: VL53L0X_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    // ST documents next to nothing of the register map: whatever a driver writes is kept and read back.
    defaultAccess: 'rw',
    registers: VL53L0X_REGISTERS,
    // Datasheet: tBOOT 1.2 ms maximum. No clock stretching.
    timing: { ...NO_DELAYS, powerOnUs: 1200 },
    pageRegister: VL53L0X_PAGE_REGISTER,
    writeClear: VL53L0X_WRITE_CLEAR,
    measure: VL53L0X_MEASURE,
    measureDelayUs: vl53l0xBudgetUs,
    params: [{ key: 'distanceMm', label: 'Distance', unit: 'mm', min: 0, max: VL53L0X_MAX_RANGE_MM, step: 1, initial: 1000 }],
    behaviour: vl53l0xBehaviour,
    describe: describeVl53l0x
  },
  {
    id: 'vl53l1x',
    group: 'rangefinder',
    name: 'VL53L1X laser rangefinder',
    description:
      'ST time-of-flight ranging sensor for up to 4 m, with 16-bit register addresses. Set the distance of the target; once the flight controller has started ranging (0x40 in register 0x87) a result in millimetres is ready every inter-measurement period it has configured, and its interrupt clear command takes the ready bit back. The ranging on a timer, the ready bit and its clear command are handled by the bridge (firmware 0.13). Single ranging and the active-low interrupt polarity are not simulated.',
    icon: 'straighten',
    kind: I2cKind.REGMAP,
    // The address can be changed over I2C (register 0x01) on the real part; the simulated one stays where it is put.
    addresses: [0x29],
    memSize: VL53L1X_MEM_SIZE,
    regAddrBytes: 2,
    autoIncrement: true,
    // ST documents next to nothing of the register map: whatever a driver writes is kept and read back.
    defaultAccess: 'rw',
    registers: VL53L1X_REGISTERS,
    // Datasheet: boot time 1.2 ms maximum. No clock stretching.
    timing: { ...NO_DELAYS, powerOnUs: 1200 },
    writeClear: VL53L1X_WRITE_CLEAR,
    measure: VL53L1X_MEASURE,
    measureDelayUs: vl53l1xPeriodUs,
    params: [{ key: 'distanceMm', label: 'Distance', unit: 'mm', min: 0, max: VL53L1X_MAX_RANGE_MM, step: 1, initial: 1000 }],
    behaviour: vl53l1xBehaviour,
    describe: describeVl53l1x
  },
  {
    id: 'lm75',
    group: 'temperature',
    name: 'LM75 temperature sensor',
    description:
      'Digital temperature sensor with 0.5 °C resolution (LM75, LM75A and compatibles). Set the temperature; the flight controller reads it from the two-byte temperature register. Configuration, TOS and THYST are kept and read back; in shutdown the temperature stays at the last conversion. A2-A0 select the address. The OS output is not simulated. Bridge firmware 0.9.',
    icon: 'device_thermostat',
    kind: I2cKind.REGMAP,
    addresses: [0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f],
    memSize: LM75_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    registerBytes: LM75_REGISTER_BYTES,
    defaultAccess: 'ro',
    registers: LM75_REGISTERS,
    timing: { ...NO_DELAYS },
    params: [{ key: 'temperatureC', label: 'Temperature', unit: '°C', min: -55, max: 125, step: 0.5, initial: 25 }],
    behaviour: lm75Behaviour,
    describe: describeLm75
  },
  {
    id: 'teraranger_evo',
    group: 'rangefinder',
    name: 'TeraRanger Evo rangefinder',
    description:
      'Terabee single point time-of-flight distance sensor (Evo 60m, 40m, 15m, 3m) on its I2C / UART backboard. The flight controller writes a command and reads the answer: 0x00 for the latest distance in millimetres with a CRC8, 0x01 for the identification 0xA1. Set the distance of the target and the limits of the version; closer than the minimum reads 0x0000, further than the maximum 0xFFFF, and a sensor that cannot measure 0x0001. A new address sent with 0xA2 is shown but not taken over. Bridge firmware 0.9.',
    icon: 'straighten',
    kind: I2cKind.REGMAP,
    // The address can be changed over I2C (command 0xA2) on the real part; the simulated one stays where it is put.
    addresses: [EVO_ADDRESS],
    memSize: EVO_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    registerBytes: EVO_REGISTER_BYTES,
    defaultAccess: 'ro',
    registers: EVO_REGISTERS,
    // The manual gives neither clock stretching nor a start-up time.
    timing: { ...NO_DELAYS },
    params: [
      { key: 'distanceMm', label: 'Distance', unit: 'mm', min: 0, max: 65000, step: 1, initial: 1000 },
      // The manual does not give the limits of the versions: the maximum is the Evo 60m by its name, the minimum an example.
      { key: 'minRangeMm', label: 'Minimum distance of the version', unit: 'mm', min: 0, max: 5000, step: 1, initial: 500 },
      { key: 'maxRangeMm', label: 'Maximum distance of the version', unit: 'mm', min: 1000, max: 65000, step: 1, initial: EVO_MAX_RANGE_MM },
      { key: 'unable', label: 'Unable to measure (0 = no, 1 = yes)', unit: '', min: 0, max: 1, step: 1, initial: 0 }
    ],
    behaviour: evoBehaviour,
    describe: describeEvo
  },
  {
    id: 'gy_us42',
    group: 'rangefinder',
    name: 'GY-US42 sonar',
    description:
      'Ultrasonic rangefinder GY-US42 / GY-US42v2 in I2C mode, which speaks the protocol of the MaxBotix I2CXL sonars: the flight controller writes the command 0x51 and reads two bytes, the distance in centimetres. Set the distance of the target and the limits of the sensor; closer than the minimum reads the minimum, further than the maximum the maximum. There is no datasheet: the protocol follows the ArduPilot driver. Bridge firmware 0.9.',
    icon: 'straighten',
    kind: I2cKind.REGMAP,
    addresses: [US42_ADDRESS],
    memSize: US42_MEM_SIZE,
    regAddrBytes: 1,
    autoIncrement: true,
    registerBytes: US42_REGISTER_BYTES,
    defaultAccess: 'ro',
    registers: US42_REGISTERS,
    // Nothing is known about clock stretching or a start-up time.
    timing: { ...NO_DELAYS },
    params: [
      { key: 'distanceCm', label: 'Distance', unit: 'cm', min: 0, max: 1000, step: 1, initial: 150 },
      { key: 'minRangeCm', label: 'Minimum distance of the sensor', unit: 'cm', min: 0, max: 100, step: 1, initial: US42_MIN_CM },
      { key: 'maxRangeCm', label: 'Maximum distance of the sensor', unit: 'cm', min: 100, max: 1000, step: 1, initial: US42_MAX_CM }
    ],
    behaviour: us42Behaviour,
    describe: describeUs42
  }
]

/** The device types group by group, in the order of I2C_DEVICE_GROUPS; a group nobody is in is left out. */
export const deviceTypesByGroup = (): { id: I2cDeviceGroup; label: string; types: I2cDeviceType[] }[] =>
  I2C_DEVICE_GROUPS.map((g) => ({ ...g, types: I2C_DEVICE_TYPES.filter((t) => t.group === g.id) })).filter((g) => g.types.length > 0)

export const deviceType = (id: string): I2cDeviceType | undefined => I2C_DEVICE_TYPES.find((t) => t.id === id)

const accessMask = (access: RegisterAccess): number => (access === 'rw' ? 0xff : access === 'ro' ? 0x00 : access & 0xff)

/** Per-byte write mask for the I2C master, built from the register list. */
export function buildWriteMask(type: I2cDeviceType): Uint8Array {
  const mask = new Uint8Array(type.memSize).fill(accessMask(type.defaultAccess))
  for (const r of type.registers) {
    if (r.offset < 0 || r.offset + r.size > type.memSize) throw new Error(`${type.name}: register ${r.name} is outside of the device memory`)
    mask.fill(accessMask(r.access), r.offset, r.offset + r.size)
  }
  return mask
}

/** Memory contents after power-on, built from the register reset values. */
export function buildResetImage(type: I2cDeviceType): Uint8Array {
  const mem = new Uint8Array(type.memSize)
  for (const r of type.registers) {
    if (r.offset < 0 || r.offset + r.size > type.memSize) throw new Error(`${type.name}: register ${r.name} is outside of the device memory`)
    if (r.reset) mem.set(r.reset.slice(0, r.size), r.offset)
  }
  return mem
}

/** Runs of bytes that differ from `fill`, so only those have to be sent to the bridge. */
export function nonDefaultRuns(data: Uint8Array, fill: number, maxRun: number): { offset: number; bytes: Uint8Array }[] {
  const runs: { offset: number; bytes: Uint8Array }[] = []
  let i = 0
  while (i < data.length) {
    if (data[i] === fill) {
      i++
      continue
    }
    let end = i
    // A short gap is cheaper to send than a new frame.
    for (let j = i; j < data.length && j - i < maxRun; j++) {
      if (data[j] !== fill) end = j + 1
      else if (j - end >= 8) break
    }
    runs.push({ offset: i, bytes: data.slice(i, end) })
    i = end
  }
  return runs
}

export const defaultParams = (type: I2cDeviceType): Record<string, number> => Object.fromEntries((type.params ?? []).map((p) => [p.key, p.initial]))

/** The conditions of a device with missing or out-of-range values replaced. */
export function deviceParams(type: I2cDeviceType, device: I2cDeviceConfig): Record<string, number> {
  const out = defaultParams(type)
  for (const p of type.params ?? []) {
    const value = device.params?.[p.key]
    if (typeof value === 'number' && Number.isFinite(value)) out[p.key] = Math.min(p.max, Math.max(p.min, value))
  }
  return out
}

/** The conditions of a device at a moment in time: the set values, or what their functions give then. */
export function deviceParamsAt(type: I2cDeviceType, device: I2cDeviceConfig, timeMs: number): Record<string, number> {
  const out = deviceParams(type, device)
  for (const p of type.params ?? []) {
    const g = paramGenerator(p, device)
    if (!g) continue
    const value = (g.min + g.max) / 2 + ((g.max - g.min) / 2) * Math.sin((2 * Math.PI * timeMs) / (g.periodS * 1000))
    out[p.key] = Math.min(p.max, Math.max(p.min, value))
  }
  return out
}

/** The conditions of a 1-Wire device at a moment in time: the set values, or what their functions give then. */
export const oneWireParamsAt = (type: OneWireType, device: OneWireDeviceConfig, timeMs: number): Record<string, number> =>
  deviceParamsAt({ params: type.params } as I2cDeviceType, { params: device.params, generators: device.generators } as I2cDeviceConfig, timeMs)

let nextDeviceId = 1
export function newI2cDevice(type: I2cDeviceType, taken: number[]): I2cDeviceConfig {
  const address = type.addresses.find((a) => !taken.includes(a)) ?? type.addresses[0]
  return { id: `${Date.now().toString(36)}-${nextDeviceId++}`, type: type.id, address, online: true, timing: { ...type.timing }, params: defaultParams(type), faults: structuredClone(NO_FAULTS) }
}

export const hexAddress = (address: number): string => `0x${address.toString(16).toUpperCase().padStart(2, '0')}`

/** Problems that would make the bridge refuse the device list. */
export function validateDevices(devices: I2cDeviceConfig[]): string | null {
  const seen = new Set<number>()
  for (const d of devices) {
    if (!deviceType(d.type)) return `Unknown device type ${d.type}`
    if (!Number.isInteger(d.address) || d.address < 0x08 || d.address > 0x77) return `${hexAddress(d.address)} is not a usable 7-bit I2C address (0x08-0x77)`
    if (seen.has(d.address)) return `Two devices share the address ${hexAddress(d.address)}`
    seen.add(d.address)
    const master = deviceType(d.type)?.oneWire
    const problem = master ? validateOneWire(d.oneWire ?? [], master.channels, master.maxDevices) : d.oneWire?.length ? `${deviceType(d.type)!.name} is not a 1-Wire master` : null
    if (problem) return `${hexAddress(d.address)}: ${problem}`
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// simulator service (main process <-> renderer)
// ---------------------------------------------------------------------------------------------------------------

export interface I2cSimSettings {
  /** Serial port of the ESP32, or TCP for the PC simulator of the bridge. */
  link: FcLinkConfig
  trace: boolean
  /**
   * The bridge only listens: it answers for none of the devices and never touches the bus, so that the real
   * devices on it can be watched talking to the flight controller. Bridge firmware 0.10 and newer.
   */
  listenOnly: boolean
}

export interface I2cDeviceStatus extends BridgeDeviceStats {
  id: string
}

export interface I2cSimStatus {
  running: boolean
  link: 'off' | 'connecting' | 'open' | 'reconnecting'
  /** Configured and simulating. False while the link is up but the bridge has not answered yet. */
  ready: boolean
  error: string | null
  bridge: BridgeInfo | null
  bus: Omit<BridgeStats, 'devices'> | null
  devices: I2cDeviceStatus[]
  /** The line hold of the bridge. Null while it is not known, and with firmware older than 0.14. */
  hold: BridgeHold | null
}

export const idleI2cStatus: I2cSimStatus = { running: false, link: 'off', ready: false, error: null, bridge: null, bus: null, devices: [], hold: null }

/** Consistent copy of the whole memory of one device. */
export interface I2cMemorySnapshot {
  id: string
  address: number
  seq: number
  data: Uint8Array
}

export type { I2cTraceRecord }
