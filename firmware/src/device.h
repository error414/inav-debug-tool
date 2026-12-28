// A simulated I2C device: its memory, its timing and the model that turns bus bytes into memory changes.
#pragma once
#include <atomic>
#include <stddef.h>
#include <stdint.h>
#include "hal.h"

namespace bridge {

enum DeviceKind : uint8_t {
  KIND_REGMAP = 0,   // register pointer + memory, like most sensors and EEPROMs
  KIND_SSD1306 = 1,  // OLED controller: command interpreter + display RAM
  KIND_PCF8574 = 2,  // 8-bit quasi-bidirectional I/O expander: no registers, one port
  KIND_SAMPLE = 3,   // sensor without registers: every read returns the latest sample from its first byte
  KIND_SH1106 = 4,   // OLED controller with 132 columns of display RAM behind a 128 column panel (firmware 0.11)
  KIND_SH1107 = 5,   // OLED controller for 128x128 panels (firmware 0.11)
  KIND_DS2482 = 6,   // I2C to 1-Wire bridge DS2482-100 / DS2482-800 with the 1-Wire devices behind it (firmware 0.19)
  KIND_COUNT
};

enum : uint8_t {
  DEV_FLAG_AUTO_INCREMENT = 0x01,
  /**
   * Register map only: a write is a list of (register address, value) pairs and does not auto-increment,
   * the way Bosch sensors (BMP280, BME280, ...) take multi-byte writes. Needs a 1-byte register address.
   */
  DEV_FLAG_WRITE_PAIRS = 0x02,
};

constexpr uint32_t MAX_MEM = 4096;
constexpr uint32_t MAX_DEVICES = 16;

// SSD1306 memory image: display RAM (8 pages x 128 segments), the controller state, and the command bytes the
// controller did not know (firmware 0.6): the index the next one goes to, then a ring of the latest ones.
constexpr uint32_t SSD1306_RAM = 1024;
constexpr uint32_t SSD1306_STATE = 1024;
constexpr uint32_t SSD1306_UNKNOWN = 1056;
constexpr uint32_t SSD1306_UNKNOWN_MAX = 32;  // power of two
constexpr uint32_t SSD1306_MEM = SSD1306_UNKNOWN + 1 + SSD1306_UNKNOWN_MAX;

// SH1106 and SH1107 (firmware 0.11) keep the same three parts, behind a display RAM of their own size: the SH1106 has
// 8 pages x 132 segments, of which a 128 column panel shows the segments 2..129, the SH1107 16 pages x 128 segments.
// Both use the state bytes below; S_CHARGE_PUMP holds the argument of their DC-DC control command (0xAD).
constexpr uint32_t OLED_TAIL = 32 + 1 + SSD1306_UNKNOWN_MAX;  // controller state and unknown commands
constexpr uint32_t SH1106_COLS = 132;
constexpr uint32_t SH1106_RAM = 8 * SH1106_COLS;
constexpr uint32_t SH1106_MEM = SH1106_RAM + OLED_TAIL;
constexpr uint32_t SH1107_PAGES = 16;
constexpr uint32_t SH1107_RAM = SH1107_PAGES * 128;
constexpr uint32_t SH1107_MEM = SH1107_RAM + OLED_TAIL;
// The low nibble of the status byte, by which drivers (ss_oled, INAV) tell the controllers apart.
constexpr uint8_t SH1106_STATUS_ID = 0x08;
constexpr uint8_t SH1107_STATUS_ID = 0x07;

constexpr bool isOled(uint8_t kind) { return kind == KIND_SSD1306 || kind == KIND_SH1106 || kind == KIND_SH1107; }
/** Size of the memory image of a display controller. */
constexpr uint32_t oledMemSize(uint8_t kind) { return kind == KIND_SH1106 ? SH1106_MEM : kind == KIND_SH1107 ? SH1107_MEM : SSD1306_MEM; }

enum Ssd1306State : uint8_t {
  S_DISPLAY_ON = 0,
  S_CONTRAST,
  S_INVERT,
  S_ENTIRE_ON,
  S_ADDR_MODE,
  S_COL_START,
  S_COL_END,
  S_PAGE_START,
  S_PAGE_END,
  S_COL,
  S_PAGE,
  S_START_LINE,
  S_SEG_REMAP,
  S_COM_SCAN_DEC,
  S_MULTIPLEX,
  S_OFFSET,
  S_CLOCK_DIV,
  S_PRECHARGE,
  S_COM_PINS,
  S_VCOMH,
  S_CHARGE_PUMP,
  S_SCROLL,
  S_UNKNOWN_CMDS,
  S_LAST_CMD,
  S_CMD_COUNT = 24,   // u32
  S_DATA_COUNT = 28,  // u32
};

// PCF8574 memory image. A pin is low when the master wrote 0 to it or when something outside pulls it low;
// a pin written 1 is only weakly pulled up, which is how the part does inputs.
constexpr uint32_t PCF8574_LATCH = 0;   // last byte the master wrote; 0xFF after power-on
constexpr uint32_t PCF8574_INPUTS = 1;  // levels forced from outside (set by the PC): 0 = pulled low, 1 = left alone
constexpr uint32_t PCF8574_MEM = 2;

// Sample device memory image. This is how digital-output pressure sensors talk (TE MS4525DO, Honeywell HSC / SSC /
// ABP): no register address, every read starts at the first byte of the latest sample, and a sample that was
// already fetched comes with a "stale" status until the sensor has made a new one.
constexpr uint32_t SAMPLE_STALE_MASK = 0;  // ORed into the first byte of a read while the sample is stale
constexpr uint32_t SAMPLE_PERIOD = 2;      // u16, microseconds between two samples of the sensor; 0 = never stale
constexpr uint32_t SAMPLE_DATA = 4;        // the sample, set by the PC; reads past its end return 0xFF

// DS2482 memory image (firmware 0.19): the registers of the bridge chip, the state of its 1-Wire lines and the
// 1-Wire devices on them. The PC describes the devices (which line, ROM code, what a temperature conversion is going
// to give); the I2C core does the 1-Wire protocol slot by slot, because the master asks for the result of every
// command within microseconds, and a ROM search depends bit by bit on the answer before.
//
// A 1-Wire device here is a thermometer with a scratchpad, the way the DS18B20, DS18S20, DS1822 and their
// relatives work: ROM commands (search, alarm search, read, match, skip), Convert T, read / write / copy / recall
// scratchpad, read power supply. What makes one of them a DS18B20 (family code, resolution, conversion time, the
// bytes of the scratchpad) is in its record and is the PC's business.
constexpr uint32_t OW_STATUS = 0;      // status register; 1WB and LL are brought up to date when it is read
constexpr uint32_t OW_READ_DATA = 1;   // read data register
constexpr uint32_t OW_CONFIG = 2;      // configuration register, the low nibble
constexpr uint32_t OW_CHANNEL = 3;     // selected 1-Wire line, 0-7
constexpr uint32_t OW_POINTER = 4;     // read pointer: 0 status, 1 read data, 2 channel selection, 3 configuration
constexpr uint32_t OW_CHANNELS = 5;    // set by the PC: 1 (DS2482-100) or 8 (DS2482-800)
constexpr uint32_t OW_SLAVES = 6;      // set by the PC: number of records in use
constexpr uint32_t OW_SHORTED = 7;     // set by the PC: bit n = line n is shorted to ground
constexpr uint32_t OW_RESETS = 8;      // u32, 1-Wire resets
constexpr uint32_t OW_SLOTS = 12;      // u32, 1-Wire time slots
constexpr uint32_t OW_LAST_ROM = 16;   // the last ROM command and the last function command any device got
constexpr uint32_t OW_LAST_FN = 17;
constexpr uint32_t OW_SPU_ACTIVE = 18; // the strong pullup is on (it ends with the next 1-Wire command)
// One 1-Wire line: where the devices on it are in the protocol.
constexpr uint32_t OW_BUS = 32;
constexpr uint32_t OW_BUS_SIZE = 8;
enum : uint8_t { OWB_PHASE = 0, OWB_POS = 1, OWB_SHIFT = 2, OWB_CMD = 3, OWB_STEP = 4, OWB_SEL = 6 /* u16: devices still addressed */ };
enum : uint8_t {
  OWP_IDLE = 0,    // no reset yet: nobody listens
  OWP_ROM_CMD,     // after a reset: 8 bits of ROM command
  OWP_SEARCH,      // search ROM: per bit of the ROM code two read slots and one write slot (OWB_STEP)
  OWP_READ_ROM,    // 64 read slots
  OWP_MATCH,       // 64 write slots
  OWP_FN_CMD,      // 8 bits of function command
  OWP_FN_READ,     // read scratchpad: 9 bytes, then ones
  OWP_FN_WRITE,    // write scratchpad
  OWP_FN_STATUS,   // read slots answer "busy" (0) or "done" (1), or the power supply
  OWP_DEAD,        // a command nobody knows, or nobody addressed: the line stays high until the next reset
};
// One 1-Wire device.
constexpr uint32_t OW_SLAVE = 96;
constexpr uint32_t OW_SLAVE_SIZE = 40;
constexpr uint32_t OW_MAX_SLAVES = 16;
constexpr uint32_t DS2482_MEM = OW_SLAVE + OW_MAX_SLAVES * OW_SLAVE_SIZE;
enum : uint8_t {
  OWS_FLAGS = 0,       // PC: bit 0 on the line, bit 1 parasite powered
  OWS_CHANNEL = 1,     // PC: the line it is on
  OWS_ROM = 2,         // PC: 8 bytes, family code first, CRC last
  OWS_PAD = 10,        // scratchpad, 9 bytes; the last one is the CRC, worked out when the scratchpad is read
  OWS_EEPROM = 19,     // 3 bytes: what copy scratchpad stores and recall brings back (TH, TL, configuration)
  OWS_NEXT = 22,       // PC: bytes 0, 1, 6 and 7 of the scratchpad after the next conversion
  OWS_WRITE_LEN = 26,  // PC: bytes write scratchpad takes, 0-3; they go to the scratchpad from byte 2 on
  OWS_CFG_MASK = 27,   // PC: the third of them keeps only these bits ...
  OWS_CFG_FIXED = 28,  // PC: ... and always has these
  OWS_TEMP_SHIFT = 29, // PC: the temperature word shifted right by this is what TH and TL are compared with
  OWS_STATE = 30,      // core: bit 0 converting, bit 1 alarm flag, bit 2 copying to the EEPROM
  OWS_EEPROM_MS = 31,  // PC: time copy scratchpad takes, ms
  OWS_CONV_US = 32,    // PC: u32, time a conversion takes
  OWS_CONVERSIONS = 36,  // core: u16, conversions done
};
enum : uint8_t { OWS_FLAG_PRESENT = 1, OWS_FLAG_PARASITE = 2 };
enum : uint8_t { OWS_CONVERTING = 1, OWS_ALARM = 2, OWS_COPYING = 4 };
enum : uint8_t { OW_ST_1WB = 0x01, OW_ST_PPD = 0x02, OW_ST_SD = 0x04, OW_ST_LL = 0x08, OW_ST_RST = 0x10, OW_ST_SBR = 0x20, OW_ST_TSB = 0x40, OW_ST_DIR = 0x80 };
enum : uint8_t { OW_CFG_APU = 0x01, OW_CFG_SPU = 0x04, OW_CFG_1WS = 0x08 };
// 1-Wire timing of the DS2482, typical values of the datasheet, in tenths of a microsecond: a time slot, and a reset
// (tRSTL + tRSTH), at standard and at overdrive speed.
constexpr uint32_t OW_SLOT_STD = 693, OW_SLOT_OVD = 105, OW_RESET_STD = 11840, OW_RESET_OVD = 1460;

/** Registers of the bridge chip after power-on or a device reset. */
inline void ds2482Reset(uint8_t* mem) {
  for (uint32_t i = 0; i < DS2482_MEM; i++) mem[i] = 0;
  mem[OW_STATUS] = OW_ST_RST | OW_ST_LL;
  mem[OW_CHANNELS] = 1;
}

// Register map only: things a sensor does on its own, described by the PC and carried out by the I2C core.

/** Reading any register in first..last clears the bits `mask` of register `target` (status bits cleared by a read). */
struct ReadClear {
  uint16_t first, last, target;
  uint8_t mask;
};
constexpr uint32_t MAX_READ_CLEAR = 4;
struct ReadClearSet {
  uint8_t count = 0;
  ReadClear rules[MAX_READ_CLEAR] = {};
};

/**
 * Writing a register clears bits elsewhere: when a write of the master leaves (mem[reg] & mask) != 0, the bits
 * targetMask of register target are cleared (a command register that acknowledges an interrupt).
 */
struct WriteClear {
  uint16_t reg, target;
  uint8_t mask, targetMask;
};
constexpr uint32_t MAX_WRITE_CLEAR = 4;
struct WriteClearSet {
  uint8_t count = 0;
  WriteClear rules[MAX_WRITE_CLEAR] = {};
};

/**
 * Register pages: the value of register `reg` selects which 256 registers the 8-bit register address means, so
 * register r of page n is mem[n * 256 + r]. The page register itself is the same on every page (mem[reg]). The
 * register pointer wraps inside the page. Rules (read-clear, write-clear, measurement) name memory indexes, so
 * they can sit on any page.
 */
struct Paging {
  bool enabled = false;
  uint8_t reg = 0;
};

/**
 * Registers of more than one byte behind a one-byte register address (firmware 0.9), like the 16-bit registers of
 * an LM75: with a width above 1 register r is mem[r * width ...]. The bytes of one transfer walk through that
 * register and start over at its first byte; the register pointer itself stays, and every transaction starts at the
 * first byte again. Needs the auto-increment flag and excludes register pages.
 */
constexpr uint32_t MAX_REG_WIDTH = 16;

/**
 * A measurement the master starts by writing a register. When a write leaves (mem[trigReg] & trigMask) == trigValue,
 * the device works for `delay`; then, in one piece: `copyLen` bytes go from copySrc to copyDst (the result the PC
 * keeps ready), the bits clearMask of clearReg are cleared (mode back to idle) and the bits setMask of setReg are
 * set (data ready), the latter only when condMask is 0 or (mem[condReg] & condMask) is not.
 * If the trigger value is gone by then, nothing happens.
 * With `clearAtStart` (firmware 0.8) the clearMask bits are cleared by the write that starts the measurement instead:
 * a start bit that only tells the master the command was taken. Such a measurement cannot be called off.
 * With `repeat` (firmware 0.13) the next measurement starts when one ends, `delay` later, for as long as the trigger
 * value stays: a sensor in a continuous mode. `overMask` are bits of setReg that are set together with setMask when
 * the result before was not taken, i.e. the setMask bits were all still set, or more than one measurement was due
 * (data overrun). Both are worked out before the copy, so the copy may run over setReg and bring flags of its own.
 * A device that is offline goes on measuring (firmware 0.17; before, going offline or online dropped the measurement
 * and left the registers as they were). When a device goes online, a repeating measurement whose trigger value is
 * in the register and that is not running is started.
 * The same goes for a rule that arrives while its trigger value is in the register already (firmware 0.18), repeating
 * or not: the measurement starts with the rule. Before, such a rule waited for a write of the master that never came.
 */
constexpr uint32_t MAX_MEASURE_COPY = 16;
struct Measure {
  bool enabled = false;
  bool clearAtStart = false;
  bool repeat = false;
  uint8_t trigMask = 0, trigValue = 0, clearMask = 0, setMask = 0, condMask = 0, copyLen = 0, overMask = 0;
  uint16_t trigReg = 0, clearReg = 0, setReg = 0, condReg = 0, copyDst = 0, copySrc = 0;
  uint64_t delay = 0;  // HAL ticks
};

/** Faults the device shows on purpose, set by the PC. */
enum FaultType : uint8_t {
  FAULT_NO_ANSWER = 0,  // the address is not acknowledged, as if the device were not there for one transaction
  FAULT_COUNT
};
struct Faults {
  /**
   * FAULT_NO_ANSWER, as a threshold for a random number below 2^31: 0 never, 2^31 always. The protocol side
   * turns "count out of" into it, so the I2C core gets by with one comparison.
   */
  uint32_t noAnswerBelow = 0;
};

/** Everything in HAL ticks, converted by the protocol side. */
struct Timing {
  uint32_t addrStretch;   // SCL held low before the address is acknowledged
  uint32_t writeStretch;  // SCL held low before every written byte is acknowledged
  uint32_t readStretch;   // SCL held low before every byte the device sends
  uint32_t sdaDelay;      // SCL falling edge -> SDA change (ACK and data bits)
  uint64_t busyAfterWrite;  // after a write the address is not acknowledged for this long
  uint64_t powerOn;         // time between "online" and the first acknowledged address
};

struct Device {
  uint8_t addr = 0;
  uint8_t kind = KIND_REGMAP;
  uint8_t regAddrBytes = 1;
  uint8_t flags = DEV_FLAG_AUTO_INCREMENT;
  uint32_t memSize = 0;
  uint8_t* mem = nullptr;
  /** Per byte: bits the I2C master may change. */
  uint8_t* wmask = nullptr;
  Timing timing = {};
  ReadClearSet readClear;
  WriteClearSet writeClear;
  Paging paging;
  uint8_t regWidth = 1;
  Measure measure;
  Faults faults;

  /**
   * Sequence lock of `mem`. Odd while the I2C core is changing the memory, incremented again when it is done,
   * so the UART core can copy the memory without ever stopping the bus and still detect a torn copy.
   */
  std::atomic<uint32_t> seq{0};

  // ---- owned by the I2C core ----
  bool online = false;
  bool busy = false;
  uint64_t onlineAt = 0;
  uint64_t busyUntil = 0;
  uint32_t ptr = 0;
  uint32_t sub = 0;        // register map with wide registers: byte of the register the transfer is at
  bool stale = false;      // sample device: the read in progress returns a sample that was fetched before
  uint64_t freshAt = 0;    // sample device: when the next sample is there
  bool measPending = false;  // a measurement is running and ends at measAt
  uint64_t measAt = 0;
  // Display controllers: where the controller state is in `mem` (= size of the display RAM) and the size of that RAM
  uint16_t oledState = SSD1306_STATE;
  uint8_t oledCols = 128;
  uint8_t oledPages = 8;  // a power of two
  // Display controller parser; a command and its arguments may arrive in separate transactions
  uint8_t ctrl = 0;
  uint8_t cmd = 0;
  uint8_t argsLeft = 0;
  uint8_t argIdx = 0;
  uint8_t args[6] = {};
  // DS2482: the time of the byte in hand, until when 1WB is set, and until when each 1-Wire device is busy with a
  // conversion or with its EEPROM. `cmd` is the command that waits for its parameter (argsLeft).
  uint64_t owNow = 0;
  uint64_t owBusyUntil = 0;
  uint64_t owEnd[OW_MAX_SLAVES] = {};

  // ---- statistics, written by the I2C core, read (racily, they are only counters) by the UART core ----
  volatile uint32_t transactions = 0;
  volatile uint32_t bytesWritten = 0;
  volatile uint32_t bytesRead = 0;
  volatile uint32_t busyNacks = 0;
  volatile uint32_t faultNacks = 0;  // addresses not acknowledged because of a simulated fault
  volatile uint32_t measOverlaps = 0;  // writes that asked for a measurement while one was running (firmware 0.19)
};

// ---------------------------------------------------------------------------------------------------------------
// SSD1306
// ---------------------------------------------------------------------------------------------------------------

/** Power-on reset values from the datasheet. */
inline void ssd1306Reset(uint8_t* mem) {
  for (uint32_t i = 0; i < SSD1306_MEM; i++) mem[i] = 0;
  uint8_t* st = mem + SSD1306_STATE;
  st[S_CONTRAST] = 0x7F;
  st[S_ADDR_MODE] = 2;
  st[S_COL_END] = 127;
  st[S_PAGE_END] = 7;
  st[S_MULTIPLEX] = 63;
  st[S_CLOCK_DIV] = 0x80;
  st[S_PRECHARGE] = 0x22;
  st[S_COM_PINS] = 0x12;
  st[S_VCOMH] = 0x20;
  st[S_CHARGE_PUMP] = 0x10;
}

/** Power-on reset values of an SH1106 or SH1107 from the datasheets. */
inline void sh110xReset(uint8_t* mem, uint8_t kind) {
  const bool sh1107 = kind == KIND_SH1107;
  for (uint32_t i = 0; i < oledMemSize(kind); i++) mem[i] = 0;
  uint8_t* st = mem + (sh1107 ? SH1107_RAM : SH1106_RAM);
  st[S_CONTRAST] = 0x80;
  st[S_ADDR_MODE] = 2;  // page addressing
  st[S_COL_END] = sh1107 ? 127 : SH1106_COLS - 1;
  st[S_PAGE_END] = sh1107 ? SH1107_PAGES - 1 : 7;
  st[S_MULTIPLEX] = sh1107 ? 127 : 63;
  st[S_CLOCK_DIV] = 0x50;
  st[S_PRECHARGE] = 0x22;
  st[S_COM_PINS] = 0x12;
  st[S_VCOMH] = 0x35;
  st[S_CHARGE_PUMP] = sh1107 ? 0x81 : 0x8B;
}

enum : uint8_t { SSD_CTRL_EXPECT = 0, SSD_CTRL_CMD = 1, SSD_CTRL_DATA = 2, SSD_CTRL_SINGLE = 4 };

ENGINE_INLINE void ssdCount(uint8_t* p) {
  if (++p[0] == 0 && ++p[1] == 0 && ++p[2] == 0) ++p[3];
}

/** Number of argument bytes that follow a command byte. */
ENGINE_INLINE uint8_t ssd1306ArgCount(uint8_t c) {
  if (c == 0x20 || c == 0x23 || c == 0x81 || c == 0x8D || c == 0xA8 || c == 0xD3 || c == 0xD5 || c == 0xD6 || c == 0xD9 || c == 0xDA || c == 0xDB) return 1;
  if (c == 0x21 || c == 0x22 || c == 0xA3) return 2;
  if (c == 0x29 || c == 0x2A) return 5;
  if (c == 0x26 || c == 0x27) return 6;
  return 0;
}

/** A command byte the controller does not know: counted and kept in the ring behind the state. */
ENGINE_INLINE void oledUnknown(uint8_t* st, uint8_t c) {
  uint8_t* log = st + (SSD1306_UNKNOWN - SSD1306_STATE);
  log[1 + log[0]] = c;
  log[0] = (log[0] + 1) & (SSD1306_UNKNOWN_MAX - 1);
  if (st[S_UNKNOWN_CMDS] != 0xFF) st[S_UNKNOWN_CMDS]++;
}

ENGINE_INLINE void ssd1306Exec(uint8_t* st, uint8_t c, const uint8_t* a) {
  if (c <= 0x0F) st[S_COL] = (st[S_COL] & 0x70) | (c & 0x0F);
  else if (c <= 0x1F) st[S_COL] = (st[S_COL] & 0x0F) | ((c & 0x07) << 4);
  else if (c == 0x20) st[S_ADDR_MODE] = a[0] & 3;
  else if (c == 0x21) {
    st[S_COL_START] = a[0] & 127;
    st[S_COL_END] = a[1] & 127;
    st[S_COL] = st[S_COL_START];
  } else if (c == 0x22) {
    st[S_PAGE_START] = a[0] & 7;
    st[S_PAGE_END] = a[1] & 7;
    st[S_PAGE] = st[S_PAGE_START];
  } else if (c == 0x2E) st[S_SCROLL] = 0;
  else if (c == 0x2F) st[S_SCROLL] = 1;
  else if (c >= 0x40 && c <= 0x7F) st[S_START_LINE] = c & 63;
  else if (c == 0x81) st[S_CONTRAST] = a[0];
  else if (c == 0x8D) st[S_CHARGE_PUMP] = a[0];
  else if (c == 0xA0 || c == 0xA1) st[S_SEG_REMAP] = c & 1;
  else if (c == 0xA4 || c == 0xA5) st[S_ENTIRE_ON] = c & 1;
  else if (c == 0xA6 || c == 0xA7) st[S_INVERT] = c & 1;
  else if (c == 0xA8) st[S_MULTIPLEX] = a[0] & 63;
  else if (c == 0xAE || c == 0xAF) st[S_DISPLAY_ON] = c & 1;
  else if (c >= 0xB0 && c <= 0xB7) st[S_PAGE] = c & 7;
  else if (c == 0xC0 || c == 0xC8) st[S_COM_SCAN_DEC] = (c >> 3) & 1;
  else if (c == 0xD3) st[S_OFFSET] = a[0] & 63;
  else if (c == 0xD5) st[S_CLOCK_DIV] = a[0];
  else if (c == 0xD9) st[S_PRECHARGE] = a[0];
  else if (c == 0xDA) st[S_COM_PINS] = a[0];
  else if (c == 0xDB) st[S_VCOMH] = a[0];
  else if (c == 0xE3 || c == 0x23 || c == 0xD6 || c == 0xA3 || c == 0x26 || c == 0x27 || c == 0x29 || c == 0x2A) {
    // NOP, fade / zoom and scroll setup: accepted, not modelled
  } else oledUnknown(st, c);
}

/** SH1106 / SH1107: number of argument bytes that follow a command byte. */
ENGINE_INLINE uint8_t sh110xArgCount(uint8_t kind, uint8_t c) {
  if (c == 0x81 || c == 0xA8 || c == 0xAD || c == 0xD3 || c == 0xD5 || c == 0xD9 || c == 0xDB) return 1;
  return c == (kind == KIND_SH1107 ? 0xDC : 0xDA) ? 1 : 0;
}

ENGINE_INLINE void sh110xExec(const Device* d, uint8_t* st, uint8_t c, const uint8_t* a) {
  const bool sh1107 = d->kind == KIND_SH1107;
  const uint8_t lines = sh1107 ? 127 : 63;
  if (c <= 0x1F) {
    // The two halves of the column address come as two commands. Half an address may name a column that does not
    // exist; it is kept as it is, so that the other half completes it, and only data is kept inside the RAM.
    st[S_COL] = c <= 0x0F ? (st[S_COL] & 0xF0) | c : (st[S_COL] & 0x0F) | ((c & (sh1107 ? 0x07 : 0x0F)) << 4);
  } else if (sh1107 && (c == 0x20 || c == 0x21)) st[S_ADDR_MODE] = c == 0x21 ? 1 : 2;  // vertical / page
  else if (!sh1107 && c >= 0x40 && c <= 0x7F) st[S_START_LINE] = c & 63;
  else if (c == 0x81) st[S_CONTRAST] = a[0];
  else if (c == 0xA0 || c == 0xA1) st[S_SEG_REMAP] = c & 1;
  else if (c == 0xA4 || c == 0xA5) st[S_ENTIRE_ON] = c & 1;
  else if (c == 0xA6 || c == 0xA7) st[S_INVERT] = c & 1;
  else if (c == 0xA8) st[S_MULTIPLEX] = a[0] & lines;
  else if (c == 0xAD) st[S_CHARGE_PUMP] = a[0];
  else if (c == 0xAE || c == 0xAF) st[S_DISPLAY_ON] = c & 1;
  else if (c >= 0xB0 && c <= (sh1107 ? 0xBF : 0xB7)) st[S_PAGE] = c & (d->oledPages - 1);
  else if (c >= 0xC0 && c <= 0xCF) st[S_COM_SCAN_DEC] = (c >> 3) & 1;
  else if (c == 0xD3) st[S_OFFSET] = a[0] & lines;
  else if (c == 0xD5) st[S_CLOCK_DIV] = a[0];
  else if (c == 0xD9) st[S_PRECHARGE] = a[0];
  else if (c == 0xDA) st[S_COM_PINS] = a[0];  // SH1106 only, see sh110xArgCount
  else if (c == 0xDB) st[S_VCOMH] = a[0];
  else if (c == 0xDC) st[S_START_LINE] = a[0] & 127;  // SH1107 only
  else if (c == 0xE3 || c == 0xE0 || c == 0xEE || (!sh1107 && c >= 0x30 && c <= 0x33)) {
    // NOP, read-modify-write and its end, pump voltage: accepted, not modelled
  } else oledUnknown(st, c);
}

/**
 * SH1106 / SH1107: one byte of display data. The column pointer stops at the last column instead of starting over,
 * and the page never changes by itself, except in the vertical mode of the SH1107, where the page moves on instead.
 */
ENGINE_INLINE void sh110xData(Device* d, uint8_t* st, uint8_t b) {
  const uint32_t cols = d->oledCols;
  uint8_t col = st[S_COL], page = st[S_PAGE] & (d->oledPages - 1);
  if (col >= cols) col = cols - 1;
  // Segment re-map affects where the data is stored, not how stored data is shown.
  d->mem[page * cols + (st[S_SEG_REMAP] ? cols - 1 - col : col)] = b;
  if (st[S_ADDR_MODE] == 1) page = (page + 1) & (d->oledPages - 1);
  else if (col + 1u < cols) col++;
  st[S_COL] = col;
  st[S_PAGE] = page;
}

/** One byte written to a display controller of any kind. */
ENGINE_INLINE void ssd1306Write(Device* d, uint8_t b) {
  uint8_t* st = d->mem + d->oledState;
  const bool sh = d->kind != KIND_SSD1306;
  if (d->ctrl == SSD_CTRL_EXPECT) {
    // Control byte: Co (bit 7) = only one byte follows, D/C# (bit 6) = display data.
    d->ctrl = ((b & 0x40) ? SSD_CTRL_DATA : SSD_CTRL_CMD) | ((b & 0x80) ? SSD_CTRL_SINGLE : 0);
    return;
  }
  const bool data = d->ctrl & SSD_CTRL_DATA;
  if (d->ctrl & SSD_CTRL_SINGLE) d->ctrl = SSD_CTRL_EXPECT;

  if (data && sh) {
    sh110xData(d, st, b);
    ssdCount(st + S_DATA_COUNT);
    return;
  }
  if (data) {
    uint8_t col = st[S_COL] & 127, page = st[S_PAGE] & 7;
    // Segment re-map affects where the data is stored, not how stored data is shown.
    d->mem[page * 128u + (st[S_SEG_REMAP] ? 127 - col : col)] = b;
    const uint8_t mode = st[S_ADDR_MODE];
    if (mode == 0) {  // horizontal
      if (col == st[S_COL_END]) {
        col = st[S_COL_START];
        page = page == st[S_PAGE_END] ? st[S_PAGE_START] : (page + 1) & 7;
      } else col = (col + 1) & 127;
    } else if (mode == 1) {  // vertical
      if (page == st[S_PAGE_END]) {
        page = st[S_PAGE_START];
        col = col == st[S_COL_END] ? st[S_COL_START] : (col + 1) & 127;
      } else page = (page + 1) & 7;
    } else {  // page
      col = (col + 1) & 127;
    }
    st[S_COL] = col;
    st[S_PAGE] = page;
    ssdCount(st + S_DATA_COUNT);
    return;
  }

  if (d->argsLeft) {
    d->args[d->argIdx++] = b;
    if (--d->argsLeft != 0) return;
    if (sh) sh110xExec(d, st, d->cmd, d->args);
    else ssd1306Exec(st, d->cmd, d->args);
    return;
  }
  ssdCount(st + S_CMD_COUNT);
  st[S_LAST_CMD] = b;
  const uint8_t n = sh ? sh110xArgCount(d->kind, b) : ssd1306ArgCount(b);
  if (n) {
    d->cmd = b;
    d->argsLeft = n;
    d->argIdx = 0;
  } else if (sh) sh110xExec(d, st, b, d->args);
  else ssd1306Exec(st, b, d->args);
}

// ---------------------------------------------------------------------------------------------------------------
// DS2482 and its 1-Wire lines
// ---------------------------------------------------------------------------------------------------------------

/** Dallas / Maxim CRC-8 (x^8 + x^5 + x^4 + 1), as in ROM codes and scratchpads. */
ENGINE_INLINE uint8_t owCrc8(const uint8_t* p, uint32_t n) {
  uint8_t crc = 0;
  for (uint32_t i = 0; i < n; i++) {
    uint8_t b = p[i];
    for (uint32_t k = 0; k < 8; k++) {
      const uint8_t mix = (crc ^ b) & 1;
      crc >>= 1;
      if (mix) crc ^= 0x8C;
      b >>= 1;
    }
  }
  return crc;
}

ENGINE_INLINE uint8_t* owSlave(Device* d, uint32_t i) { return d->mem + OW_SLAVE + i * OW_SLAVE_SIZE; }
ENGINE_INLINE uint32_t owSlaveCount(const Device* d) { return d->mem[OW_SLAVES] > OW_MAX_SLAVES ? OW_MAX_SLAVES : d->mem[OW_SLAVES]; }
ENGINE_INLINE uint8_t owRomBit(const uint8_t* s, uint32_t bit) { return (s[OWS_ROM + (bit >> 3)] >> (bit & 7)) & 1; }
ENGINE_INLINE void owCount(uint8_t* p) {
  if (++p[0] == 0 && ++p[1] == 0 && ++p[2] == 0) ++p[3];
}

/** What a conversion or an EEPROM write that is over leaves behind. Called before anything looks at the devices. */
ENGINE_INLINE void owService(Device* d) {
  const uint32_t n = owSlaveCount(d);
  hal::work(10 + 6 * n);
  for (uint32_t i = 0; i < n; i++) {
    uint8_t* s = owSlave(d, i);
    if (!(s[OWS_STATE] & (OWS_CONVERTING | OWS_COPYING)) || d->owNow < d->owEnd[i]) continue;
    if (s[OWS_STATE] & OWS_CONVERTING) {
      s[OWS_PAD] = s[OWS_NEXT];
      s[OWS_PAD + 1] = s[OWS_NEXT + 1];
      s[OWS_PAD + 6] = s[OWS_NEXT + 2];
      s[OWS_PAD + 7] = s[OWS_NEXT + 3];
      // The alarm flag: the temperature against the limits in the EEPROM, in the resolution of the limits.
      const int32_t t = (int16_t)(s[OWS_PAD] | (uint16_t)s[OWS_PAD + 1] << 8) >> (s[OWS_TEMP_SHIFT] & 15);
      const bool alarm = t > (int8_t)s[OWS_EEPROM] || t < (int8_t)s[OWS_EEPROM + 1];
      s[OWS_STATE] = alarm ? s[OWS_STATE] | OWS_ALARM : s[OWS_STATE] & (uint8_t)~OWS_ALARM;
      if (++s[OWS_CONVERSIONS] == 0) ++s[OWS_CONVERSIONS + 1];
    }
    s[OWS_STATE] &= (uint8_t)~(OWS_CONVERTING | OWS_COPYING);
  }
}

/** A byte the devices on a line have received in full: a ROM command, a function command or scratchpad data. */
ENGINE_INLINE void owByte(Device* d, uint8_t* bus, uint8_t b) {
  uint8_t* m = d->mem;
  const uint32_t n = owSlaveCount(d);
  uint32_t sel = bus[OWB_SEL] | (uint32_t)bus[OWB_SEL + 1] << 8;
  hal::work(30 + 20 * n);
  bus[OWB_POS] = 0;
  bus[OWB_SHIFT] = 0;
  if (bus[OWB_PHASE] == OWP_ROM_CMD) {
    m[OW_LAST_ROM] = b;
    bus[OWB_CMD] = b;
    bus[OWB_STEP] = 0;
    if (b == 0xF0) bus[OWB_PHASE] = OWP_SEARCH;
    else if (b == 0xEC) {
      // Alarm search: only the devices whose last conversion was outside their limits take part.
      for (uint32_t i = 0; i < n; i++)
        if (!(owSlave(d, i)[OWS_STATE] & OWS_ALARM)) sel &= ~(1u << i);
      bus[OWB_SEL] = (uint8_t)sel;
      bus[OWB_SEL + 1] = (uint8_t)(sel >> 8);
      bus[OWB_PHASE] = OWP_SEARCH;
    } else if (b == 0x33) bus[OWB_PHASE] = OWP_READ_ROM;
    else if (b == 0x55) bus[OWB_PHASE] = OWP_MATCH;
    else if (b == 0xCC) bus[OWB_PHASE] = sel ? OWP_FN_CMD : OWP_DEAD;
    else bus[OWB_PHASE] = OWP_DEAD;
    return;
  }
  if (bus[OWB_PHASE] == OWP_FN_CMD) {
    m[OW_LAST_FN] = b;
    bus[OWB_CMD] = b;
    bus[OWB_STEP] = 0;
    if (b == 0x44 || b == 0x48) {
      // Convert T, copy scratchpad: the device is busy for a while; read slots say for how long.
      for (uint32_t i = 0; i < n; i++) {
        if (!(sel >> i & 1)) continue;
        uint8_t* s = owSlave(d, i);
        uint64_t us;
        if (b == 0x44) {
          s[OWS_STATE] |= OWS_CONVERTING;
          us = s[OWS_CONV_US] | (uint32_t)s[OWS_CONV_US + 1] << 8 | (uint32_t)s[OWS_CONV_US + 2] << 16 | (uint32_t)s[OWS_CONV_US + 3] << 24;
        } else {
          for (uint32_t k = 0; k < 3 && k < s[OWS_WRITE_LEN]; k++) s[OWS_EEPROM + k] = s[OWS_PAD + 2 + k];
          s[OWS_STATE] |= OWS_COPYING;
          us = (uint32_t)s[OWS_EEPROM_MS] * 1000u;
        }
        const uint64_t end = d->owNow + us * hal::TICKS_PER_US;
        if (end > d->owEnd[i] || d->owEnd[i] <= d->owNow) d->owEnd[i] = end;
      }
      bus[OWB_PHASE] = OWP_FN_STATUS;
    } else if (b == 0xBE) {
      for (uint32_t i = 0; i < n; i++)
        if (sel >> i & 1) owSlave(d, i)[OWS_PAD + 8] = owCrc8(owSlave(d, i) + OWS_PAD, 8);
      bus[OWB_PHASE] = OWP_FN_READ;
    } else if (b == 0x4E) bus[OWB_PHASE] = OWP_FN_WRITE;
    else if (b == 0xB8) {
      for (uint32_t i = 0; i < n; i++) {
        if (!(sel >> i & 1)) continue;
        uint8_t* s = owSlave(d, i);
        for (uint32_t k = 0; k < 3 && k < s[OWS_WRITE_LEN]; k++) s[OWS_PAD + 2 + k] = s[OWS_EEPROM + k];
      }
      bus[OWB_PHASE] = OWP_FN_STATUS;
    } else if (b == 0xB4) bus[OWB_PHASE] = OWP_FN_STATUS;
    else bus[OWB_PHASE] = OWP_DEAD;
    return;
  }
  // Write scratchpad: TH, TL and, where the device has one, the configuration register.
  const uint32_t idx = bus[OWB_STEP];
  for (uint32_t i = 0; i < n; i++) {
    if (!(sel >> i & 1)) continue;
    uint8_t* s = owSlave(d, i);
    if (idx >= s[OWS_WRITE_LEN] || idx >= 3) continue;
    s[OWS_PAD + 2 + idx] = idx == 2 ? (uint8_t)((b & s[OWS_CFG_MASK]) | s[OWS_CFG_FIXED]) : b;
  }
  if (idx < 3) bus[OWB_STEP] = (uint8_t)(idx + 1);
}

/**
 * One time slot on the selected line. `w` is what the master sends: 0 is a write-zero slot, 1 a write-one slot,
 * which is also how it reads. Returns the level of the line at the sample point: 0 when the master or any device
 * pulls it low.
 */
ENGINE_INLINE uint8_t owSlot(Device* d, uint8_t w) {
  uint8_t* m = d->mem;
  const uint32_t chan = m[OW_CHANNEL] & 7;
  uint8_t* bus = m + OW_BUS + chan * OW_BUS_SIZE;
  const uint32_t n = owSlaveCount(d);
  hal::work(40 + 14 * n);
  owCount(m + OW_SLOTS);
  if (m[OW_SHORTED] >> chan & 1) return 0;
  uint32_t sel = bus[OWB_SEL] | (uint32_t)bus[OWB_SEL + 1] << 8;
  const uint8_t phase = bus[OWB_PHASE];
  const uint32_t pos = bus[OWB_POS];
  uint8_t out = w;
  if (phase == OWP_IDLE || phase == OWP_DEAD) return out;
  if (phase == OWP_ROM_CMD || phase == OWP_FN_CMD || phase == OWP_FN_WRITE) {
    bus[OWB_SHIFT] |= (uint8_t)(w << pos);
    if (pos < 7) bus[OWB_POS] = (uint8_t)(pos + 1);
    else owByte(d, bus, bus[OWB_SHIFT]);
    return out;
  }
  if (phase == OWP_SEARCH) {
    const uint32_t step = bus[OWB_STEP];
    if (step < 2) {
      // Every device still in the search sends the bit of its ROM code, then the complement of it.
      if (w)
        for (uint32_t i = 0; i < n; i++)
          if ((sel >> i & 1) && owRomBit(owSlave(d, i), pos) == step) out = 0;
      bus[OWB_STEP] = (uint8_t)(step + 1);
      return out;
    }
    // The direction the master takes: the devices with the other bit drop out.
    for (uint32_t i = 0; i < n; i++)
      if ((sel >> i & 1) && owRomBit(owSlave(d, i), pos) != w) sel &= ~(1u << i);
    bus[OWB_STEP] = 0;
  } else if (phase == OWP_MATCH) {
    for (uint32_t i = 0; i < n; i++)
      if ((sel >> i & 1) && owRomBit(owSlave(d, i), pos) != w) sel &= ~(1u << i);
  } else if (phase == OWP_READ_ROM) {
    // More than one device on the line: their codes are ANDed, as on the wire.
    if (w)
      for (uint32_t i = 0; i < n; i++)
        if ((sel >> i & 1) && !owRomBit(owSlave(d, i), pos)) out = 0;
  } else if (phase == OWP_FN_READ) {
    const uint32_t idx = bus[OWB_STEP];
    if (w && idx < 9)
      for (uint32_t i = 0; i < n; i++)
        if ((sel >> i & 1) && !(owSlave(d, i)[OWS_PAD + idx] >> pos & 1)) out = 0;
    if (pos < 7) bus[OWB_POS] = (uint8_t)(pos + 1);
    else {
      bus[OWB_POS] = 0;
      if (idx < 9) bus[OWB_STEP] = (uint8_t)(idx + 1);
    }
    return out;
  } else {
    // OWP_FN_STATUS. Read power supply: a parasite powered device answers 0. Otherwise: 0 while a device is busy;
    // one on parasite power cannot say so, it needs the line high to live on.
    if (w)
      for (uint32_t i = 0; i < n; i++) {
        if (!(sel >> i & 1)) continue;
        const uint8_t* s = owSlave(d, i);
        const bool parasite = s[OWS_FLAGS] & OWS_FLAG_PARASITE;
        if (bus[OWB_CMD] == 0xB4 ? parasite : (!parasite && (s[OWS_STATE] & (OWS_CONVERTING | OWS_COPYING)) && d->owNow < d->owEnd[i])) out = 0;
      }
    return out;
  }
  // Search, match and read ROM: 64 bits, then the devices left wait for a function command.
  bus[OWB_SEL] = (uint8_t)sel;
  bus[OWB_SEL + 1] = (uint8_t)(sel >> 8);
  if (pos < 63) bus[OWB_POS] = (uint8_t)(pos + 1);
  else {
    bus[OWB_POS] = 0;
    bus[OWB_SHIFT] = 0;
    bus[OWB_PHASE] = sel ? OWP_FN_CMD : OWP_DEAD;
  }
  return out;
}

/** Reset pulse on the selected line: every device on it starts over and answers with a presence pulse. */
ENGINE_INLINE void owResetPulse(Device* d) {
  uint8_t* m = d->mem;
  const uint32_t chan = m[OW_CHANNEL] & 7;
  uint8_t* bus = m + OW_BUS + chan * OW_BUS_SIZE;
  const uint32_t n = owSlaveCount(d);
  hal::work(40 + 8 * n);
  owCount(m + OW_RESETS);
  uint32_t sel = 0;
  const bool shorted = m[OW_SHORTED] >> chan & 1;
  if (!shorted)
    for (uint32_t i = 0; i < n; i++) {
      const uint8_t* s = owSlave(d, i);
      if ((s[OWS_FLAGS] & OWS_FLAG_PRESENT) && s[OWS_CHANNEL] == chan) sel |= 1u << i;
    }
  bus[OWB_PHASE] = shorted ? OWP_IDLE : OWP_ROM_CMD;
  bus[OWB_POS] = 0;
  bus[OWB_SHIFT] = 0;
  bus[OWB_STEP] = 0;
  bus[OWB_SEL] = (uint8_t)sel;
  bus[OWB_SEL + 1] = (uint8_t)(sel >> 8);
  m[OW_STATUS] = (m[OW_STATUS] & (uint8_t)~(OW_ST_PPD | OW_ST_SD)) | (shorted ? OW_ST_SD : sel ? OW_ST_PPD : 0);
}

/** 1WB is set for `tenths` tenths of a microsecond from now. */
ENGINE_INLINE void owBusy(Device* d, uint32_t tenths) { d->owBusyUntil = d->owNow + (uint64_t)tenths * hal::TICKS_PER_US / 10; }

/** A 1-Wire command begins: a strong pullup that is on ends with it, and the SPU bit goes back to 0. */
ENGINE_INLINE void owCommandBegins(Device* d) {
  uint8_t* m = d->mem;
  if (!m[OW_SPU_ACTIVE]) return;
  m[OW_SPU_ACTIVE] = 0;
  m[OW_CONFIG] &= (uint8_t)~OW_CFG_SPU;
}

/**
 * Whether the DS2482 acknowledges a byte of a write, decided before the acknowledge. The datasheet: a command code
 * that is not valid is not acknowledged; a 1-Wire command, write configuration and channel select are not while
 * 1WB is set, and then the command is ignored; a pointer code or a channel selection code that is not valid is not.
 */
ENGINE_INLINE bool ds2482Accepts(const Device* d, uint8_t b) {
  const uint8_t* m = d->mem;
  const bool eight = m[OW_CHANNELS] > 1;
  if (d->argsLeft) {
    // Pointer codes: status, read data, configuration, and channel selection where there is one.
    if (d->cmd == 0xE1) return b == 0xF0 || b == 0xE1 || b == 0xC3 || (eight && b == 0xD2);
    if (d->cmd == 0xC3) return (b & 0x0F) < 8 && (b >> 4) == (0x0F - (b & 0x0F));
    return true;
  }
  if (b == 0xF0 || b == 0xE1) return true;
  const bool busy = d->owNow < d->owBusyUntil;
  if (b == 0xD2 || b == 0xB4 || b == 0x87 || b == 0xA5 || b == 0x96 || b == 0x78) return !busy;
  if (b == 0xC3) return eight && !busy;
  return false;
}

/** One byte of a write the DS2482 has acknowledged. */
ENGINE_INLINE void ds2482Write(Device* d, uint8_t b) {
  uint8_t* m = d->mem;
  owService(d);
  const bool overdrive = m[OW_CONFIG] & OW_CFG_1WS;
  const uint32_t slot = overdrive ? OW_SLOT_OVD : OW_SLOT_STD;
  if (d->argsLeft) {
    d->argsLeft = 0;
    const uint8_t c = d->cmd;
    if (c == 0xE1) m[OW_POINTER] = b == 0xF0 ? 0 : b == 0xE1 ? 1 : b == 0xD2 ? 2 : 3;
    else if (c == 0xD2) {
      // Taken only when the upper nibble is the complement of the lower one. Bit 1 does not exist.
      if ((b >> 4) == ((~b) & 0x0F)) {
        m[OW_CONFIG] = b & (OW_CFG_APU | OW_CFG_SPU | OW_CFG_1WS);
        if (!(b & OW_CFG_SPU)) m[OW_SPU_ACTIVE] = 0;
        m[OW_STATUS] &= (uint8_t)~OW_ST_RST;
      }
      m[OW_POINTER] = 3;
    } else if (c == 0xC3) {
      m[OW_CHANNEL] = b & 7;
      m[OW_POINTER] = 2;
    } else if (c == 0x87) {
      owCommandBegins(d);
      const uint8_t r = owSlot(d, b >> 7);
      m[OW_STATUS] = (m[OW_STATUS] & (uint8_t)~OW_ST_SBR) | (r ? OW_ST_SBR : 0);
      if (m[OW_CONFIG] & OW_CFG_SPU) m[OW_SPU_ACTIVE] = 1;
      owBusy(d, slot);
      m[OW_POINTER] = 0;
    } else if (c == 0xA5) {
      owCommandBegins(d);
      for (uint32_t i = 0; i < 8; i++) owSlot(d, (b >> i) & 1);
      if (m[OW_CONFIG] & OW_CFG_SPU) m[OW_SPU_ACTIVE] = 1;
      owBusy(d, 8 * slot);
      m[OW_POINTER] = 0;
    } else if (c == 0x78) {
      // Two read slots and the write slot the answers ask for; with two zeros (devices on both branches) the
      // direction is the one the master gave.
      owCommandBegins(d);
      const uint8_t id = owSlot(d, 1), cmp = owSlot(d, 1);
      const uint8_t dir = (!id && !cmp) ? b >> 7 : id;
      owSlot(d, dir);
      m[OW_STATUS] = (m[OW_STATUS] & (uint8_t)~(OW_ST_SBR | OW_ST_TSB | OW_ST_DIR)) | (id ? OW_ST_SBR : 0) | (cmp ? OW_ST_TSB : 0) | (dir ? OW_ST_DIR : 0);
      owBusy(d, 3 * slot);
      m[OW_POINTER] = 0;
    }
    return;
  }
  if (b == 0xF0) {
    // Device reset: the registers of the bridge chip; the 1-Wire devices know nothing of it.
    m[OW_STATUS] = OW_ST_RST | OW_ST_LL;
    m[OW_CONFIG] = 0;
    m[OW_CHANNEL] = 0;
    m[OW_POINTER] = 0;
    m[OW_SPU_ACTIVE] = 0;
    d->owBusyUntil = 0;
  } else if (b == 0xB4) {
    owCommandBegins(d);
    owResetPulse(d);
    owBusy(d, overdrive ? OW_RESET_OVD : OW_RESET_STD);
    m[OW_POINTER] = 0;
  } else if (b == 0x96) {
    owCommandBegins(d);
    uint8_t v = 0;
    for (uint32_t i = 0; i < 8; i++) v |= (uint8_t)(owSlot(d, 1) << i);
    m[OW_READ_DATA] = v;
    owBusy(d, 8 * slot);
    m[OW_POINTER] = 0;
  } else {
    d->cmd = b;
    d->argsLeft = 1;
  }
}

/** The register the read pointer is at; the same one for every byte of a read. */
ENGINE_INLINE uint8_t ds2482Read(Device* d) {
  uint8_t* m = d->mem;
  owService(d);
  const uint8_t ptr = m[OW_POINTER];
  if (ptr == 1) return m[OW_READ_DATA];
  if (ptr == 2) return (uint8_t)(0xB8 - 7 * (m[OW_CHANNEL] & 7));
  if (ptr == 3) return m[OW_CONFIG];
  // Status: busy until the 1-Wire command is over; the level of the selected line, high unless it is shorted.
  uint8_t st = m[OW_STATUS] & (uint8_t)~(OW_ST_1WB | OW_ST_LL);
  if (d->owNow < d->owBusyUntil) st |= OW_ST_1WB;
  if (!(m[OW_SHORTED] >> (m[OW_CHANNEL] & 7) & 1)) st |= OW_ST_LL;
  m[OW_STATUS] = st;
  return st;
}

// ---------------------------------------------------------------------------------------------------------------
// Model dispatch used by the engine
// ---------------------------------------------------------------------------------------------------------------

ENGINE_INLINE void modelWriteBegin(Device* d) {
  d->ctrl = SSD_CTRL_EXPECT;
  d->sub = 0;
  if (d->kind == KIND_DS2482) d->argsLeft = 0;  // a parameter comes in the transaction of its command
}

/** True when byte `idx` of a write transaction is going to change `mem` (so the sequence lock must be taken). */
ENGINE_INLINE bool modelWriteTouchesMem(const Device* d, uint32_t idx) {
  if (d->kind == KIND_SAMPLE) return false;
  if (d->kind != KIND_REGMAP) return true;
  if (d->flags & DEV_FLAG_WRITE_PAIRS) return idx & 1;
  return idx >= d->regAddrBytes;
}

/** Register map: the memory index the register pointer stands for. */
ENGINE_INLINE uint32_t regmapIndex(const Device* d) {
  uint32_t p = d->ptr;
  if (d->regWidth > 1) p = p * d->regWidth + d->sub;
  else if (d->paging.enabled) {
    p &= 0xFF;
    if (p != d->paging.reg) p |= (uint32_t)d->mem[d->paging.reg] << 8;
  }
  if (p >= d->memSize) p %= d->memSize;
  return p;
}

/** Register map: the pointer moves on from memory index `p`. */
ENGINE_INLINE void regmapAdvance(Device* d, uint32_t p) {
  if (d->regWidth > 1) d->sub = d->sub + 1 >= d->regWidth ? 0 : d->sub + 1;
  else d->ptr = d->paging.enabled ? (d->ptr + 1) & 0xFF : p + 1;
}

/**
 * True while a measurement is really running: one was started, and it has not been called off by taking the
 * trigger value out of the register (`trigger` is that register as it is, or as it was before a write to it).
 */
ENGINE_INLINE bool measuring(const Device* d, uint8_t trigger) {
  const Measure& ms = d->measure;
  return d->measPending && (ms.clearAtStart || (trigger & ms.trigMask) == ms.trigValue);
}

/** Takes one byte of a write. True when it started a measurement (see Measure). */
ENGINE_INLINE bool modelWrite(Device* d, uint32_t idx, uint8_t b) {
  if (isOled(d->kind)) {
    ssd1306Write(d, b);
    return false;
  }
  if (d->kind == KIND_PCF8574) {
    // Every byte of a write goes straight to the port.
    d->mem[PCF8574_LATCH] = b;
    return false;
  }
  if (d->kind == KIND_SAMPLE) return false;  // nothing to write to; acknowledged and ignored
  if (d->kind == KIND_DS2482) {
    ds2482Write(d, b);
    return false;
  }
  const bool pairs = d->flags & DEV_FLAG_WRITE_PAIRS;
  if (pairs ? !(idx & 1) : idx < d->regAddrBytes) {
    d->ptr = (pairs || idx == 0) ? b : (d->ptr << 8) | b;
    return false;
  }
  const uint32_t p = regmapIndex(d);
  const uint8_t m = d->wmask[p];
  const uint8_t before = d->mem[p];
  d->mem[p] = (before & ~m) | (b & m);
  if (!pairs && (d->flags & DEV_FLAG_AUTO_INCREMENT)) regmapAdvance(d, p);
  for (uint32_t i = 0; i < d->writeClear.count; i++) {
    const WriteClear& w = d->writeClear.rules[i];
    if (p == w.reg && (d->mem[p] & w.mask)) d->mem[w.target] &= (uint8_t)~w.targetMask;
  }
  const Measure& ms = d->measure;
  // A driver that does not wait: the trigger register is written, with something else than "stop" in the trigger
  // bits, while a single measurement is running. Counted for the PC; what the write does is not changed by it.
  if (ms.enabled && !ms.repeat && p == ms.trigReg && (d->mem[p] & ms.trigMask) && measuring(d, before)) d->measOverlaps = d->measOverlaps + 1;
  if (!ms.enabled || p != ms.trigReg || (d->mem[p] & ms.trigMask) != ms.trigValue) return false;
  if (ms.clearAtStart) d->mem[ms.clearReg] &= (uint8_t)~ms.clearMask;
  return true;
}

/** True when the next byte the master reads is going to change `mem` (so the sequence lock must be taken). */
ENGINE_INLINE bool modelReadTouchesMem(const Device* d) {
  if (d->kind == KIND_DS2482) return true;  // conversions that ended, 1WB and LL in the status
  if (d->kind != KIND_REGMAP || !d->readClear.count) return false;
  const uint32_t p = regmapIndex(d);
  for (uint32_t i = 0; i < d->readClear.count; i++) {
    const ReadClear& r = d->readClear.rules[i];
    if (p >= r.first && p <= r.last && (d->mem[r.target] & r.mask)) return true;
  }
  return false;
}

/** The start of a read transaction. */
ENGINE_INLINE void modelReadBegin(Device* d, uint64_t now) {
  d->sub = 0;
  if (d->kind != KIND_SAMPLE) return;
  d->ptr = 0;
  d->stale = (d->mem[SAMPLE_PERIOD] | d->mem[SAMPLE_PERIOD + 1]) && now < d->freshAt;
}

/** The end of a read transaction in which the master took `bytes` bytes. */
ENGINE_INLINE void modelReadEnd(Device* d, uint64_t now, uint32_t bytes) {
  if (d->kind != KIND_SAMPLE || !bytes) return;
  const uint32_t periodUs = d->mem[SAMPLE_PERIOD] | (uint32_t)d->mem[SAMPLE_PERIOD + 1] << 8;
  // A stale sample stays stale until the sensor is done with the one it is working on.
  if (!d->stale) d->freshAt = now + (uint64_t)periodUs * hal::TICKS_PER_US;
}

ENGINE_INLINE uint8_t modelRead(Device* d) {
  if (isOled(d->kind)) {
    // Status: bit 6 = display off; the SH1106 and SH1107 identify themselves in the low nibble.
    const uint8_t id = d->kind == KIND_SH1106 ? SH1106_STATUS_ID : d->kind == KIND_SH1107 ? SH1107_STATUS_ID : 0;
    return (d->mem[d->oledState + S_DISPLAY_ON] ? 0x00 : 0x40) | id;
  }
  if (d->kind == KIND_PCF8574) return d->mem[PCF8574_LATCH] & d->mem[PCF8574_INPUTS];  // the pins, sampled for every byte
  if (d->kind == KIND_DS2482) return ds2482Read(d);
  if (d->kind == KIND_SAMPLE) {
    const uint32_t i = d->ptr++;
    if (SAMPLE_DATA + i >= d->memSize) return 0xFF;
    return d->mem[SAMPLE_DATA + i] | (i == 0 && d->stale ? d->mem[SAMPLE_STALE_MASK] : 0);
  }
  const uint32_t p = regmapIndex(d);
  if (d->flags & DEV_FLAG_AUTO_INCREMENT) regmapAdvance(d, p);
  // The master gets the value from before the read: a status register that clears itself still shows its bits once.
  const uint8_t v = d->mem[p];
  for (uint32_t i = 0; i < d->readClear.count; i++) {
    const ReadClear& r = d->readClear.rules[i];
    if (p >= r.first && p <= r.last) d->mem[r.target] &= (uint8_t)~r.mask;
  }
  return v;
}

}  // namespace bridge
