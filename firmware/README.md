# I2C bridge firmware

An ESP32 that pretends to be I2C devices for a flight controller. The app describes the devices over USB, the ESP32
answers on the I2C bus on its own.

```
INAV Debug Tool  ──USB / UART──►  ESP32 (this firmware)  ──I2C──►  flight controller (I2C master)
```

## Hardware

Any ESP32 dev board with the classic dual-core ESP32 (ESP32-WROOM / DevKitC / NodeMCU-32S).

| ESP32 | Flight controller |
| --- | --- |
| GPIO 21 | SDA |
| GPIO 22 | SCL |
| GND | GND |

Both sides are 3.3 V. The flight controller has the bus pull-ups; the weak internal pull-ups of the ESP32 are on as well
(`BRIDGE_INTERNAL_PULLUPS`). Pins and the UART speed are set in `platformio.ini`; SDA and SCL must be GPIO 0-31.
Do not power the ESP32 from the flight controller and from USB at the same time.

## Build

```
pio run -e esp32dev -t upload    # build and flash
pio run -e hosttest -t exec      # tests on the PC: the real engine against a simulated bus and I2C master
pio run -e sim                   # PC build of the bridge, see "Without hardware"
```

## How it works

Why an ESP32 and not an ESP8266: the ESP8266 has one core, so the UART and the bus would fight for it, and an
interrupt-driven software slave on it is not dependable at 400 kHz. The ESP32 has two cores, so one of them can do
nothing but watch the bus.

- **Core 1** runs `Engine::run()` with interrupts disabled and never leaves it. It polls SCL and SDA in a tight loop
  from RAM (bit-banged slave, no I2C peripheral), so it decides about every ACK, every bit and every clock stretch,
  and the configured delays are exact. It answers for any number of 7-bit addresses.
- **Core 0** runs FreeRTOS and the UART protocol. WiFi and Bluetooth are never started.

The I2C core is the only one that writes device memory, and it never waits for the other core:

- **PC writes** (`MEM_WRITE`) go into a one-slot mailbox. The I2C core applies them only while the bus is idle, i.e.
  between a STOP and the next START, so the flight controller never reads a value that is half written.
  One write of up to 64 bytes is applied in one piece.
- **PC reads** (`MEM_READ`) use a sequence lock: the I2C core makes the device's sequence number odd before the first
  byte of a transaction changes the memory and even again at its end. The UART core copies the memory and repeats the
  copy if the number changed or is odd, so the PC never gets a mix of two states, and the bus is never held up for it.
- The bus trace goes through a single-producer single-consumer ring; when the UART is too slow, entries are dropped
  and counted, the bus is never slowed down.

Nothing on the I2C core runs in an interrupt or on a timer: whatever the bridge does by itself (a measurement that
ends, a write of the PC) is done by that same loop. While the bus is idle it therefore does only short pieces
between two samples of the lines, a few dozen instructions each (firmware 0.16): a START it does not see in time
cannot be made up for, since the master raises the clock for the first address bit as little as 1.9 µs later
(400 kHz). Work that takes longer waits for a place where the bridge holds the clock, the acknowledge of an
address it answers.

A transaction is everything from START to STOP. Unknown addresses are not acknowledged. If the bus stalls in the
middle of a transaction (flight controller reset), the bridge releases both lines after a few hundred milliseconds.
A line hold (see "Line hold") is not a transaction and has no such limit.

### Listening to real devices

A transaction that is not for a device of the bridge is still followed (firmware 0.10): the bridge leaves both lines
alone and reads along, so the trace has the bytes and acknowledges the master and a real device on the same bus
exchanged. Such a START entry carries the flag "acknowledged by another device".

With `LISTEN` on, the bridge does that for every address, those of its own devices included: it acknowledges nothing
and never drives a line, a passive sniffer. Wire it in parallel to the bus of the flight controller and its real
sensor (SDA, SCL, GND) and the trace is a reference for the virtual device: what the driver sends and what the real
part answers. The devices of the bridge stay configured and keep their memory; they are back on the bus when
`LISTEN` is switched off, so unplug the real part first if it has the address of one of them.

The trace has the bytes, not the timing inside a transaction: clock stretching and the busy time of the real part
are for a logic analyser. If the real part holds SCL low for longer than the stall timeout, the rest of that
transaction is lost.

### Device kinds

| Kind | Behaviour |
| --- | --- |
| 0 register map | Like most sensors and EEPROMs: a write starts with 0, 1 or 2 register-address bytes (MSB first), the rest is data; a read returns data from the register pointer; the pointer auto-increments and wraps at the end of the memory. Every byte has a write mask: the master can change only the bits set in it (`0xFF` read/write, `0x00` read-only). With flag bit 1 a write is a list of (register address, value) pairs without auto-increment, as Bosch sensors such as the BMP280 expect (firmware 0.2). |
| 1 SSD1306 | Interprets control bytes and commands, keeps the 128×64 display RAM. Memory image: 1024 bytes of display RAM (page × 128 + segment), then 32 bytes of controller state (`Ssd1306State` in `src/device.h`), then (firmware 0.6) the command bytes it did not know: one byte with the ring index the next one goes to and a ring of the latest 32. A read returns the status byte. Scrolling is accepted but not simulated. |
| 4 SH1106 | Like the SSD1306, with the commands of the SH1106: 8 pages × 132 columns of display RAM (a 128 column panel shows columns 2-129), page addressing only, the column pointer stops at the last column, DC-DC control (0xAD) instead of the charge pump command. Memory image: 1056 bytes of display RAM (page × 132 + segment), then the same 32 bytes of state and the unknown commands. The status byte has 8 in its low nibble. Firmware 0.11. |
| 5 SH1107 | Like the SH1106 with 16 pages × 128 columns for 128×128 panels: page address 0xB0-0xBF, page (0x20) and vertical (0x21) addressing, start line as a two byte command (0xDC), multiplex ratio and offset up to 128. Memory image: 2048 bytes of display RAM (page × 128 + segment), then state and unknown commands. The status byte has 7 in its low nibble. Firmware 0.11. |
| 6 DS2482 | DS2482-100 / DS2482-800 I2C to 1-Wire bridge with the 1-Wire devices on its lines (firmware 0.19). The commands of the part (0xF0 device reset, 0xE1 set read pointer, 0xD2 write configuration, 0xC3 channel select, 0xB4 1-Wire reset, 0x87 single bit, 0xA5 write byte, 0x96 read byte, 0x78 triplet) are worked out under the acknowledge of their last byte; a read returns the register the pointer selects, the same for every byte. Not acknowledged: an unknown command or pointer code, an invalid channel code, channel select on a one-line part, and a 1-Wire command, write configuration or channel select while 1WB is set. 1WB lasts 1184 µs for a reset and 69.3 µs per time slot (146 and 10.5 µs at overdrive speed). The 1-Wire side is simulated slot by slot for thermometers with a scratchpad: ROM commands 0xF0, 0xEC, 0x33, 0x55, 0xCC, function commands 0x44, 0xBE, 0x4E, 0x48, 0xB8, 0xB4; the end of a conversion is applied at the next access. Memory image (736 bytes, `device.h`): status, read data, configuration, channel, read pointer; from the PC: byte 5 number of lines (1 or 8), 6 number of device records, 7 mask of shorted lines; counters of resets (u32 at 8) and time slots (u32 at 12), last ROM and function command (16, 17); per-line state from 32; from 96 sixteen records of 40 bytes, one per 1-Wire device: flags (1 present, 2 parasite), line, ROM code (8), scratchpad (9), EEPROM (3), bytes 0, 1, 6, 7 of the scratchpad after the next conversion, length of write scratchpad, mask and fixed bits of the configuration register, shift from the temperature word to whole degrees, state (1 converting, 2 alarm, 4 copying), copy time in ms, conversion time in µs (u32), conversions (u16). The PC writes the records and the first three of its bytes; everything chip specific (family code, resolution, times) is in the record, so a new thermometer type needs no new firmware. `memSize` of DEV_ADD is ignored. |
| 2 PCF8574 | 8-bit quasi-bidirectional port without registers. Every written byte sets the output latch, every read byte returns the pins. Memory image: byte 0 output latch (0xFF after power-on), byte 1 levels forced from outside (written by the PC; 0 = pulled low, 0xFF initially). Pins = latch AND outside levels. INT is not simulated. |
| 3 sample | A sensor without registers (TE MS4525DO, Honeywell HSC / SSC / ABP): every read starts at the first byte of the latest sample; bytes past its end read 0xFF; writes are acknowledged and ignored. Memory image: byte 0 stale mask, bytes 2-3 sample period in µs (u16, 0 = never stale), sample from byte 4. A read that follows another one sooner than the sample period gets the stale mask ORed into its first byte. Firmware 0.4. |

A register map can also do things a sensor does on its own, at the right moment and without the PC:

- **Read to clear** (`DEV_READ_CLEAR`, up to 4 rules): reading any register in `first..last` clears the bits `mask`
  of register `target`. The byte being read is sent as it was before, so a status register that clears itself still
  shows its bits once. Example: reading the data of an IST8310 clears DRDY.
- **Write to clear** (`DEV_WRITE_CLEAR`, up to 4 rules, firmware 0.7): when a write of the master leaves
  `(reg & mask) != 0`, the bits `targetMask` of register `target` are cleared. Example: writing 0x01 to
  SYSTEM_INTERRUPT_CLEAR of a VL53L0X takes its interrupt status back.
- **Register pages** (`DEV_PAGING`, firmware 0.7): the value of one register selects which 256 registers the 8-bit
  register address means, so register `r` of page `n` is memory `n × 256 + r` (a page past the end of the memory
  wraps round). The page register itself is the same register on every page, and the register pointer wraps inside
  the page. Write masks and the rules of this list go by memory index, so they tell the pages apart. Example: 0xFF of
  a VL53L0X.
- **Wide registers** (`DEV_REG_WIDTH`, firmware 0.9): every register address stands for `width` bytes, register
  `r` is memory `r × width` onwards. The bytes of one transfer walk through that register and start over at its
  first byte; the pointer itself does not move and every transaction starts at the first byte. Example: the 16-bit
  registers of an LM75. Needs auto-increment, excludes register pages and write pairs.
- **Measurement** (`DEV_MEASURE`, one per device): when a write of the master leaves `(trigReg & trigMask) ==
  trigValue`, the device "measures" for `delayUs`. Then, in one piece, `copyLen` bytes go from `copySrc` to `copyDst`
  (the result, which the PC keeps ready in memory the master does not use), the bits `clearMask` of `clearReg` are
  cleared (mode back to idle) and the bits `setMask` of `setReg` are set (data ready; only if `condMask` is 0 or
  `condReg & condMask` is not). If the trigger value is gone by then, nothing happens. With flag bit 0 (firmware 0.8)
  the `clearMask` bits are cleared by the starting write itself instead – a start bit that only confirms the command,
  as on a VL53L0X – and the measurement cannot be called off. With flag bit 1 (firmware 0.13) the measurement
  repeats: when one ends the next one starts, `delayUs` later, for as long as the trigger value stays – a sensor in a
  continuous mode, such as a QMC5883L. An overrun mask can be given with it: bits of `setReg` that are set as well
  when the result before was not taken, i.e. the `setMask` bits were still set or more than one measurement was due.
  That is decided before the copy, so the copy may run over `setReg` and bring flags of its own. The end is exact for the
  master: a transaction addressed to the device after the delay always sees the result. For the PC it shows within
  about 50 µs while the bus is idle. The end is carried out in short steps between two samples of the bus, with the
  memory of the device locked for the PC meanwhile; a transaction that begins in the middle of it finds it finished
  under the acknowledge of the first address the bridge answers (firmware 0.16).

**Offline and online** (`DEV_ONLINE`): an offline device is off the bus, not off the supply. Its address is not
acknowledged (the bridge follows the transaction as one of another device); memory, write mask, rules, timing,
register pointer and the state of a display controller stay, and the PC reads and writes the memory as before. A
busy time after a write is over. A measurement goes on while the device is offline (firmware 0.17): a single one
ends when it is due, a repeating one keeps its rhythm, sets data ready and, with an overrun mask, the overrun bits.
Going online restarts the power-on delay; and a repeating measurement whose trigger value is in the register but
which is not running – the PC wrote the register, or the rule came after the value – is started then, so the
registers of a device on the bus never say "continuous" in vain. A rule that arrives while its trigger value is
in the register (`DEV_MEASURE`, firmware 0.18) starts the measurement too, single or repeating, unless one is
running: a sensor with several continuous modes (IST8308) gets the rule for a mode when the PC has seen the mode. Up to firmware 0.16 `DEV_ONLINE` dropped the
measurement in both directions and kept the registers: only a new write of the trigger register by the master
restarted it, and a master that does not set the sensor up again (INAV with a VL53L1X after an unplug) polled a
data-ready bit that never came. There is no power cycle; `DEV_REMOVE` and `DEV_ADD` give a zeroed device.

### Timing

Per device, changeable at any time:

| Field | Meaning |
| --- | --- |
| `addrStretchUs` | SCL held low before the address is acknowledged |
| `writeStretchUs` | SCL held low before each written byte is acknowledged |
| `readStretchUs` | SCL held low before each byte the device sends |
| `busyAfterWriteUs` | after a write the address is not acknowledged for this long (EEPROM write cycle, conversion time) |
| `powerOnUs` | time between "online" and the first acknowledged address |
| `sdaDelayNs` | SCL falling edge → SDA change, on top of the reaction time of the bridge |

Delays up to 10 s, SDA delay up to 100 µs.

Since firmware 0.15 the bridge also holds SCL low by itself, with all stretches at 0, while it does its own work
around an acknowledge and before the first bit of a byte it sends (a measurement that ends, rules, the trace). The
master cannot clock a bit before the bridge is ready for it; normally that is shorter than the low time of the clock
and not visible. Before, a bridge that was late sent a read one bit late: the master got a wrong byte, the bridge
took the STOP for an acknowledge and sent one more byte, and the master counted a bus error (seen with a QMC5883L
in continuous mode on an STM32H7, a few times in 20 s).

### Faults

Things a device does wrong on purpose, to see how the flight controller copes (`DEV_FAULT`, firmware 0.5). Every fault
has a rate, `count` out of `of`: each time it could happen the I2C core rolls the dice, so it happens at random with
that probability, not every n-th time. `0` out of anything switches it off, `of` out of `of` makes it permanent.

| Fault | What happens |
| --- | --- |
| 0 no answer | The address is not acknowledged, as if the device were not there for this transaction (the dice are rolled for every START that addresses the device, repeated ones too). The memory is not touched. Counted per device, apart from busy NACKs and from addresses nobody is behind. |

### Line hold

A fault of the bus rather than of a device (`HOLD`, firmware 0.14): the bridge pulls SDA, SCL or both low while no
transaction is running, the way a device that hangs does. Open drain as everywhere: a line is pulled low or let
go, never driven high.

- **When it begins.** The I2C core takes the request in its idle loop, at a moment both lines are high, so always
  between two transactions: at once on an idle bus (the response already says "active"), after the STOP of the
  transaction in flight otherwise (the response says "waiting", `HOLD` without arguments or the trace tells when
  it began). With a device address it begins after the next transaction in which the bridge answered for that
  device (where a transaction addresses several devices with repeated STARTs: the last one it answered for). A hold in the middle of a transaction, after a given byte, is **not** implemented.
- **How long.** 1 ms to 10 s, or until `HOLD` with one zero byte. The stall timeout of a transaction does not
  apply. `RESET` and `LISTEN` on let go as well.
- **During it** the I2C core does not follow the bus: nothing is acknowledged, and neither the edge it made itself
  nor what the master does to get the bus back (clock pulses by hand, START attempts, a peripheral reset) is taken
  for a transaction. It counts the falling edges of SCL and of SDA; a line the bridge holds itself cannot show what
  the master does with it, so with SDA held only the SCL pulses are seen (a START cannot exist on such a bus: what
  a master attempts shows as one more clock pulse) and with SCL held only the SDA edges (a START attempt is one of
  them). The devices live on meanwhile: measurements end, the PC reads and writes memory and changes settings.
- **After it** both lines are released and the bus counts as idle once it has been seen idle. For the first 100 µs or so
  of quiet after that only a real START (SDA falling under a high clock) opens a transaction; a clock that falls
  with SDA high – the master still clocking the bus free, or the rest of a byte it began against a held clock –
  is ignored instead of being taken for an address. The first real transaction is answered.
- **Trace**: one entry where the hold begins and one where it ends, each with its time.

Not simulated: a line stuck in the middle of a byte (a slave that hangs while it sends a 0), and anything that
needs a line driven high.

### Limits, and what has not been measured

The logic is tested on the PC (`hosttest`) at 100, 400 and 800 kHz with a simulated master, including clock
stretching, busy times, faults, measurements (single and repeating), read-to-clear, write-to-clear, register pages and wide registers, listening to another device on the bus, recovery from an abandoned transaction and the atomicity of
both directions, measurements that end under an unbroken stream of display writes, and line holds (on an idle bus, asked for during a transaction, until released, with the master clocking the bus by hand, released in the middle of a byte). The firmware
builds for the ESP32 and the whole engine is linked into RAM.

On real hardware it has run against one master so far, INAV 10 on a MATEKH743 ranging with a simulated VL53L0X.
That showed what the simulated bus cannot: time. Up to firmware 0.11 the bridge worked out what a received byte
meant (memory, measurement, trace) before it acknowledged it, and now and then that took longer than the low time
of the clock. The flight controller counted about 40 I2C errors in 30 s, most of them at the write that starts a
ranging, and reported the sensor as failed for a moment each time. Since firmware 0.12 the acknowledge comes first
and the work is done under the ninth clock (`ackBegin` / `ackEnd` in `src/engine.cpp`); the same setup then ran
without a single error. A byte the bridge sends is likewise put on the line before the byte before it is traced.

The same master with an SSD1306 (the INAV dashboard, an unbroken stream of short writes), a BMP280 and a QMC5883L
at 400 kHz counted about 5 I2C errors a second up to firmware 0.15, and the bus trace showed pairs of unanswered
reads from 0x78 and 0x7F between the display writes. With the bus hardly ever idle the measurements of the two
sensors came due together, the idle loop ended both in one go (about 370 instructions in the ESP32 build, some
2.5 µs) and returned to the bus after the first clock edge of an address: it took the first address bit for the
START and read `0x78` (0x3C, write) one bit late as `0xF1`, an address nobody has; the flight controller then
clocked the bus free, which the bridge read as `0xFF`. With one of the two sensors alone, or at 100 kHz, the loop
was back in time. Since firmware 0.16 the idle loop does one short step between two samples (see "How it works").
The PC build knows nothing about the speed of the ESP32, so the engine tells it how many instructions each of
those pieces is (`hal::work()`, counted in the disassembly, at an assumed 1.5 CPU cycles each) and the test
`testBusyBus` checks two things under such a stream with a master whose START is as short as the bus speed allows:
every address is read as sent and acknowledged, and the engine is never away from an idle bus for more than 1 µs
(0.5 µs now, 2.5 µs before; with the engine of firmware 0.15 addresses are lost in that test at 400 and 800 kHz
and none at 100 kHz, as on the hardware). The instruction counts are real, the time they take is an estimate: **not yet confirmed on hardware**.

**Still not measured**: the reaction time of the polling loop (expected around 0.1-0.2 µs per sample at 240 MHz)
and with it the highest bus speed, for which a logic analyser is needed. Treat 800 kHz as an experiment.

## UART protocol

Default 921600 Bd, 8N1 (`BRIDGE_BAUD`; the app must use the same). The ESP32 UART itself works up to 5 Mbaud, the
limit is the USB-serial chip of the board: CP2102 about 1 Mbaud, CH340 2 Mbaud, CP2102N 3 Mbaud.

```
A5 5A | cmd | seq | len u16 | payload | crc u16
```

Little-endian. CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) over `cmd` .. end of payload. A response has
`cmd | 0x80`, the `seq` of the request and a status byte in front of its data. Events have their own counter in `seq`.

| Cmd | Name | Request payload | Response data |
| --- | --- | --- | --- |
| 0x01 | HELLO | – | protocol u8, fw major u8, fw minor u8, chip u8 (0 PC, 1 ESP32), cpu MHz u16, SDA pin u8, SCL pin u8, max payload u16, max device memory u16, max devices u8, device kinds u8, baud u32, ticks per µs u32, max atomic write u16 |
| 0x02 | RESET | – | – (removes all devices, trace off, listening off) |
| 0x04 | GET_STATS | – | starts u32, unanswered addresses u32 (nobody on the bus acknowledged), stalled transactions u32, dropped trace entries u32, uptime ms u32, flags u8 (bit 0 trace on, bit 1 listen only), device count u8, then per device: addr u8, online u8, seq u32, transactions u32, bytes written u32, bytes read u32, busy NACKs u32, fault NACKs u32, measurement triggers while measuring u32, measuring u8 (31 bytes per device; 26 without the last two up to firmware 0.18, 22 before 0.5). The counter: writes of the trigger register of a single measurement rule (`DEV_MEASURE` without `repeat`) that leave something else than 0 in the trigger bits while a measurement started by the master is running and has not been called off; what such a write does is not changed by counting it. Measuring: such a measurement, or a repeating one, is running now |
| 0x05 | TRACE | on u8 | – |
| 0x06 | LISTEN | on u8 | – (on: nothing is acknowledged, no line is driven; answered once the bus is idle, so it holds from the next transaction on; firmware 0.10) |
| 0x07 | HOLD | nothing: only the state. One byte 0: release, or take back a hold that waits. Otherwise lines u8 (bit 0 SDA, bit 1 SCL), duration µs u32 (0 = until released, else 1000 – 10 000 000), optionally device address u8 (begin after the next transaction that device answers) | state u8 (0 idle, 1 waiting for an idle bus, 2 waiting for the device, 3 active), lines u8 of the hold that waits, runs or ran last, levels u8 (bit 0 SDA high, bit 1 SCL high; bit 7: not known), holds begun u32, then of the running or the last hold: time µs u32 (counted in steps of 256 ticks), falling edges of SCL u32, falling edges of SDA u32. Status 9 when a hold is already waiting or active, 2 while listening only. Firmware 0.14 |
| 0x10 | DEV_ADD | addr u8, kind u8, register address bytes u8, flags u8 (bit 0 auto-increment, bit 1 writes are register/value pairs), memory size u16, timing | memory size u16. The device starts offline, zeroed (SSD1306, SH1106, SH1107: datasheet reset state; their memory size is fixed), fully writable. |
| 0x11 | DEV_REMOVE | addr u8 | – |
| 0x12 | DEV_SET_TIMING | addr u8, timing | – |
| 0x13 | DEV_ONLINE | addr u8, online u8 | – (offline: the address is not acknowledged, the state stays and a measurement goes on, firmware 0.17; online restarts the power-on delay and starts a repeating measurement whose trigger value is set; see "Offline and online") |
| 0x14 | DEV_READ_CLEAR | addr u8, then per rule: first u16, last u16, target u16, mask u8 (0-4 rules, replaces all) | – (register maps only, firmware 0.3) |
| 0x15 | DEV_MEASURE | addr u8 alone switches it off; else trigReg u16, trigMask u8, trigValue u8, delayUs u32, clearReg u16, clearMask u8, setReg u16, setMask u8, condReg u16, condMask u8, copyDst u16, copySrc u16, copyLen u8 (≤ 16), optionally flags u8 (bit 0: clear at the start, firmware 0.8; bit 1: repeat, needs delayUs > 0 and not bit 0, firmware 0.13), optionally after the flags overrun mask u8 (firmware 0.13) | – (register maps only, firmware 0.3; a measurement whose trigger value is in the register already starts with the rule, firmware 0.18) |
| 0x16 | DEV_FAULT | addr u8, fault u8 (0 no answer), count u16, of u16 (count ≤ of; count 0 = off) | – (firmware 0.5) |
| 0x17 | DEV_WRITE_CLEAR | addr u8, then per rule: reg u16, mask u8, target u16, target mask u8 (0-4 rules, replaces all) | – (register maps only, firmware 0.7) |
| 0x18 | DEV_PAGING | addr u8 alone switches it off; else page register u8 | – (register maps with a 1-byte register address and at least 256 bytes, firmware 0.7) |
| 0x19 | DEV_REG_WIDTH | addr u8, bytes per register address u8 (1-16; 1 = plain) | – (register maps with a 1-byte register address and auto-increment, firmware 0.9) |
| 0x20 | MEM_WRITE | addr u8, space u8 (0 memory, 1 write mask), offset u16, data (≤ 64 bytes) | seq u32 |
| 0x21 | MEM_READ | addr u8, space u8, offset u16, length u16, if-not-seq u32 (0xFFFFFFFF = always) | seq u32, data. Status NOT_MODIFIED (and only seq) when the memory still has generation if-not-seq. |
| 0x70 | EVT_TRACE (event) | | dropped u32, then entries u32 |

Timing = `addrStretchUs, writeStretchUs, readStretchUs, busyAfterWriteUs, powerOnUs, sdaDelayNs`, six u32.

Status: 0 OK, 1 unknown command, 2 bad argument, 3 no such device, 4 address taken, 5 no memory / slots,
6 bus did not go idle, 7 not modified, 8 out of range, 9 a line hold is already waiting or active.

Commands that change a device (`DEV_SET_TIMING`, `DEV_ONLINE`, `DEV_FAULT`, `MEM_WRITE`, …) are applied between two
transactions and answer status 6 when there was no such moment for 1.5 s – while a device stretches the clock for
longer than that. Ask again until the transaction is over; the app does.

Trace entry: `type << 24 | flags << 16 | data`; type 1 START (data = address byte with R/W, flag bit 0 = acknowledged,
flag bit 1 = by another device on the bus, not by the bridge; followed by one raw entry with the time in units of
256 ticks), 2 written byte (flag bit 0 = acknowledged by the device), 3 read byte (flag bit 0 = acknowledged
by the master), 4 STOP, 5 transaction abandoned, 6 line hold (data = lines, bit 0 SDA, bit 1 SCL; flag bit 0 set where
it begins, clear where it ends; followed by one raw entry with the time, like a START; firmware 0.14).

Typical session: `HELLO`, `RESET`, per device `DEV_ADD` → `MEM_WRITE` of the write mask and of the reset values →
(`DEV_PAGING`, `DEV_REG_WIDTH`, `DEV_READ_CLEAR`, `DEV_WRITE_CLEAR`, `DEV_MEASURE`, `DEV_FAULT`) → `DEV_ONLINE`, then `GET_STATS` periodically and `MEM_READ` of the devices whose `seq` changed.

## Without hardware

`pio run -e sim` builds the same engine and protocol code for the PC, with a simulated bus and a pretend flight
controller that looks for an OLED display (writing two columns further right when the status byte says SH1106) and keeps drawing on it, runs a light across a PCF8574 at 0x20 and takes
measurements from a BMP280 at 0x76, a BMP085 / BMP180 or a BMP388 at 0x77, an IST8310 or a MAG3110 (told apart by their ids; the MAG3110 runs in active mode at 80 Hz) at 0x0E, an MS4525DO at 0x28, a VL53L0X or VL53L1X at 0x29, an LM75 at 0x48, a GY-US42 sonar at 0x70, 1-Wire thermometers behind a DS2482 at 0x18 (device reset, configuration, a triplet search on every line the part has, then once a second the scratchpads and Convert T for all) and a TeraRanger Evo at 0x31 (who am I, then trigger and a read of three bytes), runs a QMC5883L at 0x0D in continuous mode and takes single measurements from an AK8963 (the compass of an MPU-9250) or, when the id says so, runs an IST8308 in continuous mode at 0x0C. Like a real driver its master does not start while a line of the bus is low, and when that lasts 10 ms the flight controller clocks the bus by hand (8 pulses, then a START and a STOP) and tries again, so a line hold can be tried without hardware. One device on that bus is not the bridge's: a "real" EEPROM at 0x50 the flight controller reads four bytes from, something to listen to. It speaks the UART protocol on stdin / stdout:

```
node firmware/host/tcp-bridge.mjs      # serves it on tcp://127.0.0.1:5770
```

In the app pick **TCP** in the I2C device simulator. The app's test suite (`npm test`) uses this build too when it exists.

## Files

| Path | Contents |
| --- | --- |
| `src/engine.*` | bit-banged I2C slave, mailbox, trace ring |
| `src/device.h` | device memory, timing, the device models |
| `src/bridge.*` | UART protocol |
| `src/hal.h` | pin and time access (ESP32 registers, or the simulation) |
| `src/main.cpp` | ESP32 start-up: pins, cores, watchdogs |
| `host/` | simulated bus and master, tests, PC build of the bridge |
