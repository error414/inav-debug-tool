# INAV Debug Tool

A desktop toolbox for debugging INAV. On startup you pick a mode:

- **MSP pass-through** – a sniffer / proxy between the flight controller (serial port / USB VCP, or TCP for SITL)
  and the configurator (TCP or UDP). It forwards all traffic and shows every MSP frame with its direction and decoded payload.
- **Debug log** – a standalone view of the firmware log (`MSP_DEBUGMSG`) with a single connection to the flight controller,
  an equivalent of `dbg-tool`.
- **Device simulator** – simulates a peripheral connected to the flight controller: an **ADS-B receiver** on a UART,
  or **I2C devices** (an SSD1306, SH1106 or SH1107 display, a PCF8574 I/O expander, a BMP280 barometer, an IST8310 or QMC5883L compass, an MS4525DO airspeed sensor, a VL53L0X laser rangefinder, an LM75 temperature sensor, a TeraRanger Evo rangefinder) through an ESP32 bridge.

```
INAV Configurator  ──TCP/UDP──►  MSP pass-through  ──COM port──►  Flight controller
                                   ADS-B simulator  ──COM port──►  Flight controller UART (MAVLink)
                                     I2C simulator  ──COM port──►  ESP32 bridge  ──I2C──►  Flight controller
```

## Running

```
npm install
npm run dev            # development mode with hot reload
npm run build          # production build into out/
npm start              # runs the production build
npm run dist           # release/win-unpacked/INAV Debug Tool.exe
npm run dist:installer # NSIS installer + portable exe
npm test               # unit tests of the parser, decoder and encoder
```

If `npm install` does not run the install scripts (the Electron binary is not downloaded), run
`node node_modules/electron/install.js` once.

## MSP pass-through

1. Pick the FC COM port and baud rate, and on the configurator side the protocol and port (default `tcp://127.0.0.1:5761`).
2. **Start**. In the configurator, connect to the shown address instead of a serial port.
3. The log shows the direction (`CFG → FC` / `CFG ← FC`), type (REQ/RES/ERR), MSP version, code, name and decoded payload.
   Right-click a row to hide the message, show only that message, resend it, or open it in the builder.
   The filter icon in the log toolbar opens a list of messages where you can tick which ones to hide (**Hide selected**)
   or which ones alone to show (**Show only selected**).
4. The **Builder** tab assembles a message from the definitions (fields, enums, bit masks, repeated groups, variants)
   and sends it to the FC or to the configurator. The FC's response to an injected message can be hidden from the configurator.

## ADS-B simulator

It behaves like an ADS-B receiver connected to a flight controller UART: once a second it sends a MAVLink `HEARTBEAT`
with `type = MAV_TYPE_ADSB` and an `ADSB_VEHICLE` message (#246) for every simulated aircraft. That is exactly what INAV
expects (`src/main/fc/fc_mavlink.c`, `src/main/io/adsb.c`).

On the FC side: set the port the simulator is connected to (via a USB-UART adapter) to **MAVLink** telemetry,
115200 Bd, the same as for a real receiver (see `docs/ADSB.md` in INAV).

1. Pick the serial port (or TCP for SITL) and the MAVLink version (v2, or v1 for `mavlink_version = 1`).
2. **Add** places an aircraft from the bundled data (made-up callsigns and ICAO addresses) in the middle of the map.
3. Click the map to draw the aircraft's route; points can be dragged, and deleted with the right button. Coordinates can also be edited by hand.
4. The form sets the callsign, ICAO, type, altitude, speed, squawk, end-of-route behaviour and message flags.
   *Fill from saved data* fills the form from a preset; your own settings can be saved as a preset.
5. **Start**. The aircraft fly along their routes and their positions are sent to the FC continuously. Edits take effect immediately.

If the FC transmits MAVLink telemetry on the same port, the map shows its position and the 64 km circle within which
INAV keeps aircraft. INAV remembers the 5 nearest aircraft and ignores messages without valid coordinates and altitude,
with ICAO 0, or with more than 10 s since last contact – the form warns about these.

Map tiles are downloaded from OpenStreetMap, so the map needs an internet connection; the simulation works without one.

## I2C device simulator

Virtual I2C devices for the flight controller. An ESP32 flashed with the firmware from [`firmware/`](firmware/README.md)
is wired to the I2C pads of the flight controller (SDA, SCL, GND) and to the PC over USB. The devices live in the ESP32:
it answers on the bus by itself, with the timing of the simulated part, and keeps their memory. The app tells it which
devices to be, mirrors their memory and can change it at any time.

1. Flash the bridge: `cd firmware && pio run -e esp32dev -t upload`.
2. Pick the serial port of the ESP32 (921600 Bd unless changed in `firmware/platformio.ini`).
3. **Add** a device, choose its address and, if needed, its timing: clock stretching, busy time after a write,
   power-on delay, SDA output delay. The defaults follow the datasheet of the part. Under **Faults** a device can be
   made to stay silent at random when addressed, a given number of times out of a given number (bridge firmware 0.5).
4. **Start**. The device appears on the bus; its switch unplugs it without removing it. Edits take effect immediately.

Reads and writes are atomic in both directions: a memory write from the app is applied between two bus transactions,
and the app always receives the device memory as it was between two transactions, never half of an update.

Use bridge firmware 0.16 or newer for a display together with sensors that measure on their own (BMP280, QMC5883L,
IST8310, VL53L0X) at 400 kHz: up to 0.15 the bridge now and then read the address of a display write one bit late
when two measurements ended at the same moment (unanswered reads from 0x78 and 0x7F in the **Bus** log, a few I2C
errors a second on the flight controller, a garbled picture). Nothing changes in the protocol or in what the
devices do; the details are in [`firmware/README.md`](firmware/README.md), "Limits, and what has not been measured".

**Listen only** (bridge firmware 0.10) turns the bridge into a passive sniffer: it answers for none of the devices
and never touches the bus. Wired in parallel to a real sensor on the flight controller's bus (SDA, SCL, GND), it shows
in the **Bus** log what the driver sends and what the real part answers – the reference to check a virtual device
against. Without it the bridge follows the transactions of other devices on the bus as well; the log marks them
"other device". Before switching it off, unplug a real device that shares its address with a simulated one.

**SSD1306**: the bridge interprets the display commands and keeps the display RAM; the app shows the picture the
module would show (segment re-map, COM scan direction, start line, offset, multiplex ratio, inversion, sleep) and the
state of the controller. On the INAV side the OLED is driven by the `DASHBOARD` feature, on targets built with it.

**SH1106, SH1107** (bridge firmware 0.11): the other two controllers the INAV display driver knows. INAV has one
driver for a 128×64 picture at 0x3C; it reads the status byte and takes the controller for an SH1106 when the low
nibble is 8, for an SH1107 when it is 7 or 15, and for an SSD1306 otherwise (SSD1309 is in its list but never
detected, it is driven as an SSD1306). The simulated controllers answer accordingly. The **SH1106** keeps 132 columns
of display RAM of which the panel shows columns 2-129, so INAV writes two columns further right; with the wrong
controller detected the picture would be shifted by two columns. The **SH1107** drives a 128×128 panel; INAV only
detects it and still draws 128×64 with a multiplex ratio of 64, so half of the panel stays dark. INAV initialises all
of them with the SSD1306 sequence, so the SH controllers list a few command bytes they do not know (0xD4, 0x80, 0x8D).

**PCF8574 / PCF8574T** (addresses 0x20-0x27): the app shows the eight pins – what the flight controller wrote, and
the resulting level it reads back. Each pin has a switch that pulls it low from outside, like a button or a sensor
output would; the flight controller sees it with its next read. The INT output is not simulated.

Every condition of a sensor (temperature, pressure, field, ...) is either **Constant** or follows a function. So far
there is **Sine**: the value swings between a minimum and a maximum once per period (0.5 s and slower). The app
computes the value about 25 times a second and keeps the sensor in the bridge up to date.

**BMP280** (addresses 0x76 / 0x77): set the temperature and pressure; the flight controller reads the matching raw
values and compensates them with the calibration data of the datasheet example, so it arrives at what you set. The
register map (chip id, calibration, `ctrl_meas`, `config`, data) lives in the bridge. A forced measurement (mode 01)
is timed by the bridge as well (firmware 0.3): after the typical measurement time of the datasheet for the configured
oversampling (5.5 ms at ×1 / ×1 up to 37.5 ms at ×16 / ×2) the result appears and the mode returns to sleep. The app
keeps that result ready and does the rest: normal mode follows the conditions, a skipped channel reads 0x80000, the
resolution follows the oversampling and the IIR setting, 0xB6 in the reset register restores the power-on values. The
six data bytes always change together. The app follows the flight controller with a delay of about 50 ms, which shows
in three places: a change of the oversampling changes the measurement time and the resolution from the next
measurement on, a channel skipped in forced mode holds a value for a moment before it reads 0x80000, and forced mode
10 (the second code for it) is measured by the app. Measurement noise, the `measuring` status bit and the smoothing of
the IIR filter are not simulated.

**IST8310** (addresses 0x0C-0x0F, 0x0E by default): set the magnetic field along the three sensor axes in µT. A
single measurement the flight controller starts (`CNTL1 = 1`) takes 5 ms; then the field appears in the data registers
at 0.3 µT/LSB, DRDY is set (when DREN allows it) and the sensor is back in stand-by. Reading a data register or STAT2
clears DRDY. All of that is timed and done by the bridge itself (firmware 0.3), so it does not depend on how fast the
app is; the app only keeps the next result ready and carries out the soft reset (SRST). The self-test bit inverts the
polarity. Addresses, scale, range and the 50 ms power-on time are from datasheet V1.8, the register map, its defaults
and the DRDY behaviour from V1.0. The temperature output, the DRDY pin and DOR are not simulated.

**QMC5883L** (address 0x0D, the only one): the compass of the common GY-271 modules. Set the magnetic field along the
three sensor axes in µT and the temperature. The part starts in stand-by; once the flight controller has put it into
continuous mode it measures on its own, 10, 50, 100 or 200 times a second as the ODR bits say, and every result
appears in the data registers in one piece with DRDY set, at 12000 LSB/G in the ±2 G range and 3000 LSB/G in the ±8 G
range. Reading a data register clears DRDY; a result that is replaced before anybody read it sets DOR (data skipped),
so a flight controller that polls slower than the part measures sees DRDY and DOR together, as on the real part. A
field past the range saturates at ±32767 and sets OVL. A soft reset (bit 7 of control register 2) takes the part back
to stand-by with the write itself. All of that is timed and done by the bridge (firmware 0.13: repeating measurement);
the app keeps the next result ready and finishes the reset (data registers to 0, the reset bit back to 0). The app
follows the flight controller with a delay of about 50 ms, which shows in two places: a new range or ODR counts from
the first measurement after that delay – so the first result after leaving stand-by comes after the period that was
set before, 100 ms after a reset – and the reset bit reads 1 for that long. INAV drives the part with
`mag_hardware = QMC5883`: soft reset, chip id 0xFF and control register 1 back at 0 to detect it, then 200 Hz, ±8 G,
and for every sample the status first and the six data bytes when DRDY is set. Everything is from datasheet 1.0
(February 2016) except what it leaves open: the default of the set / reset period register (0x0B) and the contents of
0x0C are taken as 0, and the temperature output, whose offset the datasheet calls uncalibrated, is 100 LSB/°C from
0 °C. Pointer roll-over, the DRDY pin, the over-sampling ratio and noise are not simulated.

**MS4525DO** (addresses 0x28 / 0x36 / 0x46): the usual I2C airspeed sensor (±1 psi, output type A). It has no
registers: every read returns the latest sample, two bytes of status and 14-bit pressure, then two bytes with the
11-bit temperature. Set the differential pressure in Pa (positive = airflow, the way flight controller drivers count
it) and the temperature; the page shows the indicated airspeed that pressure stands for. The bridge answers the reads
itself (firmware 0.4, device kind "sample") and marks a sample that is read again within 0.5 ms as stale (status 10),
like the real part. Flight controllers take the pressure at start-up as zero, so start at 0 Pa. The same protocol is
used by Honeywell HSC / SSC / ABP sensors. The transfer function, addresses and timing are written from memory of
the datasheet and of the open-source drivers, not checked against the document; the fault status and the sleep-mode
variants of the part are not simulated.

**VL53L0X** (address 0x29): set the distance of the target in millimetres. A single ranging the flight controller
starts (bit 0 of `SYSRANGE_START`) takes the timing budget it has configured – the app works it out from the sequence
steps and timeouts in the registers, about 33 ms with the usual setup – then the range appears in 0x1E / 0x1F and
the interrupt status is set (the start bit reads 0 again right after the write, as on the real part); writing 0x01 to `SYSTEM_INTERRUPT_CLEAR` takes it back. The part
has register pages (0xFF selects one of them), so `0x00` on page 1 is not the start register. All of that is done by
the bridge (firmware 0.8: register pages, write-to-clear, start bit cleared at once); the app only keeps the next result ready. INAV drives the
part with `rangefinder_hardware = VL53L0X`, reports whole centimetres and takes 250 cm and more as out of range. The
address, bus speed, boot time, typical budget and the five reference registers are from the datasheet (DS11555 rev 6).
It documents no other register, so the rest follows the INAV driver (a port of the Pololu library, derived from ST's
API); values the drivers only read – stop variable, reference SPAD info and map, the result bytes next to the range –
are examples. Continuous ranging, soft reset, changing the I2C address and GPIO1 are not simulated, and a reference
calibration is just a ranging.

**LM75** (addresses 0x48-0x4F): set the temperature (-55 to 125 °C in steps of 0.5 °C); the flight controller reads
it from the two-byte temperature register, 9 bits, MSB first. The configuration, TOS and THYST registers are kept and
read back; while the shutdown bit is set the temperature register keeps the last conversion. The part has 16-bit
registers behind a one-byte pointer, which the bridge does itself (firmware 0.9: wide registers). INAV finds it as a
temperature sensor on targets built with `USE_TEMPERATURE_LM75`. Written from the INAV driver and general knowledge of
the part, not checked against the datasheet. The OS output and the 100 ms conversion time are not simulated.

**TeraRanger Evo** (address 0x31): Terabee's single point distance sensor (Evo 60m, 40m, 15m, 3m) on the I2C / UART
backboard. The flight controller writes a command byte and reads the answer: `0x00` (trigger reading) gives the latest
distance in millimetres, MSB first, with a CRC8; `0x01` (who am I) gives 0xA1. Set the distance of the target, the
minimum and maximum distance of the version and whether the sensor can measure at all: a target that is too close
reads 0x0000, one too far away 0xFFFF, and a sensor unable to measure 0x0001. A command byte is a register address
with three bytes behind it, which the bridge does itself (firmware 0.9: wide registers). Written from the user manual
only (Terabee 2021, chapter 4.3), not from any driver. The manual does not name the CRC8 polynomial; 0x07 with initial
value 0 is the only one that gives the checksums of the two UART frames it prints. It leaves open what the checksum of
an I2C answer covers (taken as the two distance bytes), what follows 0xA1, and the limits and measuring rates of the
versions (the maximum is 60 m by default, the minimum of 0.5 m an example). A new address sent with `0xA2` is shown
but not taken over, and the 500 µs between trigger and read are not enforced.

**Bus log** lists every transaction the bridge sees, including addresses nobody answers – useful for finding out
what the flight controller is looking for.

**Hold low** (tab **Device**, under **Faults**; bridge firmware 0.14) is a fault of the bus, not of one device: the bridge pulls
SDA, SCL or both low while no transaction is running, like a device that hangs, for 1 ms to 10 s or until
**Release**. Asked for in the middle of a transaction it waits for the STOP, so the hold always begins between two
transactions; the line next to the button says so while it waits. While a line is held the bridge keeps it low
whatever the flight controller does, acknowledges nothing and follows no transaction, and afterwards the bus is
clean again: what the flight controller was in the middle of at the release is not taken for a transaction, the
next real one is answered. The same line shows what the flight controller did about it – the falling edges of SCL
(the clock pulses of a driver that clocks the bus free by hand, START attempts) and of SDA – and the levels of both
lines; the log has an entry where the hold began and where it ended, with its length. A line the bridge holds
itself cannot show what the master does with it: with SDA held the SCL pulses are counted, with SCL held the SDA
edges. With SDA held the flight controller sees a busy bus between its transactions (BUSY of an STM32H7 / AT32
peripheral), which is what its bus recovery is for; clock stretching in the timing of a device is the other
fault, a transfer that stops making progress. Not simulated: a hold that begins in the middle of a byte, and a
line driven high.

Without hardware: `cd firmware && pio run -e sim`, then `node firmware/host/tcp-bridge.mjs` and connect over **TCP**.
That runs the same firmware code on the PC with a pretend flight controller drawing on the display.

To add a register-based device (sensor, EEPROM), describe it in `src/shared/i2cDevices.ts`: memory size, register
address width, which registers the master may write and their reset values. No firmware change is needed. A device
that does more than hold memory gets a `behaviour` function (see `src/shared/bmp280.ts`): the app calls it with the
device memory whenever the flight controller has changed it, and applies the memory writes it returns. What must
happen on time is left to the bridge: `measure` (a register write starts a measurement that ends after a set time
with a result, a mode change and a ready bit) and `readClear` (status bits a read clears), see `src/shared/ist8310.ts`; `writeClear` (status bits a register write
clears) and `pageRegister` (a register that selects one of several pages of registers), see `src/shared/vl53l0x.ts`; `registerBytes` (several bytes behind every register address), see `src/shared/lm75.ts`, also for a sensor that takes a command byte and answers in the next read, see `src/shared/terarangerEvo.ts`; a `measure` with `repeat` and `overrunMask` (a sensor that measures on its own
in a continuous mode and flags results nobody read), see `src/shared/qmc5883l.ts`.

### UDP and INAV Configurator on the same computer

For UDP, INAV Configurator opens a local socket on the same port number it connects to
(`js/main/udp.js`: `socket.bind(port)`). When the app listens on `127.0.0.1:5761`, the responses therefore come back
to the app itself and the configurator receives nothing; on `0.0.0.0` the configurator's bind fails outright.

For UDP the app therefore listens on **`127.0.0.2`** on this computer, and you enter
`udp://127.0.0.2:5761` in the configurator. If a datagram still arrives from the app's own address, the app drops it and shows
an explanation. TCP does not have this problem.

## Debug log

The **Debug log** tab prints the firmware's text messages, which the FC sends on its own as `MSP_DEBUGMSG` (code 253) –
the same thing `dbg-tool` shows. The port the FC is connected through must have the LOG function in addition to MSP:

```
serial 20 32769 115200 115200 0 115200
set log_level = DEBUG
set log_topics = 4294967295
```

The view can search the text, copy or save the output, and hide `MSP_DEBUGMSG` from the main message log.
Double-clicking a row opens the original MSP frame in the detail view.

The same output is also available as the standalone **Debug log** mode on the start screen. It connects only to the FC
(serial port or TCP) and needs no configurator. After connecting it queries the firmware variant and version,
the **Reboot FC** button sends `MSP_REBOOT`, and the connection is restored automatically once the FC has restarted. It has its own
connection and its own output, independent of the MSP pass-through mode.

## MCP server

The app includes an MCP server (Streamable HTTP) through which an AI agent can read the captured traffic, search
the message definitions and send MSP. It is off by default; turn it on with the **MCP** button in the top bar
(port, default 5762), and the setting is remembered. The server listens on `127.0.0.1` only.

```
claude mcp add --transport http inav-debug-tool http://127.0.0.1:5762/mcp
```

| Tool | Description |
| --- | --- |
| `get_status` | session state, FC and configurator connections, number of captured records |
| `get_traffic_summary` | request / response / error counts per message |
| `get_messages` | captured messages with decoded payload; filters by message, direction, type and `after_id` |
| `list_messages`, `describe_message` | search in the definitions, message fields including enum values |
| `list_serial_ports` | the computer's serial ports |
| `send_msp` | builds a message from fields (or from a hex payload), sends it and, for a request to the FC, waits for the response |
| `start_session`, `stop_session` | start and stop the proxy |

The last three tools can be disabled in the dialog (the *Allow the agent to send MSP…* option), leaving the agent read-only.

The I2C device simulator can be driven the same way, without the window (the app has to run, with the MCP server
on; the same **MCP** button is in the top bar of the I2C simulator). The tools work on the simulator the window shows: the device list is shared, a device added by a tool appears
in the window and its model runs exactly as it does there, for as long as the app runs.

| Tool | Description |
| --- | --- |
| `i2c_list_device_types` | device types with their addresses, default timing and parameters |
| `i2c_status` | connection, firmware version of the bridge, bus counters, line hold with the levels of SDA and SCL, every device with its settings and counters |
| `i2c_get_bus_log` | transactions with timestamps since `after_id`, optionally of one address; line holds included |
| `i2c_read_memory` | registers of a device as the bridge has them, including what the flight controller wrote |
| `i2c_connect`, `i2c_disconnect` | start on a serial port (`serial_port`) or on the PC simulator of the bridge (`tcp_port`); fails with the reason, e.g. when the port is open in another program |
| `i2c_add_device`, `i2c_remove_device` | by type id and address, default timing and parameters unless given |
| `i2c_set_device` | online / offline, timing (`addr_stretch_us`, `write_stretch_us`, `read_stretch_us`, `busy_after_write_us`, …), parameters (e.g. `fieldX` of the QMC5883L), rate of the "no answer" fault |
| `i2c_hold_lines`, `i2c_release_lines` | the line hold: `lines` `sda` / `scl` / `both`, `duration_ms` or until released, optionally `after_device` |
| `i2c_set_recording` | bus log on / off |

The tools from `i2c_connect` on are disabled together with sending MSP. A serial port belongs to one program:
`i2c_connect` on a port the window already uses returns the running simulator, on a port another program holds it
fails and says so. A change of timing is applied between two transactions; while a device stretches the clock the
app keeps asking until the transaction is over (up to the longest stretch), so setting a stretch back to 0 works.

## Message definitions

The app ships a copy of `msp_messages.json` and `inav_enums.json` from INAV (`docs/development/msp`),
stored in `src/shared/assets/`. A custom `msp_messages.json` can be loaded with the **Definitions** button
in the top bar; the app remembers it across restarts.

## Structure

| Path | Contents |
| --- | --- |
| `src/shared/msp.ts` | MSP v1 / v1 jumbo / v2 / v2-over-v1: frame encoding and splitting a byte stream into frames |
| `src/shared/defs/` | loading the definitions, payload decoder and encoder driven by JSON |
| `src/main/proxy.ts` | proxy: serial port / TCP on the FC side, TCP server / UDP on the configurator side |
| `src/main/mcp.ts` | MCP server and its tools |
| `src/main/i2cRemote.ts` | the I2C simulator for the MCP server: the `i2c_*` tools |
| `src/shared/mavlink.ts`, `src/shared/adsb.ts` | MAVLink v1/v2 codec, aircraft model, presets and position-along-route calculation |
| `src/main/adsbSim.ts` | ADS-B simulator (timing, sending, reading FC telemetry) |
| `src/renderer/src/adsb/` | simulator UI: map (Leaflet), aircraft list, form |
| `firmware/` | ESP32 firmware of the I2C bridge (PlatformIO), its tests and PC build |
| `src/shared/i2cBridge.ts` | UART protocol of the bridge: framing, payloads, request / response client, bus trace decoder |
| `src/shared/i2cDevices.ts`, `src/shared/ssd1306.ts`, `src/shared/bmp280.ts`, `src/shared/ist8310.ts`, `src/shared/qmc5883l.ts`, `src/shared/ms4525.ts`, `src/shared/vl53l0x.ts`, `src/shared/lm75.ts`, `src/shared/terarangerEvo.ts` | virtual device definitions (registers, access, reset values, timing), SSD1306 picture, BMP280, IST8310, QMC5883L, MS4525DO, VL53L0X, LM75 and TeraRanger Evo models |
| `src/main/i2cSim.ts` | I2C simulator: configures the bridge, mirrors device memory, passes on memory writes |
| `src/renderer/src/i2c/` | I2C simulator UI: device list, virtual display, I/O expander pins, sensor conditions and registers, timing, bus log |
| `src/renderer/src/components/` | UI (Material Design 3) |
