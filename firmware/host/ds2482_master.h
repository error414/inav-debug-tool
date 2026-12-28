// A 1-Wire master that works through a DS2482 on the simulated I2C bus, the way a driver in a flight controller
// does: every 1-Wire command is a short write, then the status register is polled until 1WB is gone.
// Used by the tests and by the pretend flight controller of the simulator.
#pragma once
#include <array>
#include <stdint.h>
#include <vector>
#include "sim_bus.h"

namespace ow {

using Rom = std::array<uint8_t, 8>;

/** Dallas / Maxim CRC-8 (x^8 + x^5 + x^4 + 1). */
inline uint8_t crc8(const uint8_t* p, size_t n) {
  uint8_t crc = 0;
  for (size_t i = 0; i < n; i++) {
    uint8_t b = p[i];
    for (int k = 0; k < 8; k++) {
      const uint8_t mix = (crc ^ b) & 1;
      crc >>= 1;
      if (mix) crc ^= 0x8C;
      b >>= 1;
    }
  }
  return crc;
}

/** A ROM code with this family code and serial number; the CRC is worked out. */
inline Rom makeRom(uint8_t family, uint64_t serial) {
  Rom r = {family};
  for (int i = 0; i < 6; i++) r[1 + i] = (uint8_t)(serial >> (8 * i));
  r[7] = crc8(r.data(), 7);
  return r;
}

struct Master {
  uint8_t addr = 0x18;
  uint32_t hz = 400000;
  /** Status polls of the last command that found 1WB set, and the ticks from the command to the first poll without it. */
  uint32_t busyPolls = 0;
  uint64_t busyTicks = 0;

  enum : uint8_t { ST_1WB = 0x01, ST_PPD = 0x02, ST_SD = 0x04, ST_LL = 0x08, ST_RST = 0x10, ST_SBR = 0x20, ST_TSB = 0x40, ST_DIR = 0x80 };

  /** A command, then the status until the 1-Wire line is idle. False when a byte was not acknowledged. */
  bool command(std::vector<uint8_t> bytes, uint8_t* status = nullptr) {
    const sim::Result w = sim::bus.write(addr, bytes, hz);
    if (!w.ok) return false;
    busyPolls = 0;
    for (int i = 0; i < 20000; i++) {
      const sim::Result r = sim::bus.read(addr, {}, 1, hz);
      if (!r.ok) return false;
      if (!(r.data[0] & ST_1WB)) {
        busyTicks = r.startTick - w.endTick;
        if (status) *status = r.data[0];
        return true;
      }
      busyPolls++;
    }
    return false;
  }
  bool deviceReset(uint8_t* status = nullptr) { return command({0xF0}, status); }
  /** Writes the configuration (low nibble: APU 1, SPU 4, 1WS 8) and reads it back. */
  bool configure(uint8_t config, uint8_t* readBack = nullptr) {
    if (!sim::bus.write(addr, {0xD2, (uint8_t)((config & 0x0F) | ((~config & 0x0F) << 4))}, hz).ok) return false;
    const sim::Result r = sim::bus.read(addr, {}, 1, hz);
    if (r.ok && readBack) *readBack = r.data[0];
    return r.ok;
  }
  /** DS2482-800: selects a line and checks the code that is read back. */
  bool channel(uint8_t n) {
    static const uint8_t back[8] = {0xB8, 0xB1, 0xAA, 0xA3, 0x9C, 0x95, 0x8E, 0x87};
    if (!sim::bus.write(addr, {0xC3, (uint8_t)(((0x0F - n) << 4) | n)}, hz).ok) return false;
    const sim::Result r = sim::bus.read(addr, {}, 1, hz);
    return r.ok && r.data[0] == back[n & 7];
  }
  /** Reset pulse; `presence` says whether a device answered. */
  bool reset(bool* presence = nullptr, uint8_t* status = nullptr) {
    uint8_t st = 0;
    if (!command({0xB4}, &st)) return false;
    if (presence) *presence = st & ST_PPD;
    if (status) *status = st;
    return true;
  }
  bool writeByte(uint8_t b) { return command({0xA5, b}); }
  bool readByte(uint8_t& b) {
    if (!command({0x96})) return false;
    const sim::Result r = sim::bus.read(addr, {0xE1, 0xE1}, 1, hz);
    if (!r.ok) return false;
    b = r.data[0];
    return true;
  }
  /** One time slot; returns the level sampled. */
  bool bit(bool send, bool& level) {
    uint8_t st = 0;
    if (!command({0x87, (uint8_t)(send ? 0x80 : 0x00)}, &st)) return false;
    level = st & ST_SBR;
    return true;
  }
  bool readBytes(uint8_t* out, size_t n) {
    for (size_t i = 0; i < n; i++)
      if (!readByte(out[i])) return false;
    return true;
  }
  /** Reset, then match ROM with this code: only that device listens to what follows. */
  bool select(const Rom& rom) {
    bool presence = false;
    if (!reset(&presence) || !presence || !writeByte(0x55)) return false;
    for (uint8_t b : rom)
      if (!writeByte(b)) return false;
    return true;
  }
  /** Reset, then skip ROM: every device on the line listens. */
  bool selectAll() {
    bool presence = false;
    return reset(&presence) && presence && writeByte(0xCC);
  }
  /**
   * Finds every device on the selected line with the 1-Wire triplet command (the search of application note 187).
   * `command` is 0xF0 (search ROM) or 0xEC (alarm search). False on a bus error or a ROM code with a bad CRC.
   */
  bool search(std::vector<Rom>& found, uint8_t command = 0xF0) {
    found.clear();
    Rom rom = {};
    int lastDiscrepancy = -1;
    for (int round = 0; round < 64; round++) {
      bool presence = false;
      if (!reset(&presence)) return false;
      if (!presence) return true;
      if (!writeByte(command)) return false;
      int discrepancy = -1;
      for (int i = 0; i < 64; i++) {
        // Where both branches exist: 1 where the round before took 0 last, the bit of the code before above that.
        const bool dir = i < lastDiscrepancy ? (rom[i >> 3] >> (i & 7)) & 1 : i == lastDiscrepancy;
        uint8_t st = 0;
        if (!this->command({0x78, (uint8_t)(dir ? 0x80 : 0x00)}, &st)) return false;
        const bool id = st & ST_SBR, cmp = st & ST_TSB, taken = st & ST_DIR;
        if (id && cmp) return i == 0;  // nobody answers: no device takes part (an alarm search with no alarm)
        if (!id && !cmp && !taken) discrepancy = i;
        if (taken) rom[i >> 3] |= (uint8_t)(1u << (i & 7));
        else rom[i >> 3] &= (uint8_t)~(1u << (i & 7));
      }
      if (crc8(rom.data(), 7) != rom[7]) return false;
      found.push_back(rom);
      lastDiscrepancy = discrepancy;
      if (discrepancy < 0) return true;
    }
    return false;
  }
  /** The nine bytes of the scratchpad of one device; false also when their CRC is wrong. */
  bool readScratchpad(const Rom& rom, uint8_t pad[9]) {
    return select(rom) && writeByte(0xBE) && readBytes(pad, 9) && crc8(pad, 8) == pad[8];
  }
};

}  // namespace ow
