# INAV Debug Tool

A desktop toolbox for debugging INAV. On startup you pick a mode:

- **MSP pass-through** – a sniffer / proxy between the flight controller (serial port / USB VCP, or TCP for SITL)
  and the configurator (TCP or UDP). It forwards all traffic and shows every MSP frame with its direction and decoded payload.
- **Debug log** – a standalone view of the firmware log (`MSP_DEBUGMSG`) with a single connection to the flight controller,
  an equivalent of `dbg-tool`.
- **Device simulator** – simulates a peripheral connected to the flight controller: an **ADS-B receiver** on a UART,
  or **I2C devices** (an SSD1306, SH1106 or SH1107 display, a PCF8574 I/O expander, a BMP280, BMP388, BMP085 or BMP180 barometer, an IST8310, IST8308, MAG3110, QMC5883L or AK8963 (the one inside an MPU-9250) compass, an MS4525DO airspeed sensor, a VL53L0X or VL53L1X laser rangefinder, an LM75 temperature sensor, a TeraRanger Evo rangefinder, a GY-US42 sonar, a DS2482-100 or DS2482-800 1-Wire master with DS18B20 thermometers behind it) through an ESP32 bridge.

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
3. **Add** a device (the list is divided into displays, barometers, magnetometers, airspeed sensors, rangefinders,
   temperature sensors and I/O expanders), choose its address and, if needed, its timing: clock stretching, busy time after a write,
   power-on delay, SDA output delay. The defaults follow the datasheet of the part. Under **Faults** a device can be
   made to stay silent at random when addressed, a given number of times out of a given number (bridge firmware 0.5).
4. **Start**. The device appears on the bus; its switch unplugs it without removing it. Edits take effect immediately.

Reads and writes are atomic in both directions: a memory write from the app is applied between two bus transactions,
and the app always receives the device memory as it was between two transactions, never half of an update.

**Offline** (the switch of a device, `i2c_set_device` with `online: false`) is a device unplugged from the bus, not
one without power: nobody acknowledges its address, and everything else stays. Its registers keep what the flight
controller wrote, the app can still read and write its memory, and a measurement goes on: one that was running ends
and leaves its result and its data-ready flag, a sensor in a continuous mode (QMC5883L, VL53L1X ranging on a timer)
keeps measuring and shows a data overrun where the part has such a flag. Back **online** the device answers again
after its power-on delay, in the state its registers describe – a flight controller that does not set a sensor up
again after an I2C error (INAV with a VL53L1X) gets results as before. This needs bridge firmware 0.17: up to 0.16
the bridge dropped the measurement when a device went offline and left the registers saying it runs, so a sensor in
a continuous mode never had a new result again (a VL53L1X: bit 0 of 0x31 stayed 0 with 0x40 still in 0x87), and a
single measurement in progress never ended. With older firmware the app says so when such a device comes back.
There is no "power cycle" (registers back to their power-on values, measurement stopped); removing the device and
adding it again does that.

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

**BMP085 / BMP180** (address 0x77): for the flight controller the two are one part – the same chip id (0x55),
calibration registers, commands and formulas, in INAV `baro_hardware = BMP085` for both. The BMP180 only adds a soft
reset register (0xB6 written to 0xE0), which the simulated BMP085 does not have. Set the temperature and pressure; the
flight controller asks for one of them at a time by writing a command to `ctrl_meas` (0xF4: 0x2E temperature, 0x34
pressure with the oversampling in bits 7-6) and reads the raw value from 0xF6, which it compensates with the
calibration data of the datasheet example. Both values come from the same registers, so the bridge uses its register
pages (firmware 0.7) to return the one that was asked for: the register table shows the temperature as page 2. The
results follow the conditions all the time, there is no need to wait for a conversion; the start bit (bit 5) clears
4.5 ms after the command, whatever the oversampling. The pressure always has the full 19 bits. The EOC and XCLR pins of
the BMP085 and measurement noise are not simulated.

**BMP388** (addresses 0x76 / 0x77): set the temperature and pressure (300 to 1250 hPa); the flight controller reads
the matching 24-bit raw values from 0x04-0x09 and compensates them with the trimming coefficients in 0x31-0x45 and
the floating point formulas of the datasheet appendix. A forced measurement (mode 01 in `PWR_CTRL`, 0x1B) takes the
time the datasheet gives for the oversampling in `OSR` and the channels that are enabled – 234 µs, plus 392 µs and
2 ms per sample for the pressure, plus 313 µs and 2 ms per sample for the temperature, e.g. 18.9 ms at ×8 / ×1; then
the result appears in one piece with the data-ready bits of `STATUS`, the mode is sleep again and, while `drdy_en` is
set in `INT_CTRL`, the data-ready bit of `INT_STATUS` is set. Reading the data registers of a channel clears its
data-ready bit, reading `INT_STATUS` or `EVENT` (`por_detected`) clears them. 0xB6 in `CMD` (0x7E) is a soft reset
that takes the part to sleep with the write itself. All of that is timed and done by the bridge (firmware 0.7); the
app keeps the next result ready, tells the bridge the measurement time, finishes the soft reset and does forced mode
10 and normal mode itself – in normal mode the data follow the conditions whenever the app looks, about 20 times a
second, not at the output data rate in `ODR`. The resolution follows the oversampling, 16 bits at ×1 up to 21 bits at
×32, and is the full 24 bits with the IIR filter on. A channel that is not enabled reads 0x800000. The app follows
the flight controller with a delay of about 50 ms: a forced measurement that enables its channels with the write that
starts it is prepared with both channels and a channel that was not enabled is set back right after it, a new
oversampling counts from the first measurement after that delay, and `CMD` reads the command for that long.
Everything is from the datasheet (BST-BMP388-DS001-07, revision 1.7) and from no driver, except the trimming
coefficients: the datasheet gives no example, so they are values of our own choosing that put the raw values in the
middle of the 24 bits. Where the datasheet contradicts itself the description wins over the table (`STATUS` reads
0x10 after power-on: `cmd_rdy`). Not simulated: the FIFO (its registers are kept, `FIFO_LENGTH` stays 0), the sensor
time, the INT pin, the IIR filter itself, `ERR_REG`, the output data rate of normal mode and measurement noise.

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

**MPU-9250 magnetometer (AK8963)** (address 0x0C): only the compass of the MPU-9250, an AKM AK8963, the way the flight
controller finds it on the I2C bus – a device of its own at 0x0C. The gyro and accelerometer (0x68) are not simulated;
on the real part the compass shows on the bus only while 0x68 has the bypass switched on (`BYPASS_EN` in
`INT_PIN_CFG`), here it is simply there. Set the magnetic field along the three axes of the AK8963 in µT (in the
MPU-9250 they are not the axes of the gyro: X and Y are swapped and Z points the other way). The part starts in
power-down; a single measurement the flight controller starts (`MODE = 1` in `CNTL1`) takes 7.2 ms, then the result is
in the data registers in one piece with the `ST2` that belongs to it, DRDY is set and the mode is power-down again.
The scale follows the BIT bit of `CNTL1`: 0.15 µT/LSB with 16 bits (±32760), 0.6 µT/LSB with 14 bits (±8190), and
BITM in `ST2` says which it is. The driver corrects every axis with the sensitivity adjustment values of the fuse ROM
(`ASAX` / `ASAY` / `ASAZ`); the simulated sensor has example values of the order real parts have (176, 177, 165) and
gives raw values that end up at the field that was set, so a driver that leaves the adjustment out reads 13-16 % too
little. Reading a data register or `ST2` clears DRDY; a field of 4912 µT and more over the three axes sets HOFL (the
result is not valid; INAV drops it). A soft reset (`SRST` in `CNTL2`) takes the part to power-down with the write
itself. All of that is timed and done by the bridge (firmware 0.7); the app keeps the next result ready and finishes
the reset. The app follows the flight controller with a delay of about 50 ms: a measurement started sooner than that
after BIT was changed – INAV's first one, which sets 16 bits and starts in the same write – ends in the scale of
before, and the app then puts that result into the data registers in the scale that was asked for. INAV drives the
part with `mag_hardware = AK8963`: device id 0x48, the fuse ROM, then for every sample `ST1`, the six data bytes with
`ST2` when DRDY is set, and `CNTL1 = 0x11` for the next one. To catch a driver that does not wait, the bridge
(firmware 0.19) tells whether a measurement is running and counts every write of `CNTL1` with a mode other than
power-down that arrives while a single measurement is still running: "measuring" and "triggers while measuring" in the
status line of the device and on its card, `measuring` and `measurement_triggers_while_measuring` in `i2c_status`. A
correct driver keeps the count at 0. The same goes for every sensor whose measurement the master starts. What such a
write does is unchanged: the same mode starts the measurement again, another one calls it off. The 100 µs the
datasheet asks for after power-down are not checked. Its other driver, `mag_hardware = MPU9250`, reaches the
compass through the I2C master of an MPU-9250 on SPI and cannot be served by an I2C bridge. The registers, scales,
range and times are written from memory of the AK8963 datasheet and of the open-source drivers, not checked against
the document; the fuse ROM registers read the same in every mode, which the datasheet does not promise. Not
simulated: the continuous modes (8 Hz, 100 Hz) and the external trigger mode – nothing is measured in them –, the
self test, DOR, the data lock between reading the data and `ST2`, the wrap of the register pointer, `I2CDIS`, the DRDY
pin and noise.

**IST8308** (address 0x0C, or 0x0D-0x0F by the `CAD0` / `CAD1` pins): iSentek 3-axis compass with 14-bit output. Set
the magnetic field along the three axes of the sensor in µT. The part starts in standby. A single measurement
(`CNTL2 = 0x01`) ends after 5 ms with the result in the data registers, DRDY set and the mode back at standby. In a
continuous mode the part measures on its own: `CNTL2` = 0x02 10 Hz, 0x04 20 Hz, 0x06 50 Hz, 0x08 100 Hz, 0x0A 200 Hz,
0x0B 8 Hz, 0x0C 1 Hz, 0x0D 0.5 Hz; every result sets DRDY, and DOR when the one before was not read. Reading the
status or a data register clears both. The scale follows `CNTL4`: 6.6 LSB/µT in the ±500 µT range, 13.2 LSB/µT in the
±200 µT range; a field past the range stops at its end. With 16 samples of oversampling (`OSRCNTL`) a measurement
takes 10 ms, with 32 samples 20 ms, and a continuous mode that asks for more gives a result as fast as that allows.
`STR = 0x40` inverts the polarity of the three axes (self test), `ACTR = 0x02` is suspend mode, in which nothing is
measured, and a soft reset (`SRST` in `CNTL3`) takes the part to standby with the write itself. The bridge times and
does all of that; the app keeps the next result ready, finishes the reset and tells the bridge what the mode in
`CNTL2` means. A continuous mode has one of eight codes and periods, so its rule goes to the bridge when the app sees
the code, about 50 ms after the flight controller wrote it, and the bridge starts measuring with the rule: this needs
bridge firmware 0.18. The first result of a continuous mode is that much later than on the real part.
Where it comes from: the datasheet (iSentek, version 2.0) has no register map. From it are the addresses, the 14
bits, the two ranges with their sensitivities, the data rates, `OSRCNTL` at 0x41 and the 50 ms of the power-on reset;
from version 1.8 of the datasheet the modes: `STAT` at 0x10 with DRDY that a read of the status or the data clears,
the single measurement that returns `CNTL2[4:0]` to 0, suspend through `ACTR` (0x20), the self test through `STR`
(0x0C). The rest follows the open-source drivers of ArduPilot and PX4, which agree with each other: `WAI` at 0x00
reads 0x08, DRDY is bit 0 and DOR bit 1, the data are in 0x11-0x16 (X, Y, Z, low byte first), `CNTL1`-`CNTL4` at
0x30, 0x31, 0x32 and 0x34, the codes of the continuous modes, soft reset in bit 0 of `CNTL3`, the range in bit 0 of
`CNTL4`, the bits of `OSRCNTL`. No code of INAV was used. Assumed, because none of them says: the measurement times
(what the highest data rate of an oversampling leaves), reset values of 0x00, how DOR behaves and that the output
stops at the end of the range. Not simulated: the self test mode of `CNTL2` (0x10), the noise suppression filter,
temperature compensation, the DRDY pin, the RSTN pin and noise.

**MAG3110** (address 0x0E; 0x0F is the FXMS3110): Freescale / NXP 3-axis compass, ±1000 µT at 0.1 µT/LSB, 16-bit
output with the high byte first. Set the magnetic field along the three axes of the sensor in µT and the die
temperature (`DIE_TEMP`, -40 to 125 °C). The part starts in standby. In active mode (`AC` in `CTRL_REG1`) it measures
on its own at the rate of `DR` and `OS`: 80 Hz, halved by every step of either, down to 0.08 Hz (periods over 10 s are
10 s). In standby `TM` triggers one measurement, after which `TM` is 0 again; it takes 12.5 ms with 16 samples at the
highest ADC rate, 100 ms with 128. Every result sets `XDR`, `YDR`, `ZDR` and `ZYXDR` in `DR_STATUS`, and the four
overwrite bits when the one before was not read; reading the high byte of an axis clears the two bits of that axis.
The user offsets (`OFF_X/Y/Z`, 15 bits, bit 0 of the low bytes always 0) are subtracted from the output unless `RAW`
is set in `CTRL_REG2`; `SYSMOD` says standby (0), active with raw (1) or with corrected data (2); `Mag_RST` clears
itself and `AUTO_MRST_EN` reads 0. The bridge times and does the measurements and the status bits; the rule for the
active mode is in place from the start, so that mode starts with the write of the flight controller. A triggered
measurement starts when the app has seen `TM`, about 50 ms later, with the rule it sends then (bridge firmware 0.18).
All of this is from the datasheet (MAG3110, Rev. 9.2); the ArduPilot driver was read only for how a flight controller
uses the part (`CTRL_REG1 = 0x01`, `CTRL_REG2 = 0xA0`, `DR_STATUS`, then the six data bytes), and no code of INAV was
used. Assumed, because the datasheet does not say: that `TM` reads 0 after the measurement, how long a triggered
measurement takes (the samples at the ADC rate of table 32), that a field past the full scale stops at its end, and a
zero-flux offset of 0. Simplified: `ZYXDR` and `ZYXOW` go with the read of `OUT_Z_MSB`, the last high byte of a burst
read, not when all three were read. Not simulated: fast read (`FR`: the low bytes are not skipped), `TM` in active
mode, the data registers that update only after `OUT_X_MSB` was read, `CTRL_REG1` that can be changed in standby only,
the turn-on time of 25 ms, clock stretching (set it in the timing of the device), the INT1 pin and noise.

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

**VL53L1X** (address 0x29): set the distance of the target in millimetres, up to the 4 m of the part. Its registers
have 16-bit addresses. Once the flight controller has started ranging (0x40 in `SYSTEM__MODE_START`, 0x87) a result
is ready every inter-measurement period – the app works it out from the register at 0x6C and the oscillator
calibration value the driver scaled it with, and takes the timing budget where that is longer: the distance appears
in 0x96 / 0x97 and bit 0 of `GPIO__TIO_HV_STATUS` (0x31) is set; writing 0x01 to `SYSTEM__INTERRUPT_CLEAR` (0x86)
takes it back, 0x00 in 0x87 stops the ranging. All of that is done by the bridge (firmware 0.13); the app keeps the
next result ready and tells the bridge the period, about 50 ms behind the flight controller. INAV drives the part with
`rangefinder_hardware = VL53L1X`, reports whole centimetres, takes 300 cm and more as out of range and does not look
at the range status. The address, bus speed, boot time and the three identification registers are from the datasheet
(DS12385); the rest follows ST's Ultra Lite Driver as INAV has it, and values it only reads – the oscillator
calibration value, the firmware status, the result bytes next to the distance – are examples. Not simulated: the
active-low interrupt polarity, the power-on values of the configuration registers (they read 0x00 until the driver
has written them), single ranging, distance thresholds, the region of interest, calibration, soft reset, changing the
I2C address and GPIO1.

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

**GY-US42 sonar** (address 0x70): the ultrasonic rangefinder GY-US42 / GY-US42v2 in its I2C mode, which speaks the
protocol of the MaxBotix I2CXL sonars. The flight controller writes the one byte `0x51` (take range reading) and reads
two bytes: the distance in centimetres, high byte first. Set the distance of the target and the minimum and maximum
distance of the sensor (20 cm and 720 cm by default); a target closer than the minimum reads the minimum, one further
away the maximum. A command byte is a register address with two bytes behind it, as on the TeraRanger Evo (bridge
firmware 0.9). There is no datasheet for the module: address, command, the two bytes and their order follow the
ArduPilot driver (`AP_RangeFinder_MaxsonarI2CXL`) and the article "Interfacing the GY-US42v2 sonar" by Yoctopuce,
which also gives the 65 ms of a measurement and the range; no code of INAV was used. Assumed: the limits behave as
above, a read before the first command returns 0, other command bytes are acknowledged and answered with 0. Not
simulated: the time of a measurement – a read gives the current distance at once, also without a new command –, and
the serial and pulse modes of the module.

**DS2482-100 and DS2482-800 1-Wire masters** (addresses 0x18-0x1B and 0x18-0x1F): Maxim I2C to 1-Wire bridges with
one and with eight 1-Wire lines; the two differ in nothing else. The 1-Wire devices are put on the lines in the middle
of the window: a **DS18B20** thermometer with its line, serial number (the 64-bit ROM code is the family code 0x28,
the serial number and their CRC), temperature, parasite power and a switch that takes it off the line; a line can
also be shorted to ground. The temperature can follow a function in time (a sine wave between two values), like the
conditions of the other sensors. The DS2482-100 takes one 1-Wire device, the DS2482-800 up to 16 on its eight lines. The flight controller sees the part of the datasheet: device
reset, set read pointer, write configuration (accepted only with the upper nibble the complement of the lower one),
channel select with its two sets of codes (DS2482-800), 1-Wire reset with presence and short detect, single bit,
write byte, read byte and triplet; the 1WB bit stays set for the time the 1-Wire line needs (a reset 1184 µs, a time
slot 69.3 µs; 146 µs and 10.5 µs at overdrive speed); a command or code the part does not know and a 1-Wire command
during 1WB are not acknowledged. Behind it the thermometers answer slot by slot: search ROM and alarm search (several
devices on a line pull it low together, so a search finds exactly them), read, match and skip ROM, Convert T
(93.75 to 750 ms by resolution, read slots say 0 until it is done), read / write / copy scratchpad with its CRC,
recall, read power supply; 85 °C after power-on, TH / TL alarm after each conversion.
All of this runs in the bridge (firmware 0.19): a ROM search depends bit by bit on the answer before, which the app,
50 ms behind, could not give. The app describes the 1-Wire devices to the bridge and keeps the result of their next
conversion up to date. What makes a thermometer a DS18B20 is a table in `src/shared/oneWire.ts` (family code,
scratchpad after power-on, result and time of a conversion, the bits of the configuration register): another
thermometer with a scratchpad (DS18S20, DS1822, MAX31820 ...) is one more entry there and needs no new firmware.
Sources: the datasheets DS2482-100 (19-4930 Rev 10), DS2482-800 (19-4932 Rev 5) and DS18B20; no driver code was used.
Assumed: a conversion takes its maximum time; a new DS18B20 holds TH = 75 °C, TL = 70 °C and reads 0xFF, 0x0C, 0x10 in
the reserved bytes 5-7; a result is cut to the resolution, not rounded; the resolution counts for conversions started
50 ms or more after it was written. Not simulated: the active and the strong pullup have no effect on the line (the
SPU bit sets and clears itself as described), so a parasite powered thermometer converts without it; the devices
answer at whatever speed the master uses (no Overdrive ROM commands); the line level (LL) is high unless the line is
shorted; the sleep mode of the DS2482-101.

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
address width, which registers the master may write and their reset values, and the `group` it is listed under (a new group goes
into `I2C_DEVICE_GROUPS`). No firmware change is needed. A device
that does more than hold memory gets a `behaviour` function (see `src/shared/bmp280.ts`): the app calls it with the
device memory whenever the flight controller has changed it, and applies the memory writes it returns. What must
happen on time is left to the bridge: `measure` (a register write starts a measurement that ends after a set time
with a result, a mode change and a ready bit) and `readClear` (status bits a read clears), see `src/shared/ist8310.ts`; `writeClear` (status bits a register write
clears) and `pageRegister` (a register that selects one of several pages of registers), see `src/shared/vl53l0x.ts` (in `src/shared/bmp085.ts` the page register is the command register, so that one set of result registers returns what the command asked for); `registerBytes` (several bytes behind every register address), see `src/shared/lm75.ts`, also for a sensor that takes a command byte and answers in the next read, see `src/shared/terarangerEvo.ts`; a `measure` with `repeat` and `overrunMask` (a sensor that measures on its own
in a continuous mode and flags results nobody read), see `src/shared/qmc5883l.ts`; `measureRule` (the whole rule worked out from the registers, for a sensor with several continuous modes; the bridge starts a measurement with a rule that comes after its trigger value, firmware 0.18), see `src/shared/ist8308.ts` and `src/shared/mag3110.ts`.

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
| `i2c_list_device_types` | device types with their group (`display`, `baro`, `mag`, `airspeed`, `rangefinder`, `temperature`, `io`), addresses, default timing and parameters |
| `i2c_status` | connection, firmware version of the bridge, bus counters, line hold with the levels of SDA and SCL, every device with its settings and counters |
| `i2c_get_bus_log` | transactions with timestamps since `after_id`, optionally of one address; line holds included |
| `i2c_read_memory` | registers of a device as the bridge has them, including what the flight controller wrote |
| `i2c_connect`, `i2c_disconnect` | start on a serial port (`serial_port`) or on the PC simulator of the bridge (`tcp_port`); fails with the reason, e.g. when the port is open in another program |
| `i2c_add_device`, `i2c_remove_device` | by type id and address, default timing and parameters unless given |
| `i2c_set_device` | online / offline (off the bus with its state kept and its measurement going on, see "I2C device simulator"), timing (`addr_stretch_us`, `write_stretch_us`, `read_stretch_us`, `busy_after_write_us`, …), parameters (e.g. `fieldX` of the QMC5883L), rate of the "no answer" fault |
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
| `src/shared/i2cDevices.ts`, `src/shared/ssd1306.ts`, `src/shared/bmp280.ts`, `src/shared/bmp085.ts`, `src/shared/bmp388.ts`, `src/shared/ist8310.ts`, `src/shared/ist8308.ts`, `src/shared/mag3110.ts`, `src/shared/qmc5883l.ts`, `src/shared/ak8963.ts`, `src/shared/ms4525.ts`, `src/shared/vl53l0x.ts`, `src/shared/vl53l1x.ts`, `src/shared/lm75.ts`, `src/shared/terarangerEvo.ts`, `src/shared/gyUs42.ts` | virtual device definitions (registers, access, reset values, timing), SSD1306 picture, BMP280, BMP085 / BMP180, BMP388, IST8310, QMC5883L, AK8963 (MPU-9250), MS4525DO, VL53L0X, VL53L1X, LM75 and TeraRanger Evo models |
| `src/main/i2cSim.ts` | I2C simulator: configures the bridge, mirrors device memory, passes on memory writes |
| `src/renderer/src/i2c/` | I2C simulator UI: device list, virtual display, I/O expander pins, sensor conditions and registers, timing, bus log |
| `src/renderer/src/components/` | UI (Material Design 3) |
