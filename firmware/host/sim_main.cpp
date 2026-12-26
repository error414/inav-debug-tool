// The bridge without the hardware: the same engine and protocol code as on the ESP32, a simulated bus and
// a pretend flight controller on it. Talks the UART protocol on stdin / stdout, so the app can be developed
// and tested without an ESP32 (see tcp-bridge.mjs for a way to reach it over TCP).
//
// The pretend flight controller looks for an OLED display at 0x3C / 0x3D, initialises it and keeps drawing; like
// INAV it takes the controller for an SH1106 by the status byte and then writes two columns further right;
// it also runs a light across a PCF8574 at 0x20 and takes measurements from a BMP280 at 0x76, an IST8310 at 0x0E, an MS4525DO at 0x28
// and a VL53L0X at 0x29 when they are there, reads the temperature of an LM75 at 0x48, the distance of a TeraRanger
// Evo at 0x31 and runs a QMC5883L at 0x0D in continuous mode.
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
      // A compass, if there is one: single measurement, wait, read the result when it is ready.
      if (bus.read(0x0E, {0x00}, 1).ok) {
        bus.write(0x0E, {0x0A, 0x01});
        std::this_thread::sleep_for(20ms);
        const sim::Result st = bus.read(0x0E, {0x02}, 1);
        if (st.ok && (st.data[0] & 1)) bus.read(0x0E, {0x03}, 6);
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
