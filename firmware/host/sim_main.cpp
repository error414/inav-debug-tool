// The bridge without the hardware: the same engine and protocol code as on the ESP32, a simulated bus and
// a pretend flight controller on it. Talks the UART protocol on stdin / stdout, so the app can be developed
// and tested without an ESP32 (see tcp-bridge.mjs for a way to reach it over TCP).
//
// The pretend flight controller looks for an OLED display at 0x3C / 0x3D, initialises it and keeps drawing; like
// INAV it takes the controller for an SH1106 by the status byte and then writes two columns further right;
// it also runs a light across a PCF8574 at 0x20 and takes measurements from a BMP280 at 0x76, a BMP085 / BMP180 or a BMP388 at 0x77, an IST8310 or a MAG3110 at 0x0E, an MS4525DO at 0x28
// and a VL53L0X or a VL53L1X at 0x29 when they are there, reads the temperature of an LM75 at 0x48, the distance of a TeraRanger
// Evo at 0x31 and of a GY-US42 sonar at 0x70, runs a QMC5883L at 0x0D in continuous mode and takes single measurements from an AK8963 (the compass
// of an MPU-9250) or runs an IST8308 in continuous mode at 0x0C. Through a DS2482 at 0x18 it looks for 1-Wire thermometers
// on every line the part has, has them convert once a second and reads their scratchpads.
// One device on the bus is not the bridge's: a "real" EEPROM at 0x50 the flight controller reads four bytes from,
// so that there is something to listen to.
// When a line of the bus is held low (the line hold of the bridge) it does what INAV does once its starts have been
// refused for 10 ms: it clocks the bus by hand, 8 pulses and a STOP, and tries again.
//   sim [--no-fc]
#include <chrono>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#endif
#include "bridge.h"
#include "host_link.h"
#include "ds2482_master.h"
#include "sim_bus.h"

using namespace bridge;
using sim::bus;

static Engine engine;
static std::mutex linkMutex;

static void stdoutWrite(const uint8_t* d, size_t n) {
  std::fwrite(d, 1, n, stdout);
  std::fflush(stdout);
}

// 5x7 font, one byte per column, bit 0 on top.
struct Glyph {
  char c;
  uint8_t col[5];
};
static const Glyph FONT[] = {
    {'0', {0x3E, 0x51, 0x49, 0x45, 0x3E}}, {'1', {0x00, 0x42, 0x7F, 0x40, 0x00}}, {'2', {0x42, 0x61, 0x51, 0x49, 0x46}}, {'3', {0x21, 0x41, 0x45, 0x4B, 0x31}},
    {'4', {0x18, 0x14, 0x12, 0x7F, 0x10}}, {'5', {0x27, 0x45, 0x45, 0x45, 0x39}}, {'6', {0x3C, 0x4A, 0x49, 0x49, 0x30}}, {'7', {0x01, 0x71, 0x09, 0x05, 0x03}},
    {'8', {0x36, 0x49, 0x49, 0x49, 0x36}}, {'9', {0x06, 0x49, 0x49, 0x29, 0x1E}}, {'A', {0x7E, 0x11, 0x11, 0x11, 0x7E}}, {'C', {0x3E, 0x41, 0x41, 0x41, 0x22}},
    {'F', {0x7F, 0x09, 0x09, 0x09, 0x01}}, {'I', {0x00, 0x41, 0x7F, 0x41, 0x00}}, {'M', {0x7F, 0x02, 0x0C, 0x02, 0x7F}}, {'N', {0x7F, 0x04, 0x08, 0x10, 0x7F}},
    {'R', {0x7F, 0x09, 0x19, 0x29, 0x46}}, {'S', {0x46, 0x49, 0x49, 0x49, 0x31}}, {'V', {0x1F, 0x20, 0x40, 0x20, 0x1F}}, {'E', {0x7F, 0x49, 0x49, 0x49, 0x41}},
    {':', {0x00, 0x36, 0x36, 0x00, 0x00}},
};

static void drawText(uint8_t* fb, int x, int page, const char* text) {
  for (; *text; text++, x += 6) {
    for (const Glyph& g : FONT)
      if (g.c == *text && x >= 0 && x + 5 <= 128) std::memcpy(fb + page * 128 + x, g.col, 5);
  }
}
static void setPixel(uint8_t* fb, int x, int y) {
  if (x >= 0 && x < 128 && y >= 0 && y < 64) fb[(y >> 3) * 128 + x] |= (uint8_t)(1 << (y & 7));
}

constexpr uint8_t REAL_EEPROM = 0x50;

static uint8_t busLines() {
  const uint32_t l = bus.levels();
  return (uint8_t)(((l & hal::SDA) ? 1 : 0) | ((l & hal::SCL) ? 2 : 0));
}

/** False while somebody holds a line low; the bus has then been clocked by hand once more. */
static bool busFree() {
  if (bus.levels() == (hal::SCL | hal::SDA)) return true;
  std::this_thread::sleep_for(std::chrono::milliseconds(10));
  if (bus.levels() != (hal::SCL | hal::SDA)) bus.unstick(8);
  return false;
}

/** What a flight controller does with an OLED: probe, initialise, redraw a few times a second. */
static void flightController() {
  using namespace std::chrono_literals;
  uint32_t frame = 0;
  while (bus.alive()) {
    if (!busFree()) continue;
    // The real EEPROM is read whether there is a display or not.
    bus.read(REAL_EEPROM, {0x00}, 4);
    uint8_t addr = 0;
    for (uint8_t a : {0x3C, 0x3D})
      if (!addr && bus.write(a, {0x80, 0xAE}).ok) addr = a;
    if (!addr) {
      std::this_thread::sleep_for(200ms);
      continue;
    }
    // The low nibble of the status byte is 8 on an SH1106: 132 columns of RAM, the panel starts at column 2.
    const sim::Result status = bus.read(addr, {}, 1);
    const uint8_t firstCol = status.ok && (status.data[0] & 0x0F) == 0x08 ? 2 : 0;
    bool ok = true;
    for (uint8_t c : {0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x02, 0xA1, 0xC8, 0xDA, 0x12, 0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF})
      ok = ok && bus.write(addr, {0x80, c}).ok;

    while (ok && bus.alive()) {
      if (!busFree()) continue;
      uint8_t fb[1024] = {};
      for (int x = 0; x < 128; x++) {
        setPixel(fb, x, 0);
        setPixel(fb, x, 63);
      }
      for (int y = 0; y < 64; y++) {
        setPixel(fb, 0, y);
        setPixel(fb, 127, y);
      }
      drawText(fb, 8, 1, "INAV I2C SIM");
      char line[24];
      std::snprintf(line, sizeof line, "FRAME: %05u", frame % 100000);
      drawText(fb, 8, 3, line);
      // a box bouncing along the bottom
      const int span = 128 - 4 - 12, pos = (int)(frame * 3 % (2 * span));
      const int bx = 2 + (pos < span ? pos : 2 * span - pos);
      for (int x = 0; x < 12; x++)
        for (int y = 50; y < 58; y++) setPixel(fb, bx + x, y);

      for (int page = 0; page < 8 && ok; page++) {
        for (uint8_t c : {(uint8_t)(0xB0 | page), firstCol, (uint8_t)0x10}) ok = ok && bus.write(addr, {0x80, c}).ok;
        std::vector<uint8_t> data(129);
        data[0] = 0x40;
        std::memcpy(data.data() + 1, fb + page * 128, 128);
        ok = ok && bus.write(addr, data).ok;
      }
      // An I/O expander, if there is one: a running light on the outputs, then all pins released and read back.
      const uint32_t step = frame % 9;
      if (bus.write(0x20, {(uint8_t)(step < 8 ? ~(1u << step) : 0xFF)}).ok && step == 8) bus.read(0x20, {}, 1);
      // A barometer, if there is one: forced measurement with x1 oversampling, results read on the next round.
      if (bus.read(0x76, {0xD0}, 1).ok) {
        bus.read(0x76, {0xF7}, 6);
        bus.write(0x76, {0xF4, 0x25});
      }
      // An older barometer, if there is one (BMP085 / BMP180, chip id 0x55), driven the way INAV does it: the
      // temperature is asked for and read, then the pressure with 8 samples; both come from the same registers.
      {
        const sim::Result id = bus.read(0x77, {0xD0}, 1);
        if (id.ok && id.data[0] == 0x55) {
          bus.write(0x77, {0xF4, 0x2E});
          std::this_thread::sleep_for(6ms);
          bus.read(0x77, {0xF6}, 2);
          bus.write(0x77, {0xF4, 0xF4});
          std::this_thread::sleep_for(27ms);
          bus.read(0x77, {0xF6}, 3);
        } else if (id.ok) {
          // Not that one: a newer barometer (BMP388, chip id 0x50 in register 0x00), driven the way its datasheet
          // describes: when both data-ready bits are set, pressure and temperature in one burst read; then, from
          // sleep mode, the oversampling of the "drone" use case (pressure x8, temperature x1) and a forced
          // measurement of both channels, two (register, value) pairs in one write.
          const sim::Result chip = bus.read(0x77, {0x00}, 1);
          if (chip.ok && chip.data[0] == 0x50) {
            const sim::Result st = bus.read(0x77, {0x03}, 1);
            if (st.ok && (st.data[0] & 0x60) == 0x60) bus.read(0x77, {0x04}, 6);
            const sim::Result pwr = bus.read(0x77, {0x1B}, 1);
            if (pwr.ok && (pwr.data[0] & 0x30) == 0x00) bus.write(0x77, {0x1C, 0x03, 0x1B, 0x13});
          }
        }
      }
      // A compass, if there is one: single measurement, wait, read the result when it is ready.
      // An IST8310 has its id (0x10) at 0x00; a MAG3110 has its status there, which never reads 0x10, and its id
      // (0xC4) at 0x07. That one is set up the way ArduPilot does it - active mode at 80 Hz, raw data with automatic
      // sensor resets - and from then on the status, and the six data bytes when it says there are new ones.
      if (const sim::Result id = bus.read(0x0E, {0x00}, 1); id.ok && id.data[0] == 0x10) {
        bus.write(0x0E, {0x0A, 0x01});
        std::this_thread::sleep_for(20ms);
        const sim::Result st = bus.read(0x0E, {0x02}, 1);
        if (st.ok && (st.data[0] & 1)) bus.read(0x0E, {0x03}, 6);
      } else if (id.ok) {
        const sim::Result who = bus.read(0x0E, {0x07}, 1);
        if (who.ok && who.data[0] == 0xC4) {
          const sim::Result ctrl = bus.read(0x0E, {0x10}, 1);
          if (ctrl.ok && ctrl.data[0] != 0x01) {
            bus.write(0x0E, {0x10, 0x01});
            bus.write(0x0E, {0x11, 0xA0});
          } else if (ctrl.ok && (id.data[0] & 0x08)) {
            bus.read(0x0E, {0x01}, 6);
          }
        }
      }
      // An airspeed sensor, if there is one: pressure and temperature read twice in a row, for the driver to compare.
      {
        sim::Segment rd;
        rd.addr = 0x28;
        rd.read = true;
        rd.readLen = 4;
        sim::Transfer twice;
        twice.segments = {rd, rd};
        bus.transfer(twice);
      }
      // A laser rangefinder, if there is one: the result of the last round is read and its interrupt taken back,
      // then a single ranging is started the way INAV does it, stop variable on register page 1 included.
      {
        const sim::Result id = bus.read(0x29, {0xC0}, 1);
        if (id.ok && id.data[0] == 0xEE) {
          const sim::Result st = bus.read(0x29, {0x13}, 1);
          if (st.ok && (st.data[0] & 0x07)) {
            bus.read(0x29, {0x1E}, 2);
            bus.write(0x29, {0x0B, 0x01});
          }
          bus.write(0x29, {0x80, 0x01});
          bus.write(0x29, {0xFF, 0x01});
          bus.write(0x29, {0x00, 0x00});
          const sim::Result stop = bus.read(0x29, {0x91}, 1);
          bus.write(0x29, {0x91, stop.ok ? stop.data[0] : (uint8_t)0});
          bus.write(0x29, {0x00, 0x01});
          bus.write(0x29, {0xFF, 0x00});
          bus.write(0x29, {0x80, 0x00});
          bus.write(0x29, {0x00, 0x01});
        } else {
          // Not that one: its successor VL53L1X has 16-bit register addresses and is driven the way INAV does it,
          // the register address in a write of its own and the data in a plain read after it.
          auto rd = [](uint16_t reg, uint32_t len) {
            if (!bus.write(0x29, {(uint8_t)(reg >> 8), (uint8_t)reg}).ok) return sim::Result();
            return bus.read(0x29, {}, len);
          };
          const sim::Result model = rd(0x010F, 1);
          if (model.ok && model.data[0] == 0xEA) {
            const sim::Result mode = rd(0x0087, 1);
            if (mode.ok && mode.data[0] != 0x40) {
              // Active high interrupt, long distance mode with a budget of 33 ms, a ranging every 50 ms, start.
              bus.write(0x29, {0x00, 0x30, 0x01});
              bus.write(0x29, {0x00, 0x4B, 0x0A});
              bus.write(0x29, {0x00, 0x5E, 0x00, 0x60});
              const sim::Result osc = rd(0x00DE, 2);
              const uint32_t pll = osc.ok ? (((uint32_t)osc.data[0] << 8 | osc.data[1]) & 0x3FF) : 0;
              const uint32_t period = (uint32_t)(pll * 50 * 1.075);
              bus.write(0x29, {0x00, 0x6C, (uint8_t)(period >> 24), (uint8_t)(period >> 16), (uint8_t)(period >> 8), (uint8_t)period});
              bus.write(0x29, {0x00, 0x87, 0x40});
            } else if (mode.ok) {
              const sim::Result polarity = rd(0x0030, 1);
              const sim::Result ready = rd(0x0031, 1);
              if (polarity.ok && ready.ok && (ready.data[0] & 1) == ((polarity.data[0] & 0x10) ? 0 : 1)) rd(0x0096, 2);
              bus.write(0x29, {0x00, 0x86, 0x01});
            }
          }
        }
      }
      // A temperature sensor, if there is one: the two bytes of its temperature register, as INAV reads an LM75.
      bus.read(0x48, {0x00}, 2);
      // Another rangefinder, if there is one, driven the way the manual of the TeraRanger Evo describes: WHO_AM_I
      // answers 0xA1; then TRIGGER READING, a wait of 500 us and a read of the distance word with its CRC8.
      if (bus.write(0x31, {0x01}).ok) {
        const sim::Result who = bus.read(0x31, {}, 1);
        if (who.ok && who.data[0] == 0xA1 && bus.write(0x31, {0x00}).ok) {
          std::this_thread::sleep_for(500us);
          bus.read(0x31, {}, 3);
        }
      }
      // A 1-Wire master, if there is one (DS2482-100 or -800), driven the way its datasheet describes: device reset,
      // configuration with the active pullup; then on every line a ROM search with the triplet command. Once a
      // second every thermometer found has its scratchpad read, and the line is told to convert again (skip ROM,
      // Convert T). A part that does not acknowledge channel select has one line.
      {
        static ow::Master master;
        static std::vector<ow::Rom> found[8];
        static int lines = 0;
        static auto last = std::chrono::steady_clock::now() - 10s;
        const sim::Result st = bus.read(0x18, {0xE1, 0xF0}, 1);
        if (!st.ok) {
          lines = 0;
        } else if (lines == 0 || (st.data[0] & 0x10)) {
          // New on the bus, or it has been reset behind our back: start again.
          if (master.deviceReset() && master.configure(0x01)) {
            lines = master.channel(0) ? 8 : 1;
            for (int n = 0; n < lines; n++) {
              found[n].clear();
              if (lines > 1 && !master.channel((uint8_t)n)) continue;
              bool presence = false;
              if (master.reset(&presence) && presence) master.search(found[n]);
            }
            last = std::chrono::steady_clock::now() - 10s;
          }
        } else if (std::chrono::steady_clock::now() - last >= 1s) {
          last = std::chrono::steady_clock::now();
          for (int n = 0; n < lines; n++) {
            if (lines > 1 && !master.channel((uint8_t)n)) continue;
            bool presence = false;
            // A line that has changed (a device plugged in or gone) is searched again.
            const bool had = !found[n].empty();
            if (!master.reset(&presence)) continue;
            if (presence != had) {
              found[n].clear();
              if (presence) master.search(found[n]);
            }
            uint8_t pad[9];
            bool lost = false;
            for (const ow::Rom& rom : found[n]) lost = !master.readScratchpad(rom, pad) || ow::crc8(pad, 8) != pad[8] || lost;
            if (lost) found[n].clear();
            if (presence && master.selectAll()) master.writeByte(0x44);
          }
        }
      }
      // A sonar, if there is one, driven the way ArduPilot drives a GY-US42 (the protocol of the MaxBotix I2CXL):
      // the two bytes of the reading before, then the command for the next one.
      if (bus.read(0x70, {}, 2).ok) bus.write(0x70, {0x51});
      // Another compass, if there is one, driven the way INAV drives a QMC5883L: soft reset, then continuous mode
      // at 200 Hz in the 8 G range; from then on the status, and the data when it says they are new.
      {
        const sim::Result id = bus.read(0x0D, {0x0D}, 1);
        if (id.ok && id.data[0] == 0xFF) {
          const sim::Result mode = bus.read(0x0D, {0x09}, 1);
          if (mode.ok && (mode.data[0] & 0x03) != 0x01) {
            bus.write(0x0D, {0x0A, 0x80});
            const sim::Result standby = bus.read(0x0D, {0x09}, 1);
            if (standby.ok && standby.data[0] == 0x00) {
              bus.write(0x0D, {0x0B, 0x01});
              bus.write(0x0D, {0x09, 0x1D});
            }
          } else {
            const sim::Result st = bus.read(0x0D, {0x06}, 1);
            if (st.ok && (st.data[0] & 1)) bus.read(0x0D, {0x00}, 6);
          }
        }
      }
      // The compass of an MPU-9250, if there is one, driven the way INAV drives an AK8963: device id 0x48, then one
      // single measurement with 16 bits after the other; the status first, the six data bytes and ST2 when it
      // says they are new, and with that read the start of the next measurement.
      {
        const sim::Result id = bus.read(0x0C, {0x00}, 1);
        if (id.ok && id.data[0] == 0x48) {
          const sim::Result st = bus.read(0x0C, {0x02}, 1);
          if (st.ok && (st.data[0] & 1)) {
            bus.read(0x0C, {0x03}, 7);
            bus.write(0x0C, {0x0A, 0x11});
          } else {
            const sim::Result mode = bus.read(0x0C, {0x0A}, 1);
            if (mode.ok && (mode.data[0] & 0x0F) == 0x00) bus.write(0x0C, {0x0A, 0x11});
          }
        } else if (id.ok && id.data[0] == 0x08) {
          // Not that one: an IST8308, set up the way ArduPilot does it - the +-500 uT range, 16 samples,
          // continuous mode at 100 Hz - and from then on the status, and the data when it says they are new.
          const sim::Result mode = bus.read(0x0C, {0x31}, 1);
          if (mode.ok && mode.data[0] != 0x08) {
            bus.write(0x0C, {0x34, 0x00});
            bus.write(0x0C, {0x41, 0x24});
            bus.write(0x0C, {0x31, 0x08});
          } else if (mode.ok) {
            const sim::Result st = bus.read(0x0C, {0x10}, 1);
            if (st.ok && (st.data[0] & 1)) bus.read(0x0C, {0x11}, 6);
          }
        }
      }
      bus.read(REAL_EEPROM, {0x00}, 4);
      frame++;
      std::this_thread::sleep_for(100ms);
    }
  }
}

int main(int argc, char** argv) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  bool withFc = true;
  for (int i = 1; i < argc; i++)
    if (!std::strcmp(argv[i], "--no-fc")) withFc = false;

  static const Platform platform = {stdoutWrite, host::millisNow, host::relax, 0, 0, 0, 0, 0, busLines};
  static Bridge link(engine, platform);

  sim::Peer eeprom;
  eeprom.readData = {0xDE, 0xAD, 0xBE, 0xEF};
  bus.setPeer(REAL_EEPROM, eeprom);

  std::thread i2cCore([] { engine.run(); });
  std::thread fc;
  if (withFc) fc = std::thread(flightController);
  std::thread tracer([] {
    while (bus.alive()) {
      {
        std::lock_guard<std::mutex> lock(linkMutex);
        link.poll();
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
  });

  uint8_t buf[4096];
  for (;;) {
    // Unbuffered read: a request must not wait for the buffer to fill.
#ifdef _WIN32
    const int n = _read(_fileno(stdin), buf, sizeof buf);
#else
    const int n = (int)read(0, buf, sizeof buf);
#endif
    if (n <= 0) break;
    std::lock_guard<std::mutex> lock(linkMutex);
    link.feed(buf, (size_t)n);
  }

  bus.stop();
  i2cCore.join();
  tracer.join();
  if (fc.joinable()) fc.join();
  return 0;
}
