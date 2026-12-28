// Tests of the bridge on the PC: the real engine and protocol code against a simulated bus and I2C master.
#include <atomic>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include "bridge.h"
#include "host_link.h"
#include "ds2482_master.h"
#include "sim_bus.h"

using namespace bridge;
using namespace host;
using sim::bus;

static int failures = 0, checks = 0;
#define CHECK(cond)                                                    \
  do {                                                                 \
    checks++;                                                          \
    if (!(cond)) {                                                     \
      failures++;                                                      \
      std::printf("  FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);    \
    }                                                                  \
  } while (0)
#define SECTION(name) std::printf("%s\n", name)

static Engine engine;
static Bytes txLog;
static void hostWrite(const uint8_t* d, size_t n) { txLog.insert(txLog.end(), d, d + n); }
static uint8_t hostLines() {
  const uint32_t l = bus.levels();
  return (uint8_t)(((l & hal::SDA) ? 1 : 0) | ((l & hal::SCL) ? 2 : 0));
}
static const Platform platform = {hostWrite, millisNow, relax, 0, 0, 0, 0, 0, hostLines};
static Bridge* link_;
static uint8_t seqNo = 0;

struct Reply {
  uint8_t status = 0xFF;
  Bytes data;
  std::vector<Frame> events;
};

/** Sends one request and returns its response. */
static Reply request(uint8_t cmd, const Bytes& payload = {}) {
  txLog.clear();
  const uint8_t seq = ++seqNo;
  const Bytes f = frame(cmd, seq, payload);
  link_->feed(f.data(), f.size());
  Reply r;
  for (const Frame& fr : parseFrames(txLog)) {
    if (fr.cmd == (cmd | RESPONSE) && fr.seq == seq && !fr.payload.empty()) {
      r.status = fr.payload[0];
      r.data.assign(fr.payload.begin() + 1, fr.payload.end());
    } else r.events.push_back(fr);
  }
  return r;
}

static uint8_t addDevice(uint8_t addr, uint8_t kind, uint32_t memSize, uint8_t regAddrBytes = 1, const TimingUs& t = {}, bool online = true, uint8_t flags = DEV_FLAG_AUTO_INCREMENT) {
  Bytes p = {addr, kind, regAddrBytes, flags};
  put16(p, memSize);
  putTiming(p, t);
  const uint8_t st = request(CMD_DEV_ADD, p).status;
  if (st == ST_OK && online) CHECK(request(CMD_DEV_ONLINE, {addr, 1}).status == ST_OK);
  return st;
}

static uint8_t memWrite(uint8_t addr, uint32_t off, const Bytes& data, uint8_t space = SPACE_MEM) {
  Bytes p = {addr, space};
  put16(p, off);
  p.insert(p.end(), data.begin(), data.end());
  return request(CMD_MEM_WRITE, p).status;
}

struct Mem {
  uint8_t status;
  uint32_t seq = 0;
  Bytes data;
};
static Mem memRead(uint8_t addr, uint32_t off, uint32_t len, uint32_t ifNot = 0xFFFFFFFF, uint8_t space = SPACE_MEM) {
  Bytes p = {addr, space};
  put16(p, off);
  put16(p, len);
  put32(p, ifNot);
  const Reply r = request(CMD_MEM_READ, p);
  Mem m;
  m.status = r.status;
  if (r.data.size() >= 4) {
    m.seq = get32(r.data, 0);
    m.data.assign(r.data.begin() + 4, r.data.end());
  }
  return m;
}

static double us(uint64_t ticks) { return (double)ticks / hal::TICKS_PER_US; }

// ---------------------------------------------------------------------------------------------------------------

static void testProtocol() {
  SECTION("protocol");
  Reply r = request(CMD_HELLO);
  CHECK(r.status == ST_OK);
  CHECK(r.data.size() == 24 && r.data[0] == PROTOCOL_VERSION && r.data[2] == FW_MINOR);
  CHECK(get32(r.data, 18) == hal::TICKS_PER_US);
  CHECK(request(0x6F).status == ST_BAD_CMD);

  // Garbage and a corrupted frame are skipped, the frame after them is still answered.
  txLog.clear();
  Bytes junk = {0x00, 0xA5, 0x13, 0xA5, 0x5A, 0x01};
  Bytes bad = frame(CMD_HELLO, 77, {});
  bad.back() ^= 0x01;
  Bytes good = frame(CMD_HELLO, 78, {});
  Bytes all = bad;
  all.insert(all.end(), good.begin(), good.end());
  link_->feed(junk.data(), 3);
  link_->feed(all.data(), all.size());
  const auto frames = parseFrames(txLog);
  CHECK(frames.size() == 1 && frames[0].seq == 78);

  CHECK(addDevice(0x03, KIND_REGMAP, 16) == ST_BAD_ARG);  // reserved address
  CHECK(addDevice(0x50, 9, 16) == ST_BAD_ARG);
  CHECK(addDevice(0x50, KIND_REGMAP, 0) == ST_BAD_ARG);
  CHECK(request(CMD_DEV_ONLINE, {0x50, 1}).status == ST_NO_DEVICE);
  CHECK(memRead(0x50, 0, 1).status == ST_NO_DEVICE);
}

static void testRegmap(uint32_t hz) {
  std::printf("register map at %u kHz\n", hz / 1000);
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 256, 1, {}, false) == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 256) == ST_EXISTS);

  // Registers 0x00-0x0F read-only, 0x20 has only its low nibble writable, the rest read/write.
  CHECK(memWrite(0x50, 0x00, Bytes(16, 0x00), SPACE_WRITE_MASK) == ST_OK);
  CHECK(memWrite(0x50, 0x20, {0x0F}, SPACE_WRITE_MASK) == ST_OK);
  CHECK(memWrite(0x50, 0x00, {0xDE, 0xAD, 0xBE, 0xEF}) == ST_OK);
  CHECK(memWrite(0x50, 0x20, {0xA0}) == ST_OK);
  CHECK(memRead(0x50, 0, 4, 0xFFFFFFFF, SPACE_WRITE_MASK).data == Bytes(4, 0x00));
  CHECK(memWrite(0x50, 250, Bytes(10, 0)) == ST_RANGE);
  CHECK(memWrite(0x50, 0, Bytes(65, 0)) == ST_BAD_ARG);  // more than one atomic write

  // Offline: the address is not acknowledged.
  sim::Result r = bus.read(0x50, {0x00}, 4, hz);
  CHECK(!r.ok && r.nackSegment == 0);
  CHECK(request(CMD_DEV_ONLINE, {0x50, 1}).status == ST_OK);

  r = bus.read(0x50, {0x00}, 4, hz);
  CHECK(r.ok && r.data == Bytes({0xDE, 0xAD, 0xBE, 0xEF}));

  // The master writes read/write registers ...
  const uint32_t seqBefore = memRead(0x50, 0, 1).seq;
  CHECK(bus.write(0x50, {0x10, 1, 2, 3}, hz).ok);
  Mem m = memRead(0x50, 0x10, 3);
  CHECK(m.status == ST_OK && m.data == Bytes({1, 2, 3}));
  CHECK(m.seq == seqBefore + 2 && !(m.seq & 1));
  CHECK(memRead(0x50, 0x10, 3, m.seq).status == ST_NOT_MODIFIED);
  // ... cannot change read-only ones, and only the writable bits of a mixed one.
  CHECK(bus.write(0x50, {0x00, 0x11, 0x22}, hz).ok);
  CHECK(memRead(0x50, 0, 2).data == Bytes({0xDE, 0xAD}));
  CHECK(bus.write(0x50, {0x20, 0x5B}, hz).ok);
  CHECK(memRead(0x50, 0x20, 1).data == Bytes({0xAB}));

  // The register pointer survives a STOP and keeps incrementing; reads wrap at the end of the memory.
  CHECK(bus.write(0x50, {0x10}, hz).ok);
  r = bus.read(0x50, {}, 2, hz);
  CHECK(r.ok && r.data == Bytes({1, 2}));
  r = bus.read(0x50, {}, 1, hz);
  CHECK(r.ok && r.data == Bytes({3}));
  CHECK(memWrite(0x50, 255, {0x77}) == ST_OK);
  r = bus.read(0x50, {0xFF}, 2, hz);
  CHECK(r.ok && r.data == Bytes({0x77, 0xDE}));

  // An address nobody owns, then the device again.
  r = bus.write(0x51, {0x00}, hz);
  CHECK(!r.ok);
  CHECK(bus.read(0x50, {0x10}, 1, hz).data == Bytes({1}));

  // Two devices in one transaction joined by a repeated START.
  CHECK(addDevice(0x68, KIND_REGMAP, 16) == ST_OK);
  CHECK(memWrite(0x68, 0, {0x42}) == ST_OK);
  sim::Transfer t;
  t.hz = hz;
  sim::Segment a, b, c;
  a.addr = 0x50;
  a.write = {0x30, 0x99};
  b.addr = 0x68;
  b.write = {0x00};
  c.addr = 0x68;
  c.read = true;
  c.readLen = 1;
  t.segments = {a, b, c};
  r = bus.transfer(t);
  CHECK(r.ok && r.data == Bytes({0x42}));
  CHECK(memRead(0x50, 0x30, 1).data == Bytes({0x99}));
  CHECK(!(memRead(0x50, 0, 1).seq & 1) && !(memRead(0x68, 0, 1).seq & 1));

  Reply s = request(CMD_GET_STATS);
  CHECK(s.status == ST_OK && s.data[21] == 2);
  CHECK(get32(s.data, 4) >= 1);  // the unanswered address
  CHECK(request(CMD_DEV_REMOVE, {0x68}).status == ST_OK);
  CHECK(!bus.read(0x68, {}, 1, hz).ok);
}

static void testWideAddress() {
  SECTION("16-bit register address");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x57, KIND_REGMAP, 4096, 2) == ST_OK);
  CHECK(bus.write(0x57, {0x0A, 0xBC, 0x11, 0x22}).ok);
  CHECK(memRead(0x57, 0x0ABC, 2).data == Bytes({0x11, 0x22}));
  sim::Result r = bus.read(0x57, {0x0A, 0xBD}, 1);
  CHECK(r.ok && r.data == Bytes({0x22}));
}

static void testWritePairs() {
  SECTION("writes as (register, value) pairs");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x76, KIND_REGMAP, 256, 2, {}, true, DEV_FLAG_AUTO_INCREMENT | DEV_FLAG_WRITE_PAIRS) == ST_BAD_ARG);
  CHECK(addDevice(0x76, KIND_REGMAP, 256, 1, {}, true, DEV_FLAG_AUTO_INCREMENT | DEV_FLAG_WRITE_PAIRS) == ST_OK);
  CHECK(memWrite(0x76, 0xF6, {0x00}, SPACE_WRITE_MASK) == ST_OK);
  // Two registers that are not neighbours in one transaction; 0xF6 is read-only.
  CHECK(bus.write(0x76, {0xF5, 0x10, 0xF4, 0x27, 0xF6, 0xFF}).ok);
  CHECK(memRead(0x76, 0xF4, 3).data == Bytes({0x27, 0x10, 0x00}));
  // Reads still walk through the registers.
  sim::Result r = bus.read(0x76, {0xF4}, 3);
  CHECK(r.ok && r.data == Bytes({0x27, 0x10, 0x00}));
  // A lone register address only moves the pointer and does not lock or change the memory.
  const uint32_t seq = memRead(0x76, 0, 1).seq;
  CHECK(bus.write(0x76, {0xF5}).ok);
  CHECK(memRead(0x76, 0, 1).seq == seq);
  CHECK(bus.read(0x76, {}, 1).data == Bytes({0x10}));
}

/** A sensor with a data-ready bit, set up the way the app sets up an IST8310. */
static void testSensorRules() {
  SECTION("measurement and read-to-clear rules");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x0E, KIND_REGMAP, 512) == ST_OK);
  CHECK(addDevice(0x3C, KIND_SSD1306, 0) == ST_OK);
  CHECK(request(CMD_DEV_READ_CLEAR, {0x3C}).status == ST_BAD_ARG);  // register maps only
  CHECK(request(CMD_DEV_MEASURE, {0x3C}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0F}).status == ST_NO_DEVICE);
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0E, 0x03, 0x00, 0x09, 0x00, 0x00, 0x02, 0x03}).status == ST_RANGE);  // target 0x200
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0E, 0x03, 0x00, 0x09}).status == ST_BAD_ARG);
  // Reading 0x03-0x09 clears bits 0 and 1 of register 0x02.
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0E, 0x03, 0x00, 0x09, 0x00, 0x02, 0x00, 0x03}).status == ST_OK);
  // 0x0A & 0x0F == 1 starts a measurement of 20 ms. Then: 6 bytes 0x100 -> 0x03, 0x0A &= ~0x0F,
  // 0x02 |= 0x01 if 0x0B & 0x08.
  constexpr uint32_t DELAY_US = 20000;
  Bytes ms = {0x0E};
  put16(ms, 0x0A);
  ms.insert(ms.end(), {0x0F, 0x01});
  put32(ms, DELAY_US);
  put16(ms, 0x0A);
  ms.push_back(0x0F);
  put16(ms, 0x02);
  ms.push_back(0x01);
  put16(ms, 0x0B);
  ms.push_back(0x08);
  put16(ms, 0x03);
  put16(ms, 0x100);
  ms.push_back(6);
  Bytes bad = ms;
  bad[22] = 17;
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_BAD_ARG);
  bad = ms;
  bad[20] = 0xFC;  // copy source 0x1FC + 6 runs past the end
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_RANGE);
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  CHECK(memWrite(0x0E, 0x0B, {0x0C}) == ST_OK);
  CHECK(memWrite(0x0E, 0x100, {1, 2, 3, 4, 5, 6}) == ST_OK);

  // Start, then poll the status. All times are taken from bus events, not from this thread.
  auto measure = [&](bool expectReady) {
    const sim::Result w = bus.write(0x0E, {0x0A, 0x01});
    CHECK(w.ok);
    const uint64_t delay = (uint64_t)DELAY_US * hal::TICKS_PER_US;
    for (;;) {
      const sim::Result r = bus.read(0x0E, {0x02}, 1);
      CHECK(r.ok);
      const bool ready = r.data[0] & 1;
      if (r.endTick < w.startTick + delay) CHECK(!ready);  // too early for it to be over
      if (r.startTick > w.endTick + delay) {
        CHECK(ready == expectReady);
        return us(r.startTick - w.endTick);
      }
      if (ready) return us(r.startTick - w.endTick);
    }
  };
  const uint32_t seq0 = memRead(0x0E, 0, 1).seq;
  const double seen = measure(true);
  std::printf("  data ready seen %.0f us after the write (configured %u us)\n", seen, DELAY_US);
  // Mode back to 0, the result in the data registers, and the PC sees a new memory generation.
  Mem m = memRead(0x0E, 0x02, 9);
  CHECK(m.data == Bytes({0x01, 1, 2, 3, 4, 5, 6, 0x00, 0x00}));
  CHECK(m.seq != seq0 && !(m.seq & 1));
  // Reading the status alone leaves it; reading a data register clears it, for the PC as well.
  CHECK(bus.read(0x0E, {0x02}, 1).data == Bytes({0x01}));
  CHECK(bus.read(0x0E, {0x02}, 1).data == Bytes({0x01}));
  // Status and data in one go: the status still shows the bit, then it is gone.
  CHECK(bus.read(0x0E, {0x02}, 7).data == Bytes({0x01, 1, 2, 3, 4, 5, 6}));
  CHECK(bus.read(0x0E, {0x02}, 1).data == Bytes({0x00}));
  const Mem cleared = memRead(0x0E, 0x02, 1);
  CHECK(cleared.data == Bytes({0x00}) && cleared.seq != m.seq && !(cleared.seq & 1));
  // With nothing to clear a read does not make a new generation.
  CHECK(bus.read(0x0E, {0x03}, 6).ok);
  CHECK(memRead(0x0E, 0, 1).seq == cleared.seq);

  // The result is taken when the measurement ends, not when it starts.
  CHECK(bus.write(0x0E, {0x0A, 0x01}).ok);
  CHECK(memWrite(0x0E, 0x100, {9, 8, 7, 6, 5, 4}) == ST_OK);
  for (;;) {
    m = memRead(0x0E, 0x02, 9);
    if (m.data[0] & 1) break;
    std::this_thread::yield();  // nobody talks to the device: the measurement ends on its own
  }
  CHECK(m.data == Bytes({0x01, 9, 8, 7, 6, 5, 4, 0x00, 0x00}));
  CHECK(bus.read(0x0E, {0x09}, 1).ok);  // the last register of the range clears as well
  CHECK(memRead(0x0E, 0x02, 1).data == Bytes({0x00}));

  // Without the enable bit the measurement runs, the ready bit stays 0.
  CHECK(memWrite(0x0E, 0x0B, {0x04}) == ST_OK);
  CHECK(memWrite(0x0E, 0x100, {6, 6, 6, 6, 6, 6}) == ST_OK);
  measure(false);
  CHECK(memRead(0x0E, 0x02, 9).data == Bytes({0x00, 6, 6, 6, 6, 6, 6, 0x00, 0x00}));
  CHECK(memWrite(0x0E, 0x0B, {0x0C}) == ST_OK);

  // Called off before it ends: nothing happens.
  CHECK(memWrite(0x0E, 0x100, {7, 7, 7, 7, 7, 7}) == ST_OK);
  const sim::Result start = bus.write(0x0E, {0x0A, 0x01});
  const sim::Result off = bus.write(0x0E, {0x0A, 0x00});
  if (off.endTick < start.startTick + (uint64_t)DELAY_US * hal::TICKS_PER_US) {
    const uint64_t t0 = bus.ticks();
    while (us(bus.ticks() - t0) < 2 * DELAY_US) std::this_thread::yield();
    CHECK(memRead(0x0E, 0x02, 9).data == Bytes({0x00, 6, 6, 6, 6, 6, 6, 0x00, 0x00}));
  }

  // Taken off the bus while it measures (firmware 0.17): offline is unplugged, not switched off. The measurement
  // ends all the same, the mode is back to idle and the result waits for the master. Up to 0.16 it was dropped
  // and the mode register went on saying "measuring".
  CHECK(bus.read(0x0E, {0x03}, 6).ok);
  CHECK(memWrite(0x0E, 0x100, {5, 5, 5, 5, 5, 5}) == ST_OK);
  CHECK(bus.write(0x0E, {0x0A, 0x01}).ok);
  CHECK(request(CMD_DEV_ONLINE, {0x0E, 0}).status == ST_OK);
  CHECK(!bus.read(0x0E, {0x02}, 1).ok);
  const uint64_t t3 = bus.ticks();
  while (us(bus.ticks() - t3) < 2 * DELAY_US) std::this_thread::yield();
  CHECK(memRead(0x0E, 0x02, 9).data == Bytes({0x01, 5, 5, 5, 5, 5, 5, 0x00, 0x00}));
  CHECK(request(CMD_DEV_ONLINE, {0x0E, 1}).status == ST_OK);
  CHECK(bus.read(0x0E, {0x02}, 7).data == Bytes({0x01, 5, 5, 5, 5, 5, 5}));

  // Other writes do not start one; a removed device with a measurement running is forgotten.
  CHECK(bus.write(0x0E, {0x0B, 0x0D}).ok);
  CHECK(bus.write(0x0E, {0x0A, 0x01}).ok);
  CHECK(request(CMD_DEV_REMOVE, {0x0E}).status == ST_OK);
  const uint64_t t1 = bus.ticks();
  while (us(bus.ticks() - t1) < 2 * DELAY_US) std::this_thread::yield();
  CHECK(!bus.read(0x0E, {0x02}, 1).ok);
  // Switched off again: a start is just a register write.
  CHECK(addDevice(0x0E, KIND_REGMAP, 512) == ST_OK);
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  CHECK(request(CMD_DEV_MEASURE, {0x0E}).status == ST_OK);
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0E}).status == ST_OK);
  CHECK(bus.write(0x0E, {0x0A, 0x01}).ok);
  const uint64_t t2 = bus.ticks();
  while (us(bus.ticks() - t2) < 2 * DELAY_US) std::this_thread::yield();
  CHECK(memRead(0x0E, 0x0A, 1).data == Bytes({0x01}));
}

/** A sensor with register pages and an interrupt it takes back on command, set up the way the app sets up a VL53L0X. */
/** A sensor that measures on its own for as long as it is in a continuous mode, set up the way the app sets up a QMC5883L. */
static void testRepeatingMeasurement() {
  SECTION("repeating measurement and data overrun");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x0D, KIND_REGMAP, 512) == ST_OK);
  // Reading a data register (0x00-0x05) clears data ready (bit 0) and overrun (bit 2) of the status at 0x06.
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0D, 0x00, 0x00, 0x05, 0x00, 0x06, 0x00, 0x05}).status == ST_OK);
  // While 0x09 & 0x03 == 1 there is a measurement every 20 ms: 9 bytes 0x100 -> 0x00 (data, the status without
  // the two bits, temperature), then data ready is set, and overrun when the result before was not taken.
  constexpr uint32_t PERIOD_US = 20000;
  const uint64_t period = (uint64_t)PERIOD_US * hal::TICKS_PER_US;
  Bytes ms = {0x0D};
  put16(ms, 0x09);
  ms.insert(ms.end(), {0x03, 0x01});
  put32(ms, PERIOD_US);
  put16(ms, 0x06);
  ms.push_back(0x00);
  put16(ms, 0x06);
  ms.push_back(0x01);
  put16(ms, 0x00);
  ms.push_back(0x00);
  put16(ms, 0x00);
  put16(ms, 0x100);
  ms.push_back(9);
  ms.insert(ms.end(), {0x02, 0x04});
  Bytes bad = ms;
  bad[23] = 0x04;  // no such flag
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_BAD_ARG);
  bad[23] = 0x03;  // repeating, with a start bit that never goes away
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_BAD_ARG);
  bad = ms;
  bad[5] = bad[6] = bad[7] = bad[8] = 0;  // repeating without a period
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_BAD_ARG);
  bad = ms;
  bad.push_back(0);
  CHECK(request(CMD_DEV_MEASURE, bad).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  CHECK(memWrite(0x0D, 0x100, {1, 2, 3, 4, 5, 6, 0x02, 0x34, 0x12}) == ST_OK);

  auto wait = [&](double periods) {
    const uint64_t t0 = bus.ticks();
    while (bus.ticks() - t0 < (uint64_t)(periods * period)) std::this_thread::yield();
  };
  auto status = [&] { return bus.read(0x0D, {0x06}, 1).data[0]; };
  // The six data bytes and, in the same transaction, the status after them.
  auto take = [&] {
    sim::Transfer t;
    t.segments = {{0x0D, false, {0x00}, 0}, {0x0D, true, {}, 6}, {0x0D, false, {0x06}, 0}, {0x0D, true, {}, 1}};
    return bus.transfer(t);
  };
  // The first result is there one period after the write that started it; times are taken from bus events.
  auto start = [&](uint8_t control) {
    const sim::Result w = bus.write(0x0D, {0x09, control});
    CHECK(w.ok);
    for (;;) {
      const sim::Result r = bus.read(0x0D, {0x06}, 1);
      const bool ready = r.data[0] & 1;
      if (r.endTick < w.startTick + period) CHECK(!ready);
      if (r.startTick > w.endTick + period) CHECK(ready);
      if (ready) return us(r.startTick - w.endTick);
    }
  };

  // Stand-by: nothing happens on its own.
  wait(2.5);
  CHECK(memRead(0x0D, 0, 9).data == Bytes({0, 0, 0, 0, 0, 0, 0, 0, 0}));
  std::printf("  first data ready seen %.0f us after the mode write (period %u us)\n", start(0x01), PERIOD_US);
  // Taking the data clears data ready; the flag the result brought along (bit 1) stays. A measurement that ends
  // between the two reads of this transaction shows as data ready again, never as an overrun.
  sim::Result r = take();
  CHECK(r.ok && Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({1, 2, 3, 4, 5, 6}));
  CHECK(r.data[6] == 0x02 || r.data[6] == 0x03);
  // It goes on by itself, and the PC sees whole generations of the memory.
  wait(1.5);
  CHECK(status() & 0x01);
  const Mem m = memRead(0x0D, 0, 9);
  CHECK(Bytes(m.data.begin() + 7, m.data.end()) == Bytes({0x34, 0x12}) && !(m.seq & 1));
  // Results nobody takes: overrun, until the data is read.
  wait(2.5);
  CHECK(status() == 0x07);
  CHECK(status() == 0x07);  // reading the status alone clears nothing
  r = take();
  CHECK(r.data[6] == 0x02 || r.data[6] == 0x03);
  // The flags of a result come with it: the next one has none.
  CHECK(memWrite(0x0D, 0x100, {9, 8, 7, 6, 5, 4, 0x00, 0x34, 0x12}) == ST_OK);
  wait(2.5);
  CHECK(status() == 0x05);
  CHECK(memRead(0x0D, 0, 6).data == Bytes({9, 8, 7, 6, 5, 4}));

  // Back to stand-by: the measurement in progress is dropped, the registers keep the last result.
  CHECK(bus.write(0x0D, {0x09, 0x00}).ok);
  r = take();
  CHECK(Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({9, 8, 7, 6, 5, 4}) && r.data[6] == 0x00);
  CHECK(memWrite(0x0D, 0x100, {1, 1, 1, 1, 1, 1, 0x00, 0, 0}) == ST_OK);
  wait(3);
  CHECK(memRead(0x0D, 0, 7).data == Bytes({9, 8, 7, 6, 5, 4, 0x00}));
  // The other bits of the control register do not matter, and a second mode write only moves the rhythm.
  start(0x1D);
  CHECK(bus.write(0x0D, {0x09, 0x1D}).ok);
  wait(2.5);
  CHECK(status() == 0x05);

  // Off the bus and back (firmware 0.17): the device is unplugged, not switched off. Its registers stay and it
  // goes on measuring; what it measured meanwhile is there when it is back, and the master, which sets nothing up
  // again, gets a new result every period as before. Up to 0.16 going offline dropped the measurement, the mode
  // register went on saying "continuous" and data ready never came back (VL53L1X under INAV after an unplug).
  take();
  CHECK(request(CMD_DEV_ONLINE, {0x0D, 0}).status == ST_OK);
  CHECK(!bus.read(0x0D, {0x06}, 1).ok);
  CHECK(memWrite(0x0D, 0x100, {7, 7, 7, 7, 7, 7, 0x00, 0, 0}) == ST_OK);
  wait(2.5);
  CHECK(memRead(0x0D, 0, 7).data == Bytes({7, 7, 7, 7, 7, 7, 0x05}));
  CHECK(request(CMD_DEV_ONLINE, {0x0D, 1}).status == ST_OK);
  CHECK(memRead(0x0D, 0x09, 1).data == Bytes({0x1D}));
  r = take();
  CHECK(r.ok && Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({7, 7, 7, 7, 7, 7}));
  CHECK(memWrite(0x0D, 0x100, {8, 8, 8, 8, 8, 8, 0x00, 0, 0}) == ST_OK);
  wait(1.5);
  CHECK(status() & 0x01);
  r = take();
  CHECK(Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({8, 8, 8, 8, 8, 8}));

  // A continuous mode the PC wrote while the device was offline: nothing starts by that write, the measurement
  // starts when the device goes online. The registers of a device on the bus never say "measuring" in vain.
  CHECK(bus.write(0x0D, {0x09, 0x00}).ok);
  wait(1.5);  // the measurement that was running has come due and found itself called off
  take();
  CHECK(request(CMD_DEV_ONLINE, {0x0D, 0}).status == ST_OK);
  CHECK(memWrite(0x0D, 0x09, {0x01}) == ST_OK);
  wait(2.5);
  CHECK(memRead(0x0D, 0x06, 1).data == Bytes({0x00}));
  const uint64_t on = bus.ticks();
  CHECK(request(CMD_DEV_ONLINE, {0x0D, 1}).status == ST_OK);
  for (;;) {
    const sim::Result s = bus.read(0x0D, {0x06}, 1);
    if (s.endTick < on + period) CHECK(!(s.data[0] & 1));
    if ((s.data[0] & 1) || s.startTick > on + 3 * period) {
      CHECK(s.data[0] & 1);
      break;
    }
  }

  // A rule that comes after its trigger value (firmware 0.18): a sensor with several continuous modes, where the
  // PC can only say what a mode means once it has seen it in the register. The master writes mode 2, which the
  // rule in place (mode 1) does not know: the measurement that was running is called off and nothing new starts.
  CHECK(bus.write(0x0D, {0x09, 0x02}).ok);
  wait(1.5);
  take();
  wait(2.5);
  CHECK(status() == 0x00);
  // Then the rule for mode 2 arrives, and with it the measurement starts: the first result one period later.
  Bytes mode2 = ms;
  mode2[4] = 0x02;
  CHECK(memWrite(0x0D, 0x100, {9, 9, 9, 9, 9, 9, 0x00, 0, 0}) == ST_OK);
  uint64_t sent = bus.ticks();
  CHECK(request(CMD_DEV_MEASURE, mode2).status == ST_OK);
  for (;;) {
    const sim::Result s = bus.read(0x0D, {0x06}, 1);
    if (s.endTick < sent + period) CHECK(!(s.data[0] & 1));
    if ((s.data[0] & 1) || s.startTick > sent + 3 * period) {
      CHECK(s.data[0] & 1);
      break;
    }
  }
  r = take();
  CHECK(Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({9, 9, 9, 9, 9, 9}));
  // The same rule once more while it runs (the PC changing nothing but, say, the period) restarts nothing: the
  // results keep coming, and the one that was not taken is flagged.
  CHECK(request(CMD_DEV_MEASURE, mode2).status == ST_OK);
  wait(2.5);
  CHECK(status() == 0x05);
  // A single measurement works the same way: mode 3 written under the rule for mode 2 starts nothing, the rule
  // for it does: one result, the mode back to 0, and no second one.
  CHECK(bus.write(0x0D, {0x09, 0x03}).ok);
  wait(1.5);
  take();
  wait(2.5);
  CHECK(status() == 0x00);
  Bytes single(ms.begin(), ms.begin() + 23);
  single[4] = 0x03;
  single[9] = 0x09;
  single[11] = 0x03;
  CHECK(memWrite(0x0D, 0x100, {4, 4, 4, 4, 4, 4, 0x00, 0, 0}) == ST_OK);
  sent = bus.ticks();
  CHECK(request(CMD_DEV_MEASURE, single).status == ST_OK);
  for (;;) {
    const sim::Result s = bus.read(0x0D, {0x06}, 1);
    if (s.endTick < sent + period) CHECK(!(s.data[0] & 1));
    if ((s.data[0] & 1) || s.startTick > sent + 3 * period) {
      CHECK(s.data[0] & 1);
      break;
    }
  }
  CHECK(memRead(0x0D, 0x09, 1).data == Bytes({0x00}));
  r = take();
  CHECK(Bytes(r.data.begin(), r.data.begin() + 6) == Bytes({4, 4, 4, 4, 4, 4}));
  wait(2.5);
  CHECK(status() == 0x00);
  CHECK(request(CMD_DEV_REMOVE, {0x0D}).status == ST_OK);
}

/**
 * What INAV does to the bus with a dashboard, a barometer and a compass: an unbroken stream of short writes to
 * the display, and in between a BMP280 whose forced measurements end and a QMC5883L that measures on its own.
 * Their ends are due while the bus is busy, so the bridge has them to do in the short gaps between two
 * transactions, where the next START is never far. The master is the engine's own clockwork here (transferAll),
 * its gaps sweep through every phase, and its START is as short as the bus speed allows.
 *
 * Measured with a MATEKH743 at 400 kHz and firmware 0.15: about 5 I2C errors a second with exactly this set of
 * devices. The bridge ended both measurements between two samples of the bus, was away for longer than the
 * START and the low time of the first clock, took the first address bit for the START and read 0x78 (0x3C,
 * write) as 0xF1.
 */
static void testBusyBus(uint32_t hz) {
  std::printf("measurements ending under a stream of display writes at %u kHz\n", hz / 1000);
  constexpr uint32_t BMP_US = 300, QMC_US = 250, N = 4000;
  // No longer than this may the engine be away from an idle bus: 1 us, half of what a 400 kHz master leaves.
  constexpr uint32_t BLIND_LIMIT = hal::TICKS_PER_US;
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x3C, KIND_SSD1306, 0) == ST_OK);
  CHECK(addDevice(0x77, KIND_REGMAP, 512, 1, {}, true, DEV_FLAG_AUTO_INCREMENT | DEV_FLAG_WRITE_PAIRS) == ST_OK);
  CHECK(addDevice(0x0D, KIND_REGMAP, 512) == ST_OK);
  // BMP280: mode 01 in ctrl_meas (0xF4) is a forced measurement; then the six data bytes appear and the mode is 00.
  Bytes bmp = {0x77};
  put16(bmp, 0xF4);
  bmp.insert(bmp.end(), {0x03, 0x01});
  put32(bmp, BMP_US);
  put16(bmp, 0xF4);
  bmp.push_back(0x03);
  put16(bmp, 0);
  bmp.push_back(0);
  put16(bmp, 0);
  bmp.push_back(0);
  put16(bmp, 0xF7);
  put16(bmp, 0x100);
  bmp.push_back(6);
  CHECK(request(CMD_DEV_MEASURE, bmp).status == ST_OK);
  const Bytes pressure = {0x51, 0x52, 0x53, 0x81, 0x82, 0x83};
  CHECK(memWrite(0x77, 0x100, pressure) == ST_OK);
  // QMC5883L: continuous mode, as in testRepeatingMeasurement().
  CHECK(request(CMD_DEV_READ_CLEAR, {0x0D, 0x00, 0x00, 0x05, 0x00, 0x06, 0x00, 0x05}).status == ST_OK);
  Bytes qmc = {0x0D};
  put16(qmc, 0x09);
  qmc.insert(qmc.end(), {0x03, 0x01});
  put32(qmc, QMC_US);
  put16(qmc, 0x06);
  qmc.push_back(0x00);
  put16(qmc, 0x06);
  qmc.push_back(0x01);
  put16(qmc, 0x00);
  qmc.push_back(0x00);
  put16(qmc, 0x00);
  put16(qmc, 0x100);
  qmc.push_back(9);
  qmc.insert(qmc.end(), {0x02, 0x04});
  CHECK(request(CMD_DEV_MEASURE, qmc).status == ST_OK);
  const Bytes field = {1, 2, 3, 4, 5, 6, 0x00, 0x34, 0x12};
  CHECK(memWrite(0x0D, 0x100, field) == ST_OK);
  CHECK(bus.write(0x0D, {0x09, 0x01}, hz).ok);

  enum What : uint8_t { DISPLAY_DATA, DISPLAY_CMD, BMP_CHECK, BMP_START, QMC_TAKE };
  std::vector<sim::Transfer> all;
  std::vector<What> what;
  uint32_t addresses = 0, toDisplay = 0, toBmp = 0, toQmc = 0, dataBytes = 0, cmdBytes = 0;
  for (uint32_t i = 0; i < N; i++) {
    sim::Transfer t;
    t.hz = hz;
    t.preWaitTicks = (i * 7) % 43;
    t.startHoldTicks = (uint32_t)(0.6 * hal::TICKS_PER_US * 400000 / hz);
    What w = (i & 1) ? DISPLAY_CMD : DISPLAY_DATA;
    if (i % 16 == 0) w = BMP_CHECK;
    if (i % 16 == 1) w = BMP_START;
    if (i % 16 == 9) w = QMC_TAKE;
    if (w == DISPLAY_DATA) t.segments = {{0x3C, false, {0x40, (uint8_t)i}, 0}};
    if (w == DISPLAY_CMD) t.segments = {{0x3C, false, {0x80, 0xE3}, 0}};
    if (w == BMP_CHECK) t.segments = {{0x77, false, {0xF4}, 0}, {0x77, true, {}, 1}, {0x77, false, {0xF7}, 0}, {0x77, true, {}, 6}};
    if (w == BMP_START) t.segments = {{0x77, false, {0xF4, 0x25}, 0}};
    if (w == QMC_TAKE) t.segments = {{0x0D, false, {0x06}, 0}, {0x0D, true, {}, 1}, {0x0D, false, {0x00}, 0}, {0x0D, true, {}, 6}};
    addresses += (uint32_t)t.segments.size();
    (w <= DISPLAY_CMD ? toDisplay : w == QMC_TAKE ? toQmc : toBmp) += (uint32_t)t.segments.size();
    dataBytes += w == DISPLAY_DATA;
    cmdBytes += w == DISPLAY_CMD;
    all.push_back(t);
    what.push_back(w);
  }

  const Bytes before = request(CMD_GET_STATS).data;
  hal::takeIdleGap();
  std::atomic<bool> done{false};
  std::vector<sim::Result> results;
  std::thread master([&] {
    results = bus.transferAll(all);
    done.store(true);
  });
  // Meanwhile the PC keeps the next results ready, as the app does.
  int pcWrites = 0, pcErrors = 0;
  while (!done.load()) {
    pcErrors += memWrite(0x77, 0x100, pressure) != ST_OK;
    pcErrors += memWrite(0x0D, 0x100, field) != ST_OK;
    pcWrites += 2;
  }
  master.join();
  const uint32_t blind = hal::takeIdleGap();
  const Bytes after = request(CMD_GET_STATS).data;

  // Every address was read as it was sent and acknowledged; nothing was taken for an address that was none.
  uint32_t failed = 0, unfinished = 0, noData = 0;
  for (uint32_t i = 0; i < results.size(); i++) {
    const sim::Result& r = results[i];
    if (!r.ok) {
      if (!failed++) std::printf("  first failure: transfer %u (kind %u), segment %d\n", i, what[i], r.nackSegment);
      continue;
    }
    // A forced measurement started 15 transfers ago has ended and shows as a whole; the compass always has data.
    if (what[i] == BMP_CHECK && i >= 16 && (r.data[0] != 0x24 || Bytes(r.data.begin() + 1, r.data.end()) != pressure)) unfinished++;
    if (what[i] == QMC_TAKE && (!(r.data[0] & 0x01) || Bytes(r.data.begin() + 1, r.data.end()) != Bytes(field.begin(), field.begin() + 6))) noData++;
  }
  auto transactions = [](const Bytes& stats, uint8_t addr) {
    for (size_t at = 22; at + 31 <= stats.size(); at += 31)
      if (stats[at] == addr) return get32(stats, at + 6);
    return 0xFFFFFFFFu;
  };
  std::printf("  %u transfers, %u failed; %d PC writes; longest time away from an idle bus %.2f us\n", N, failed, pcWrites, us(blind));
  CHECK(results.size() == N && failed == 0);
  CHECK(unfinished == 0 && noData == 0);
  CHECK(pcErrors == 0 && pcWrites > 0);
  CHECK(get32(after, 0) - get32(before, 0) == addresses);
  CHECK(get32(after, 4) == get32(before, 4) && get32(after, 8) == get32(before, 8));
  CHECK(transactions(after, 0x3C) - transactions(before, 0x3C) == toDisplay);
  CHECK(transactions(after, 0x77) - transactions(before, 0x77) == toBmp);
  CHECK(transactions(after, 0x0D) - transactions(before, 0x0D) == toQmc);
  const Mem state = memRead(0x3C, SSD1306_STATE, 32);
  CHECK(get32(state.data, S_DATA_COUNT) == dataBytes && get32(state.data, S_CMD_COUNT) == cmdBytes);
  CHECK(blind <= BLIND_LIMIT);
  CHECK(request(CMD_RESET).status == ST_OK);
}

static void testPagesAndWriteClear() {
  SECTION("register pages and write-to-clear rules");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x29, KIND_REGMAP, 0x300) == ST_OK);
  CHECK(addDevice(0x3C, KIND_SSD1306, 0) == ST_OK);
  CHECK(addDevice(0x57, KIND_REGMAP, 4096, 2) == ST_OK);
  CHECK(addDevice(0x58, KIND_REGMAP, 64) == ST_OK);
  CHECK(request(CMD_DEV_PAGING, {0x3C, 0xFF}).status == ST_BAD_ARG);  // register maps only
  CHECK(request(CMD_DEV_PAGING, {0x57, 0xFF}).status == ST_BAD_ARG);  // 16-bit register address
  CHECK(request(CMD_DEV_PAGING, {0x58, 0x3F}).status == ST_BAD_ARG);  // less than one page
  CHECK(request(CMD_DEV_PAGING, {0x2A, 0xFF}).status == ST_NO_DEVICE);
  CHECK(request(CMD_DEV_PAGING, {0x29, 0xFF, 0x00}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x3C}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x2A}).status == ST_NO_DEVICE);
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x29, 0x0B, 0x00, 0x01}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x29, 0x0B, 0x00, 0x01, 0x13, 0x03, 0x07}).status == ST_RANGE);  // target 0x313

  // Without pages the page register is a register like any other.
  CHECK(memWrite(0x29, 0x000, {0xA0}) == ST_OK);
  CHECK(memWrite(0x29, 0x100, {0xA1}) == ST_OK);
  CHECK(memWrite(0x29, 0x200, {0xA2}) == ST_OK);
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0xA0}));
  CHECK(bus.write(0x29, {0xFF, 0x00}).ok);

  // Register 0xFF selects the page: register r of page n is memory n * 256 + r.
  CHECK(request(CMD_DEV_PAGING, {0x29, 0xFF}).status == ST_OK);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0xA0}));
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0xA1}));
  CHECK(bus.write(0x29, {0x91, 0x3C}).ok);
  CHECK(memRead(0x29, 0x191, 1).data == Bytes({0x3C}));
  CHECK(memRead(0x29, 0x091, 1).data == Bytes({0x00}));
  // The page register is the same register on every page, and the write mask goes by the memory index.
  CHECK(bus.read(0x29, {0xFF}, 1).data == Bytes({0x01}));
  CHECK(memRead(0x29, 0x0FF, 1).data == Bytes({0x01}));
  CHECK(memRead(0x29, 0x1FF, 1).data == Bytes({0x00}));
  CHECK(memWrite(0x29, 0x120, {0x00}, SPACE_WRITE_MASK) == ST_OK);
  CHECK(bus.write(0x29, {0x20, 0x77}).ok);
  CHECK(memRead(0x29, 0x120, 1).data == Bytes({0x00}));
  CHECK(bus.write(0x29, {0xFF, 0x00}).ok);
  CHECK(bus.write(0x29, {0x20, 0x77}).ok);
  CHECK(memRead(0x29, 0x020, 1).data == Bytes({0x77}));
  // The pointer wraps inside the page; a page written in the middle of a write applies to the bytes after it.
  CHECK(memWrite(0x29, 0x1FE, {0xEE}) == ST_OK);
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.read(0x29, {0xFE}, 3).data == Bytes({0xEE, 0x01, 0xA1}));
  CHECK(bus.write(0x29, {0xFE, 0x11, 0x02, 0x22}).ok);
  CHECK(memRead(0x29, 0x1FE, 1).data == Bytes({0x11}));
  CHECK(memRead(0x29, 0x200, 1).data == Bytes({0x22}));
  // A page past the end of the memory wraps round to the pages that are there.
  CHECK(bus.write(0x29, {0xFF, 0x04}).ok);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0xA1}));
  CHECK(bus.write(0x29, {0xFF, 0x00}).ok);

  // Writing bit 0 of 0x0B clears bits 0-2 of 0x13. A measurement is started by bit 0 of 0x00 and sets bit 2 of
  // 0x13 after 5 ms; the same register number on page 1 is another register and starts nothing.
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x29, 0x0B, 0x00, 0x01, 0x13, 0x00, 0x07}).status == ST_OK);
  constexpr uint32_t DELAY_US = 5000;
  Bytes ms = {0x29};
  put16(ms, 0x00);
  ms.insert(ms.end(), {0x01, 0x01});
  put32(ms, DELAY_US);
  put16(ms, 0x00);
  ms.push_back(0x01);
  put16(ms, 0x13);
  ms.push_back(0x04);
  put16(ms, 0x00);
  ms.push_back(0x00);
  put16(ms, 0x1E);
  put16(ms, 0x2F0);
  ms.push_back(2);
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  CHECK(memWrite(0x29, 0x2F0, {0x03, 0xE8}) == ST_OK);
  CHECK(memWrite(0x29, 0x000, {0x00}) == ST_OK);

  auto wait = [](uint32_t micros) {
    const uint64_t t0 = bus.ticks();
    while (us(bus.ticks() - t0) < micros) std::this_thread::yield();
  };
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.write(0x29, {0x00, 0x01}).ok);
  CHECK(bus.write(0x29, {0xFF, 0x00}).ok);
  wait(3 * DELAY_US);
  CHECK(memRead(0x29, 0x100, 1).data == Bytes({0x01}));
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x00}));
  CHECK(bus.write(0x29, {0x00, 0x01}).ok);
  wait(3 * DELAY_US);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0x00}));
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x04}));
  CHECK(bus.read(0x29, {0x1E}, 2).data == Bytes({0x03, 0xE8}));
  // Reading does not take the interrupt back, a write without the bit does not either, the command does.
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x04}));
  CHECK(memWrite(0x29, 0x013, {0x1F}) == ST_OK);
  CHECK(bus.write(0x29, {0x0B, 0x02}).ok);
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x1F}));
  const uint32_t seq = memRead(0x29, 0, 1).seq;
  CHECK(bus.write(0x29, {0x0B, 0x01}).ok);
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x18}));
  const Mem m = memRead(0x29, 0x0B, 1);
  CHECK(m.data == Bytes({0x01}) && m.seq == seq + 2);
  // The same register number on another page is not the command.
  CHECK(memWrite(0x29, 0x013, {0x04}) == ST_OK);
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.write(0x29, {0x0B, 0x01}).ok);
  CHECK(bus.write(0x29, {0xFF, 0x00}).ok);
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x04}));

  // A start bit that only says "taken": it reads 0 right after the write, the result comes when the time is up.
  // Starting again while the measurement runs does not stop it from ending.
  Bytes early = ms;
  early.push_back(0x04);
  CHECK(request(CMD_DEV_MEASURE, early).status == ST_BAD_ARG);  // unknown flag
  early.back() = 0x01;
  CHECK(request(CMD_DEV_MEASURE, early).status == ST_OK);
  CHECK(bus.write(0x29, {0x0B, 0x01}).ok);
  CHECK(memWrite(0x29, 0x2F0, {0x00, 0x57}) == ST_OK);
  const sim::Result go = bus.write(0x29, {0x00, 0x01});
  const sim::Result bit = bus.read(0x29, {0x00}, 1);
  const sim::Result irq = bus.read(0x29, {0x13}, 1);
  CHECK(go.ok && bit.data == Bytes({0x00}));
  if (irq.endTick < go.startTick + (uint64_t)DELAY_US * hal::TICKS_PER_US) CHECK(irq.data == Bytes({0x00}));
  CHECK(bus.write(0x29, {0x00, 0x01}).ok);
  wait(3 * DELAY_US);
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x04}));
  CHECK(bus.read(0x29, {0x1E}, 2).data == Bytes({0x00, 0x57}));
  CHECK(memWrite(0x29, 0x013, {0x04}) == ST_OK);

  // Both switched off again: plain registers.
  CHECK(request(CMD_DEV_WRITE_CLEAR, {0x29}).status == ST_OK);
  CHECK(bus.write(0x29, {0x0B, 0x01}).ok);
  CHECK(bus.read(0x29, {0x13}, 1).data == Bytes({0x04}));
  CHECK(request(CMD_DEV_PAGING, {0x29}).status == ST_OK);
  CHECK(bus.write(0x29, {0xFF, 0x01}).ok);
  CHECK(bus.read(0x29, {0x00}, 1).data == Bytes({0x00}));
  CHECK(bus.read(0x29, {0xFF}, 2).data == Bytes({0x01, 0x01}));  // on to memory 0x100
}

/** 16-bit registers behind a one-byte pointer, set up the way the app sets up an LM75. */
static void testRegisterWidth() {
  SECTION("registers of more than one byte");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x48, KIND_REGMAP, 8) == ST_OK);
  CHECK(addDevice(0x3C, KIND_SSD1306, 0) == ST_OK);
  CHECK(addDevice(0x57, KIND_REGMAP, 4096, 2) == ST_OK);
  CHECK(addDevice(0x29, KIND_REGMAP, 512) == ST_OK);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x3C, 2}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x57, 2}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x48, 0}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x48, 17}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x48, 9}).status == ST_BAD_ARG);  // wider than the memory
  CHECK(request(CMD_DEV_REG_WIDTH, {0x49, 2}).status == ST_NO_DEVICE);
  // Not together with register pages, whichever comes first.
  CHECK(request(CMD_DEV_PAGING, {0x29, 0xFF}).status == ST_OK);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x29, 2}).status == ST_BAD_ARG);
  CHECK(request(CMD_DEV_PAGING, {0x29}).status == ST_OK);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x29, 2}).status == ST_OK);
  CHECK(request(CMD_DEV_PAGING, {0x29, 0xFF}).status == ST_BAD_ARG);

  // Register r is memory 2r and 2r + 1: temperature, configuration (one byte, 5 bits), THYST, TOS.
  CHECK(request(CMD_DEV_REG_WIDTH, {0x48, 2}).status == ST_OK);
  CHECK(memWrite(0x48, 0, {0x00, 0x00, 0x1F, 0x00}, SPACE_WRITE_MASK) == ST_OK);
  CHECK(memWrite(0x48, 0, {0x19, 0x80, 0x00, 0x00, 0x4B, 0x00, 0x50, 0x00}) == ST_OK);
  // A read without a pointer first: register 0. The bytes go round inside the register.
  CHECK(bus.read(0x48, {}, 2).data == Bytes({0x19, 0x80}));
  CHECK(bus.read(0x48, {0x00}, 5).data == Bytes({0x19, 0x80, 0x19, 0x80, 0x19}));
  CHECK(bus.read(0x48, {0x03}, 2).data == Bytes({0x50, 0x00}));
  // The pointer stays where it was put, and every read starts at the first byte again.
  CHECK(bus.read(0x48, {}, 1).data == Bytes({0x50}));
  CHECK(bus.read(0x48, {}, 2).data == Bytes({0x50, 0x00}));
  // Writes: both bytes of a register, one byte of a one-byte register with only some bits writable.
  CHECK(bus.write(0x48, {0x02, 0x46, 0x80}).ok);
  CHECK(bus.write(0x48, {0x01, 0xFF, 0xFF}).ok);
  CHECK(bus.write(0x48, {0x00, 0x11, 0x22}).ok);  // read-only
  CHECK(memRead(0x48, 0, 8).data == Bytes({0x19, 0x80, 0x1F, 0x00, 0x46, 0x80, 0x50, 0x00}));
  CHECK(bus.read(0x48, {0x01}, 2).data == Bytes({0x1F, 0x00}));
  // A pointer past the last register wraps round with the memory.
  CHECK(bus.read(0x48, {0x06}, 2).data == Bytes({0x46, 0x80}));
  // Back to one byte per address: a plain register map with auto-increment.
  CHECK(request(CMD_DEV_REG_WIDTH, {0x48, 1}).status == ST_OK);
  CHECK(bus.read(0x48, {0x04}, 3).data == Bytes({0x46, 0x80, 0x50}));
}

/**
 * A sensor that takes a command byte and answers in the next read, set up the way the app sets up a TeraRanger Evo:
 * three bytes of memory behind every command byte, 256 of them.
 */
static void testCommandAnswer() {
  SECTION("command and answer (TeraRanger Evo)");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x31, KIND_REGMAP, 768) == ST_OK);
  CHECK(request(CMD_DEV_REG_WIDTH, {0x31, 3}).status == ST_OK);
  // Read-only except the byte behind CHANGE_BASE_ADDR (0xA2).
  for (uint16_t at = 0; at < 768; at += 64) {
    Bytes mask(64, 0x00);
    if (at <= 0xA2 * 3 && 0xA2 * 3 < at + 64) mask[0xA2 * 3 - at] = 0xFF;
    CHECK(memWrite(0x31, at, mask, SPACE_WRITE_MASK) == ST_OK);
  }
  // 1000 mm with its CRC8 (polynomial 0x07), and the identification.
  CHECK(memWrite(0x31, 0, {0x03, 0xE8, 0xA9, 0xA1}) == ST_OK);

  // TRIGGER READING: the command in one transaction, the three bytes of the answer in the next.
  CHECK(bus.write(0x31, {0x00}).ok);
  CHECK(bus.read(0x31, {}, 3).data == Bytes({0x03, 0xE8, 0xA9}));
  // The answer stays: the sensor is free running and can be read at any time.
  CHECK(bus.read(0x31, {}, 3).data == Bytes({0x03, 0xE8, 0xA9}));
  // WHO_AM_I, then back to the distance. A command and its read may also be joined by a repeated START.
  CHECK(bus.write(0x31, {0x01}).ok);
  CHECK(bus.read(0x31, {}, 1).data == Bytes({0xA1}));
  CHECK(bus.read(0x31, {0x00}, 3).data == Bytes({0x03, 0xE8, 0xA9}));
  // The PC changes the answer in one piece between two transactions: target too far away.
  CHECK(memWrite(0x31, 0, {0xFF, 0xFF, 0x24}) == ST_OK);
  CHECK(bus.read(0x31, {}, 3).data == Bytes({0xFF, 0xFF, 0x24}));
  // CHANGE_BASE_ADDR keeps the address that follows it; nothing else can be written, and 0xFF, the last command
  // byte there is, has three bytes of its own and not those of another command.
  CHECK(bus.write(0x31, {0xA2, 0x42}).ok);
  CHECK(bus.write(0x31, {0x00, 0x12, 0x34, 0x56}).ok);
  CHECK(bus.write(0x31, {0x01, 0x00}).ok);
  CHECK(memRead(0x31, 0xA2 * 3, 3).data == Bytes({0x42, 0x00, 0x00}));
  CHECK(memRead(0x31, 0, 4).data == Bytes({0xFF, 0xFF, 0x24, 0xA1}));
  CHECK(bus.read(0x31, {0xFF}, 3).data == Bytes({0x00, 0x00, 0x00}));
  CHECK(bus.read(0x31, {0x00}, 3).data == Bytes({0xFF, 0xFF, 0x24}));
}

static void testTiming() {
  SECTION("timing");
  CHECK(request(CMD_RESET).status == ST_OK);
  TimingUs t;
  CHECK(addDevice(0x40, KIND_REGMAP, 16, 1, t) == ST_OK);
  const sim::Result plain = bus.read(0x40, {0x00}, 2);
  CHECK(plain.ok && plain.stretchTicks < 20);

  // Clock stretching: once per address (two addresses here), per written byte, per read byte.
  t.addrStretch = 150;
  t.writeStretch = 40;
  t.readStretch = 70;
  Bytes p = {0x40};
  putTiming(p, t);
  CHECK(request(CMD_DEV_SET_TIMING, p).status == ST_OK);
  const sim::Result slow = bus.read(0x40, {0x00}, 2);
  CHECK(slow.ok);
  const double expected = 2 * 150 + 1 * 40 + 2 * 70;
  const double extra = us(slow.endTick - slow.startTick) - us(plain.endTick - plain.startTick);
  std::printf("  stretch: expected %.0f us, measured %.1f us (SCL held low %.1f us)\n", expected, extra, us(slow.stretchTicks));
  CHECK(extra > expected - 5 && extra < expected + 15);

  // Busy after a write: the device does not answer for a while, like an EEPROM during its write cycle.
  t = {};
  t.busyAfterWrite = 5000;
  p = {0x40};
  putTiming(p, t);
  CHECK(request(CMD_DEV_SET_TIMING, p).status == ST_OK);
  const sim::Result written = bus.write(0x40, {0x01, 0x55});
  CHECK(written.ok);
  // The master polls inside the simulation; times are taken from bus events, not from this thread.
  sim::Result ready = bus.writeWhenReady(0x40, {0x01}, 20000);
  const double busyFor = us(ready.ackTick - written.endTick);
  const int nacked = (int)ready.attempts - 1;
  std::printf("  busy after write: 5000 us configured, answered again after %.0f us (%d polls not acknowledged)\n", busyFor, nacked);
  CHECK(ready.ok && nacked > 10 && busyFor > 4950 && busyFor < 5100);
  // A write of the register pointer alone changes nothing and does not make the device busy.
  CHECK(bus.write(0x40, {0x01}).ok);
  CHECK(bus.read(0x40, {}, 1).data == Bytes({0x55}));
  Reply s = request(CMD_GET_STATS);
  CHECK(get32(s.data, 22 + 18) == (uint32_t)nacked);

  // Power-on delay. The device goes online somewhere between sending the request and getting its answer.
  CHECK(request(CMD_DEV_ONLINE, {0x40, 0}).status == ST_OK);
  t = {};
  t.powerOn = 3000;
  p = {0x40};
  putTiming(p, t);
  CHECK(request(CMD_DEV_SET_TIMING, p).status == ST_OK);
  const uint64_t before = bus.ticks();
  CHECK(request(CMD_DEV_ONLINE, {0x40, 1}).status == ST_OK);
  const uint64_t after = bus.ticks();
  ready = bus.writeWhenReady(0x40, {0x00}, 50000);
  std::printf("  power-on delay: 3000 us configured, first answer %.0f - %.0f us after going online (%u polls)\n", us(ready.ackTick - after), us(ready.ackTick - before), ready.attempts);
  CHECK(ready.ok && ready.attempts > 1);
  CHECK(us(ready.ackTick - before) > 3000 && us(ready.ackTick - after) < 3100);

  // SDA output delay only moves the edges; the data stays correct.
  t = {};
  t.sdaDelayNs = 300;
  p = {0x40};
  putTiming(p, t);
  CHECK(request(CMD_DEV_SET_TIMING, p).status == ST_OK);
  CHECK(bus.read(0x40, {0x01}, 1).data == Bytes({0x55}));
}

static void testFaults() {
  SECTION("faults");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x40, KIND_REGMAP, 16) == ST_OK);
  auto setFault = [](uint8_t addr, uint8_t fault, uint32_t count, uint32_t of) {
    Bytes p = {addr, fault};
    put16(p, count);
    put16(p, of);
    return request(CMD_DEV_FAULT, p).status;
  };
  auto deviceStat = [](uint32_t offset) { return get32(request(CMD_GET_STATS).data, 22 + offset); };
  const uint32_t unanswered = get32(request(CMD_GET_STATS).data, 4);

  // Every time: the device is on the bus and never there.
  CHECK(setFault(0x40, FAULT_NO_ANSWER, 1, 1) == ST_OK);
  for (int i = 0; i < 20; i++) CHECK(!bus.write(0x40, {0x01, 0x55}).ok);
  CHECK(deviceStat(22) == 20 && deviceStat(6) == 0);
  CHECK(memRead(0x40, 1, 1).data == Bytes({0x00}));

  // Never: 0 of anything switches the fault off.
  CHECK(setFault(0x40, FAULT_NO_ANSWER, 0, 7) == ST_OK);
  for (int i = 0; i < 50; i++) CHECK(bus.write(0x40, {0x01, 0x55}).ok);
  CHECK(deviceStat(22) == 20 && deviceStat(6) == 50);

  // 1 of 4, at random: about a quarter of many transactions, and a transaction that is answered is complete.
  CHECK(setFault(0x40, FAULT_NO_ANSWER, 1, 4) == ST_OK);
  int silent = 0, longestAnswered = 0, run = 0;
  for (int i = 0; i < 1000; i++) {
    const sim::Result r = bus.read(0x40, {}, 1);
    if (r.ok) {
      CHECK(r.data.size() == 1);
      if (++run > longestAnswered) longestAnswered = run;
    } else {
      silent++;
      run = 0;
    }
  }
  std::printf("  no answer 1 of 4: %d of 1000 addresses not acknowledged, longest run of answers %d\n", silent, longestAnswered);
  CHECK(silent > 180 && silent < 320);
  CHECK(longestAnswered > 3);  // not simply every fourth
  CHECK(deviceStat(22) == 20u + silent);
  // Not counted as an address nobody is behind, nor as a refusal while busy.
  CHECK(get32(request(CMD_GET_STATS).data, 4) == unanswered && deviceStat(18) == 0);

  CHECK(setFault(0x40, FAULT_NO_ANSWER, 0, 0) == ST_OK);
  CHECK(setFault(0x40, FAULT_NO_ANSWER, 3, 2) == ST_BAD_ARG);
  CHECK(setFault(0x40, FAULT_NO_ANSWER, 1, 0) == ST_BAD_ARG);
  CHECK(setFault(0x40, FAULT_COUNT, 1, 2) == ST_BAD_ARG);
  CHECK(setFault(0x41, FAULT_NO_ANSWER, 1, 2) == ST_NO_DEVICE);
  CHECK(request(CMD_DEV_FAULT, {0x40, 0}).status == ST_BAD_ARG);
}

static void testSsd1306() {
  SECTION("SSD1306");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x3C, KIND_SSD1306, 0) == ST_OK);
  Mem m = memRead(0x3C, SSD1306_STATE, 32);
  CHECK(m.status == ST_OK && m.data[S_CONTRAST] == 0x7F && m.data[S_MULTIPLEX] == 63 && m.data[S_DISPLAY_ON] == 0);
  CHECK(bus.read(0x3C, {}, 1).data == Bytes({0x40}));  // status: display off

  // One command per transaction, arguments in their own transactions (how INAV drives the display).
  for (uint8_t c : {0xAE, 0xA8, 0x3F, 0x20, 0x00, 0xA1, 0xC8, 0x81, 0xCF, 0xA6, 0xAF}) CHECK(bus.write(0x3C, {0x80, c}).ok);
  m = memRead(0x3C, SSD1306_STATE, 32);
  CHECK(m.data[S_DISPLAY_ON] == 1 && m.data[S_ADDR_MODE] == 0 && m.data[S_SEG_REMAP] == 1 && m.data[S_COM_SCAN_DEC] == 1);
  CHECK(m.data[S_CONTRAST] == 0xCF && m.data[S_INVERT] == 0 && get32(m.data, S_CMD_COUNT) == 8 && m.data[S_UNKNOWN_CMDS] == 0);
  CHECK(bus.read(0x3C, {}, 1).data == Bytes({0x00}));

  // Page addressing: page 2, column 0x13, three bytes sent one per transaction.
  for (uint8_t c : {0x22, 0x00, 0x07, 0xB2, 0x03, 0x11}) CHECK(bus.write(0x3C, {0x80, c}).ok);
  for (uint8_t d : {0x01, 0x02, 0x03}) CHECK(bus.write(0x3C, {0x40, d}).ok);
  // Segment re-map is on, so column c is stored at 127 - c.
  m = memRead(0x3C, 2 * 128 + 127 - 0x15, 3);
  CHECK(m.data == Bytes({0x03, 0x02, 0x01}));

  // A command list followed by a whole frame in one transaction (how most libraries do it).
  CHECK(bus.write(0x3C, {0x00, 0xA0, 0x21, 0, 127, 0x22, 0, 7}).ok);
  Bytes fb(1 + 1024);
  fb[0] = 0x40;
  for (int i = 0; i < 1024; i++) fb[1 + i] = (uint8_t)(i * 7 + (i >> 8));
  CHECK(bus.write(0x3C, fb).ok);
  m = memRead(0x3C, 0, SSD1306_MEM);
  CHECK(m.status == ST_OK && m.data.size() == SSD1306_MEM);
  CHECK(std::memcmp(m.data.data(), fb.data() + 1, 1024) == 0);
  // Horizontal mode wrapped back to the start of the window.
  CHECK(m.data[SSD1306_STATE + S_COL] == 0 && m.data[SSD1306_STATE + S_PAGE] == 0);
  CHECK(get32(m.data, SSD1306_STATE + S_DATA_COUNT) == 1027);

  // Mixed control bytes in one transaction: command, command, then data to the end.
  CHECK(bus.write(0x3C, {0x80, 0xB7, 0x80, 0x00, 0x80, 0x10, 0x80, 0x20, 0x80, 0x02, 0x40, 0xAA, 0xBB}).ok);
  CHECK(memRead(0x3C, 7 * 128, 2).data == Bytes({0xAA, 0xBB}));
  CHECK(bus.write(0x3C, {0x00, 0xFF}).ok);  // not a command
  CHECK(memRead(0x3C, SSD1306_STATE + S_UNKNOWN_CMDS, 1).data == Bytes({1}));
  // The bytes it did not know are kept for the PC: where the next one goes, then the ring of the latest 32.
  CHECK(memRead(0x3C, SSD1306_UNKNOWN, 3).data == Bytes({1, 0xFF, 0x00}));
  Bytes odd = {0x00};
  for (int i = 0; i < 33; i++) odd.push_back(0xF0);  // 34 unknown bytes so far: the ring went round once
  odd.push_back(0xE4);
  CHECK(bus.write(0x3C, odd).ok);
  CHECK(memRead(0x3C, SSD1306_STATE + S_UNKNOWN_CMDS, 1).data == Bytes({35}));
  CHECK(memRead(0x3C, SSD1306_UNKNOWN, 5).data == Bytes({3, 0xF0, 0xF0, 0xE4, 0xF0}));
}

static void testSh110x() {
  SECTION("SH1106 / SH1107");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x3C, KIND_SH1106, 0) == ST_OK);
  CHECK(addDevice(0x3D, KIND_SH1107, 0) == ST_OK);
  Mem m = memRead(0x3C, SH1106_RAM, 32);
  CHECK(m.status == ST_OK && m.data[S_CONTRAST] == 0x80 && m.data[S_MULTIPLEX] == 63 && m.data[S_ADDR_MODE] == 2 && m.data[S_COL_END] == 131);
  m = memRead(0x3D, SH1107_RAM, 32);
  CHECK(m.status == ST_OK && m.data[S_MULTIPLEX] == 127 && m.data[S_PAGE_END] == 15 && m.data[S_DISPLAY_ON] == 0);
  // The low nibble of the status byte is what INAV tells the controllers apart by.
  CHECK(bus.read(0x3C, {}, 1).data == Bytes({0x48}));
  CHECK(bus.read(0x3D, {}, 1).data == Bytes({0x47}));

  // SH1106, driven the way INAV does it: the SSD1306 initialisation, then page / column address and data.
  CHECK(bus.write(0x3C, {0x80, 0xAE}).ok);
  CHECK(bus.write(0x3C, {0x00, 0xD4, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0xA1, 0xC8, 0xDA, 0x12, 0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF}).ok);
  m = memRead(0x3C, SH1106_RAM, 32);
  CHECK(m.data[S_DISPLAY_ON] == 1 && m.data[S_SEG_REMAP] == 1 && m.data[S_COM_SCAN_DEC] == 1 && m.data[S_CONTRAST] == 0xCF);
  CHECK(m.data[S_PRECHARGE] == 0xF1 && m.data[S_VCOMH] == 0x40 && m.data[S_COM_PINS] == 0x12);
  // 0xD4 and the charge pump command 0x8D are not SH1106 commands; their arguments are taken for commands.
  CHECK(m.data[S_UNKNOWN_CMDS] == 3);
  CHECK(memRead(0x3C, SH1106_RAM + 32, 4).data == Bytes({3, 0xD4, 0x80, 0x8D}));
  CHECK(bus.read(0x3C, {}, 1).data == Bytes({0x08}));
  // Page 2, column 2 (the first one of the panel): with re-map on, column c is stored at segment 131 - c.
  CHECK(bus.write(0x3C, {0x00, 0xB2, 0x02, 0x10}).ok);
  CHECK(bus.write(0x3C, {0x40, 0x01, 0x02, 0x03}).ok);
  CHECK(memRead(0x3C, 2 * 132 + 131 - 4, 3).data == Bytes({0x03, 0x02, 0x01}));
  // The column pointer stops at the last column and the page does not change.
  CHECK(bus.write(0x3C, {0x00, 0xA0, 0xB7, 0x02, 0x18}).ok);  // column 130
  CHECK(bus.write(0x3C, {0x40, 0x11, 0x22, 0x33, 0x44}).ok);
  CHECK(memRead(0x3C, 7 * 132 + 130, 2).data == Bytes({0x11, 0x44}));
  m = memRead(0x3C, SH1106_RAM, 32);
  CHECK(m.data[S_COL] == 131 && m.data[S_PAGE] == 7 && get32(m.data, S_DATA_COUNT) == 7);
  // The two halves of the column address are separate commands: with the pointer at the end of a row, the low
  // half alone gives a column that does not exist, which must not spoil the address the high half completes.
  CHECK(bus.write(0x3C, {0x00, 0xB0, 0x06, 0x10}).ok);
  CHECK(bus.write(0x3C, {0x40, 0x5A}).ok);
  CHECK(memRead(0x3C, 6, 1).data == Bytes({0x5A}));
  CHECK(bus.write(0x3C, {0x00, 0xB7, 0x03, 0x18}).ok);  // back to where the pointer stopped
  // The addressing modes and windows of the SSD1306 do not exist.
  CHECK(bus.write(0x3C, {0x00, 0x20, 0x21, 0x22}).ok);
  CHECK(memRead(0x3C, SH1106_RAM + S_UNKNOWN_CMDS, 1).data == Bytes({6}));
  // DC-DC control with its argument, pump voltage, read-modify-write: known.
  CHECK(bus.write(0x3C, {0x00, 0xAD, 0x8A, 0x32, 0xE0, 0xEE, 0xE3}).ok);
  m = memRead(0x3C, SH1106_RAM, 32);
  CHECK(m.data[S_CHARGE_PUMP] == 0x8A && m.data[S_UNKNOWN_CMDS] == 6);
  CHECK(memRead(0x3C, 0, SH1106_MEM).data.size() == SH1106_MEM);

  // SH1107: 16 pages, start line as a two byte command, page and vertical addressing.
  CHECK(bus.write(0x3D, {0x00, 0xAE, 0xDC, 0x05, 0xA8, 0x7F, 0xD3, 0x60, 0xAD, 0x8A, 0xC8, 0xAF}).ok);
  m = memRead(0x3D, SH1107_RAM, 32);
  CHECK(m.data[S_START_LINE] == 5 && m.data[S_MULTIPLEX] == 127 && m.data[S_OFFSET] == 0x60 && m.data[S_COM_SCAN_DEC] == 1 && m.data[S_UNKNOWN_CMDS] == 0);
  CHECK(bus.read(0x3D, {}, 1).data == Bytes({0x07}));
  CHECK(bus.write(0x3D, {0x00, 0xBF, 0x0E, 0x17}).ok);  // page 15, column 126
  CHECK(bus.write(0x3D, {0x40, 0xA1, 0xA2, 0xA3}).ok);
  CHECK(memRead(0x3D, 15 * 128 + 126, 2).data == Bytes({0xA1, 0xA3}));
  CHECK(bus.write(0x3D, {0x00, 0x21, 0xBE, 0x05, 0x10}).ok);  // vertical, page 14, column 5
  CHECK(bus.write(0x3D, {0x40, 0x01, 0x02, 0x03}).ok);
  CHECK(memRead(0x3D, 14 * 128 + 5, 1).data == Bytes({0x01}));
  CHECK(memRead(0x3D, 15 * 128 + 5, 1).data == Bytes({0x02}));
  CHECK(memRead(0x3D, 5, 1).data == Bytes({0x03}));
  m = memRead(0x3D, SH1107_RAM, 32);
  CHECK(m.data[S_ADDR_MODE] == 1 && m.data[S_COL] == 5 && m.data[S_PAGE] == 1);
  // 0x40 is a start line on the other two controllers only.
  CHECK(bus.write(0x3D, {0x00, 0x20, 0x40}).ok);
  m = memRead(0x3D, SH1107_RAM, 32);
  CHECK(m.data[S_ADDR_MODE] == 2 && m.data[S_START_LINE] == 5 && m.data[S_UNKNOWN_CMDS] == 1);
  CHECK(memRead(0x3D, 0, SH1107_MEM).data.size() == SH1107_MEM);
}

static void testPcf8574() {
  SECTION("PCF8574");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x20, KIND_PCF8574, 0) == ST_OK);
  CHECK(memRead(0x20, 0, 2).data == Bytes({0xFF, 0xFF}));
  CHECK(bus.read(0x20, {}, 1).data == Bytes({0xFF}));  // power-on: all pins high

  // The master drives P0-P3 low and leaves P4-P7 as inputs; something outside pulls P7 and P1 low.
  CHECK(bus.write(0x20, {0xF0}).ok);
  CHECK(memRead(0x20, PCF8574_LATCH, 1).data == Bytes({0xF0}));
  CHECK(memWrite(0x20, PCF8574_INPUTS, {0x7D}) == ST_OK);
  CHECK(bus.read(0x20, {}, 3).data == Bytes({0x70, 0x70, 0x70}));
  // A write does not touch what the outside world does; several bytes in one write end with the last one.
  CHECK(bus.write(0x20, {0x00, 0xAA, 0xFF}).ok);
  CHECK(memRead(0x20, 0, 2).data == Bytes({0xFF, 0x7D}));
  CHECK(bus.read(0x20, {}, 1).data == Bytes({0x7D}));
}

/** A driver that starts a measurement while one is running is counted, and the PC can see that one is running. */
static void testMeasureOverlap() {
  SECTION("measurement asked for while one is running");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x0C, KIND_REGMAP, 512) == ST_OK);
  // An AK8963: MODE = 1 in CNTL1 (0x0A) starts a measurement of 7.2 ms, then 7 bytes 0x100 -> 0x03, the mode back
  // to power-down and DRDY set in ST1 (0x02).
  Bytes ms = {0x0C};
  put16(ms, 0x0A);
  ms.insert(ms.end(), {0x0F, 0x01});
  put32(ms, 7200);
  put16(ms, 0x0A);
  ms.push_back(0x0F);
  put16(ms, 0x02);
  ms.push_back(0x01);
  put16(ms, 0x00);
  ms.push_back(0x00);
  put16(ms, 0x03);
  put16(ms, 0x100);
  ms.push_back(7);
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  const auto overlaps = [] { return get32(request(CMD_GET_STATS).data, 22 + 26); };
  const auto running = [] { return request(CMD_GET_STATS).data[22 + 30]; };
  const auto wait = [](uint32_t us) {
    const uint64_t t = bus.ticks();
    while (bus.ticks() - t < (uint64_t)us * hal::TICKS_PER_US) std::this_thread::yield();
  };
  CHECK(request(CMD_GET_STATS).data.size() == 22 + 31);
  CHECK(overlaps() == 0 && running() == 0);
  // The first trigger: a measurement runs. Other registers may be written meanwhile, and the trigger register read.
  CHECK(bus.write(0x0C, {0x0A, 0x11}).ok);
  CHECK(overlaps() == 0 && running() == 1);
  CHECK(bus.write(0x0C, {0x0C, 0x40}).ok && bus.read(0x0C, {0x0A}, 1).data == Bytes({0x11}));
  CHECK(overlaps() == 0);
  // The same trigger a millisecond later, and another mode after that: both counted.
  wait(1000);
  CHECK(bus.write(0x0C, {0x0A, 0x11}).ok);
  CHECK(overlaps() == 1 && running() == 1);
  CHECK(bus.write(0x0C, {0x0A, 0x12}).ok);
  // That mode is not the one of the rule: the measurement is off, and the trigger after it starts a new one.
  CHECK(overlaps() == 2 && running() == 0);
  CHECK(bus.write(0x0C, {0x0A, 0x11}).ok && overlaps() == 2 && running() == 1);
  // Power-down calls a measurement off, which is allowed; what is started after that is a new one.
  CHECK(bus.write(0x0C, {0x0A, 0x10}).ok);
  CHECK(overlaps() == 2 && running() == 0);
  CHECK(bus.write(0x0C, {0x0A, 0x11}).ok);
  CHECK(overlaps() == 2 && running() == 1);
  // Once it has ended (the mode is power-down again, DRDY is set) the next trigger is as it should be.
  wait(9000);
  CHECK(bus.read(0x0C, {0x02}, 1).data == Bytes({0x01}) && bus.read(0x0C, {0x0A}, 1).data == Bytes({0x10}));
  CHECK(running() == 0);
  CHECK(bus.write(0x0C, {0x0A, 0x11}).ok);
  CHECK(overlaps() == 2 && running() == 1);
  wait(9000);
  CHECK(bus.read(0x0C, {0x02}, 1).data == Bytes({0x01}));
  // A repeating measurement runs all the time: writes to its register are not counted.
  ms.push_back(0x02);
  ms[3] = 0x0F;
  ms[4] = 0x06;
  ms[11] = 0x00;
  CHECK(request(CMD_DEV_MEASURE, ms).status == ST_OK);
  CHECK(bus.write(0x0C, {0x0A, 0x16}).ok && bus.write(0x0C, {0x0A, 0x16}).ok && overlaps() == 2);
  CHECK(request(CMD_DEV_REMOVE, {0x0C}).status == ST_OK);
}

/** A DS2482-800 with three DS18B20-like thermometers, driven the way a 1-Wire driver drives it. */
static void testDs2482() {
  SECTION("DS2482 and 1-Wire");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x18, KIND_DS2482, 0) == ST_OK);
  CHECK(memRead(0x18, 0, 8).data == Bytes({0x18, 0, 0, 0, 0, 1, 0, 0}));
  CHECK(memRead(0x18, DS2482_MEM - 1, 1).status == ST_OK && memRead(0x18, DS2482_MEM, 1).status != ST_OK);

  // Two thermometers on line 0, one on line 3. A conversion takes 20 ms here and gives 21.5, 22.0 and -10.125 C;
  // until the first one the scratchpad holds the 85 C of power-on.
  const ow::Rom roms[3] = {ow::makeRom(0x28, 0x0000A1B2C3D4), ow::makeRom(0x28, 0x0000A1B2C3D5), ow::makeRom(0x28, 0x7F0102030405)};
  const uint16_t temps[3] = {0x0158, 0x0160, 0xFF5E};
  auto record = [&](int i, uint8_t channel, uint8_t flags = OWS_FLAG_PRESENT) {
    Bytes r(OW_SLAVE_SIZE, 0);
    r[OWS_FLAGS] = flags;
    r[OWS_CHANNEL] = channel;
    std::copy(roms[i].begin(), roms[i].end(), r.begin() + OWS_ROM);
    const Bytes pad = {0x50, 0x05, 0x4B, 0x46, 0x7F, 0xFF, 0x0C, 0x10};
    std::copy(pad.begin(), pad.end(), r.begin() + OWS_PAD);
    r[OWS_EEPROM] = 0x4B;      // TH 75 C
    r[OWS_EEPROM + 1] = 0x46;  // TL 70 C, as a DS18B20 comes from the factory
    r[OWS_EEPROM + 2] = 0x7F;
    r[OWS_NEXT] = (uint8_t)temps[i];
    r[OWS_NEXT + 1] = (uint8_t)(temps[i] >> 8);
    r[OWS_NEXT + 2] = 0x0C;
    r[OWS_NEXT + 3] = 0x10;
    r[OWS_WRITE_LEN] = 3;
    r[OWS_CFG_MASK] = 0x60;
    r[OWS_CFG_FIXED] = 0x1F;
    r[OWS_TEMP_SHIFT] = 4;
    r[OWS_EEPROM_MS] = 10;
    r[OWS_CONV_US] = 0x20;  // 20000 us
    r[OWS_CONV_US + 1] = 0x4E;
    return r;
  };
  CHECK(memWrite(0x18, OW_SLAVE, record(0, 0)) == ST_OK);
  CHECK(memWrite(0x18, OW_SLAVE + OW_SLAVE_SIZE, record(1, 0)) == ST_OK);
  CHECK(memWrite(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE, record(2, 3)) == ST_OK);
  CHECK(memWrite(0x18, OW_CHANNELS, {8, 3}) == ST_OK);

  ow::Master m;
  uint8_t st = 0, v = 0;
  // Device reset: RST set, the line high. Writing the configuration clears RST; the upper nibble must be the
  // complement of the lower one, anything else is taken without a word and changes nothing.
  CHECK(m.deviceReset(&st) && st == 0x18);
  CHECK(m.configure(0x01, &v) && v == 0x01);
  CHECK(bus.read(0x18, {0xE1, 0xF0}, 1).data == Bytes({0x08}));
  CHECK(bus.write(0x18, {0xD2, 0x11}).ok);
  CHECK(bus.read(0x18, {}, 1).data == Bytes({0x01}));
  // The same register for every byte of a read.
  CHECK(bus.read(0x18, {}, 3).data == Bytes({0x01, 0x01, 0x01}));
  // A command code or a pointer code the part does not know is not acknowledged.
  sim::Result r = bus.write(0x18, {0x55});
  CHECK(!r.ok && r.nackSegment == 0);
  CHECK(!bus.write(0x18, {0xE1, 0x00}).ok);
  CHECK(bus.read(0x18, {}, 1).data == Bytes({0x01}));  // the pointer stays where it was
  CHECK(bus.write(0x18, {0xE1, 0xD2}).ok && bus.read(0x18, {}, 1).data == Bytes({0xB8}));

  // Channel select: the code read back is another one; a code that is not in the table is not acknowledged.
  for (uint8_t n = 0; n < 8; n++) CHECK(m.channel(n));
  CHECK(!bus.write(0x18, {0xC3, 0xF1}).ok && !bus.write(0x18, {0xC3, 0x08}).ok);
  CHECK(bus.read(0x18, {}, 1).data == Bytes({0x87}));
  // A DS2482-100 has neither the command nor the register.
  CHECK(memWrite(0x18, OW_CHANNELS, {1}) == ST_OK);
  CHECK(!bus.write(0x18, {0xC3, 0xF0}).ok && !bus.write(0x18, {0xE1, 0xD2}).ok);
  CHECK(memWrite(0x18, OW_CHANNELS, {8}) == ST_OK);

  // The times are measured by a master whose answers lag by a different amount in every run: the limits leave room.
  // 1-Wire reset: 1WB for tRSTL + tRSTH (1184 us), presence where a device is. While 1WB is set a 1-Wire
  // command is not acknowledged and does nothing; device reset and set read pointer are taken at any time.
  bool presence = false;
  CHECK(m.channel(0) && m.reset(&presence, &st) && presence && st == 0x0A);
  CHECK(m.busyPolls >= 1);
  std::printf("  1-Wire reset: busy for %.0f us (%u status polls)\n", us(m.busyTicks), m.busyPolls);
  CHECK(us(m.busyTicks) > 1100 && us(m.busyTicks) < 1500);
  CHECK(bus.write(0x18, {0xB4}).ok);
  CHECK(!bus.write(0x18, {0xB4}).ok && !bus.write(0x18, {0xA5, 0xCC}).ok && !bus.write(0x18, {0x96}).ok && !bus.write(0x18, {0xD2, 0xE1}).ok && !bus.write(0x18, {0xC3, 0xE1}).ok);
  CHECK(bus.write(0x18, {0xE1, 0xF0}).ok);
  CHECK(bus.read(0x18, {}, 1).data[0] & 0x01);
  CHECK(m.deviceReset(&st) && st == 0x18 && m.busyPolls == 0);
  CHECK(m.configure(0x01));
  CHECK(m.channel(1) && m.reset(&presence, &st) && !presence && st == 0x08);
  CHECK(m.channel(3) && m.reset(&presence) && presence);
  // A shorted line: SD instead of PPD, the level reads low, every slot reads 0.
  CHECK(memWrite(0x18, OW_SHORTED, {0x08}) == ST_OK);
  CHECK(m.reset(&presence, &st) && !presence && st == 0x04);
  CHECK(m.readByte(v) && v == 0x00);
  CHECK(memWrite(0x18, OW_SHORTED, {0x00}) == ST_OK);
  CHECK(m.reset(&presence, &st) && presence && st == 0x0A);

  // A byte takes eight slots (8 x 69.3 us), a triplet three, a single bit one.
  CHECK(m.writeByte(0x33));
  std::printf("  1-Wire byte: busy for %.0f us (%u status polls)\n", us(m.busyTicks), m.busyPolls);
  CHECK(us(m.busyTicks) > 450 && us(m.busyTicks) < 900 && m.busyPolls >= 1);
  // Read ROM with one device on the line: its code, family first, CRC last.
  ow::Rom rom = {};
  CHECK(m.readBytes(rom.data(), 8) && rom == roms[2] && rom[0] == 0x28 && ow::crc8(rom.data(), 7) == rom[7]);
  // With two devices their codes come ANDed, bit by bit.
  CHECK(m.channel(0) && m.reset() && m.writeByte(0x33) && m.readBytes(rom.data(), 8));
  for (int i = 0; i < 8; i++) CHECK(rom[i] == (roms[0][i] & roms[1][i]));

  // Search ROM with the triplet command finds every device on the selected line and no other.
  std::vector<ow::Rom> found;
  CHECK(m.search(found) && found.size() == 2);
  CHECK(found.size() == 2 && ((found[0] == roms[0] && found[1] == roms[1]) || (found[0] == roms[1] && found[1] == roms[0])));
  CHECK(m.channel(3) && m.search(found) && found.size() == 1 && found[0] == roms[2]);
  CHECK(m.channel(5) && m.search(found) && found.empty());
  // The same search with single bits instead of triplets: read, read, write for the first bit of the code.
  bool a = false, b = false, c = false;
  CHECK(m.channel(0) && m.reset() && m.writeByte(0xF0));
  // Bit 0 of the family code 0x28 is 0 for both: they send 0, then its complement, and stay in for a 0.
  CHECK(m.bit(true, a) && m.bit(true, b) && !a && b);
  CHECK(m.bit(false, c) && !c);
  // Bit 1 is 0 as well; a master that goes the other way has lost them all: from then on the line stays high.
  CHECK(m.bit(true, a) && m.bit(true, b) && !a && b && m.bit(true, c) && c);
  CHECK(m.bit(true, a) && m.bit(true, b) && a && b);
  // A triplet reports what it read and the direction it took.
  CHECK(m.reset() && m.writeByte(0xF0) && m.command({0x78, 0x80}, &st) && (st & 0xE0) == 0x40);
  CHECK(us(m.busyTicks) > 120 && us(m.busyTicks) < 500);

  // The scratchpad after power-on: 85 C, TH, TL, configuration, and a CRC that fits.
  uint8_t pad[9] = {};
  CHECK(m.readScratchpad(roms[0], pad));
  CHECK(Bytes(pad, pad + 8) == Bytes({0x50, 0x05, 0x4B, 0x46, 0x7F, 0xFF, 0x0C, 0x10}));
  // Past the ninth byte the line stays high.
  CHECK(m.readByte(v) && v == 0xFF);
  // A device that was not matched says nothing: the line stays high.
  ow::Rom nobody = ow::makeRom(0x28, 0x123456789ABC);
  CHECK(m.select(nobody) && m.writeByte(0xBE) && m.readByte(v) && v == 0xFF);

  // Convert T for everybody on the line: read slots say 0 while it runs and 1 when it is done, 20 ms later.
  CHECK(m.selectAll() && m.writeByte(0x44));
  const uint64_t t0 = bus.ticks();
  bool level = true;
  CHECK(m.bit(true, level) && !level);
  CHECK(memRead(0x18, OW_SLAVE + OWS_STATE, 1).data == Bytes({OWS_CONVERTING}));
  uint64_t done = 0;
  for (int i = 0; i < 2000 && !done; i++) {
    CHECK(m.bit(true, level));
    if (level) done = bus.ticks();
  }
  std::printf("  conversion: done after %.1f ms\n", us(done - t0) / 1000);
  CHECK(us(done - t0) > 18500 && us(done - t0) < 21500);
  CHECK(m.readScratchpad(roms[0], pad) && pad[0] == 0x58 && pad[1] == 0x01 && pad[6] == 0x0C && pad[7] == 0x10);
  CHECK(m.readScratchpad(roms[1], pad) && pad[0] == 0x60 && pad[1] == 0x01);
  // The one on the other line was not asked and still shows 85 C.
  CHECK(m.channel(3) && m.readScratchpad(roms[2], pad) && pad[0] == 0x50 && pad[1] == 0x05);
  CHECK(memRead(0x18, OW_SLAVE + OWS_CONVERSIONS, 2).data == Bytes({1, 0}) && memRead(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_CONVERSIONS, 2).data == Bytes({0, 0}));

  // A conversion ends whether or not anybody looks: the PC sees the result with the next access of the master.
  CHECK(m.select(roms[2]) && m.writeByte(0x44));
  const uint64_t t1 = bus.ticks();
  while (bus.ticks() - t1 < 25000ull * hal::TICKS_PER_US) std::this_thread::yield();
  CHECK(m.readScratchpad(roms[2], pad) && pad[0] == 0x5E && pad[1] == 0xFF);
  // -10.125 C is below TL (70 C): this one answers an alarm search. On line 0 both are below TL as well.
  CHECK(m.search(found, 0xEC) && found.size() == 1 && found[0] == roms[2]);
  CHECK(memRead(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_STATE, 1).data == Bytes({OWS_ALARM}));

  // Write scratchpad: TH, TL and the configuration, of which only the resolution bits are kept. Copy scratchpad
  // stores them (busy for 10 ms), recall brings them back; a new conversion looks at the new limits.
  CHECK(m.select(roms[2]) && m.writeByte(0x4E) && m.writeByte(0x1E) && m.writeByte(0xE2) && m.writeByte(0xA0));
  CHECK(m.readScratchpad(roms[2], pad) && pad[2] == 0x1E && pad[3] == 0xE2 && pad[4] == 0x3F);
  CHECK(memRead(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_EEPROM, 3).data == Bytes({0x4B, 0x46, 0x7F}));
  CHECK(m.select(roms[2]) && m.writeByte(0x48) && m.bit(true, level) && !level);
  const uint64_t t2 = bus.ticks();
  done = 0;
  for (int i = 0; i < 2000 && !done; i++) {
    CHECK(m.bit(true, level));
    if (level) done = bus.ticks();
  }
  CHECK(us(done - t2) > 9000 && us(done - t2) < 11500);
  CHECK(memRead(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_EEPROM, 3).data == Bytes({0x1E, 0xE2, 0x3F}));
  CHECK(m.select(roms[2]) && m.writeByte(0x4E) && m.writeByte(0x00) && m.writeByte(0x00) && m.writeByte(0x00));
  CHECK(m.readScratchpad(roms[2], pad) && pad[2] == 0x00 && pad[4] == 0x1F);
  CHECK(m.select(roms[2]) && m.writeByte(0xB8) && m.bit(true, level) && level);
  CHECK(m.readScratchpad(roms[2], pad) && pad[2] == 0x1E && pad[3] == 0xE2 && pad[4] == 0x3F);
  // -10.125 C between -30 C and 30 C: no alarm after the next conversion.
  CHECK(m.select(roms[2]) && m.writeByte(0x44));
  for (int i = 0; i < 2000; i++) {
    CHECK(m.bit(true, level));
    if (level) break;
  }
  CHECK(m.search(found, 0xEC) && found.empty());

  // Read power supply: a parasite powered device pulls the line low. Such a device cannot say that it converts.
  CHECK(m.select(roms[2]) && m.writeByte(0xB4) && m.bit(true, level) && level);
  CHECK(memWrite(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_FLAGS, {OWS_FLAG_PRESENT | OWS_FLAG_PARASITE}) == ST_OK);
  CHECK(m.select(roms[2]) && m.writeByte(0xB4) && m.bit(true, level) && !level);
  CHECK(m.select(roms[2]) && m.writeByte(0x44) && m.bit(true, level) && level);

  // The strong pullup: SPU set before the byte that needs it, on from the end of that byte, and gone, with the
  // bit, at the next 1-Wire command.
  CHECK(m.select(roms[2]) && m.configure(0x05, &v) && v == 0x05);
  CHECK(m.writeByte(0x44));
  CHECK(bus.read(0x18, {0xE1, 0xC3}, 1).data == Bytes({0x05}));
  CHECK(m.reset() && bus.read(0x18, {0xE1, 0xC3}, 1).data == Bytes({0x01}));

  // Overdrive speed: the slots and the reset are shorter.
  CHECK(m.configure(0x09) && m.reset(&presence) && presence);
  CHECK(us(m.busyTicks) < 600);
  CHECK(m.configure(0x01));

  // A device taken off the line (the PC clears its flag) is gone with the next reset.
  CHECK(memWrite(0x18, OW_SLAVE + 2 * OW_SLAVE_SIZE + OWS_FLAGS, {0}) == ST_OK);
  CHECK(m.reset(&presence) && !presence && m.search(found) && found.empty());
  // An unknown function command: nobody answers until the next reset.
  CHECK(m.channel(0) && m.selectAll() && m.writeByte(0x99) && m.readByte(v) && v == 0xFF);
  CHECK(get32(memRead(0x18, OW_RESETS, 4).data, 0) > 20 && get32(memRead(0x18, OW_SLOTS, 4).data, 0) > 1000);
  CHECK(memRead(0x18, OW_LAST_ROM, 2).data == Bytes({0xCC, 0x99}));
  CHECK(request(CMD_DEV_REMOVE, {0x18}).status == ST_OK);
}

static void testSample() {
  SECTION("sample device (sensor without registers)");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x28, KIND_SAMPLE, 4, 0) == ST_BAD_ARG);  // no room for a sample
  CHECK(addDevice(0x28, KIND_SAMPLE, 8, 0) == ST_OK);
  // Stale mask 0x80, a new sample every 500 us, sample 1F FF 60 A0.
  CHECK(memWrite(0x28, 0, {0x80, 0x00, 0xF4, 0x01, 0x1F, 0xFF, 0x60, 0xA0}) == ST_OK);
  const uint32_t seq = memRead(0x28, 0, 1).seq;

  // Two reads back to back, the way a driver double-checks: the second one is told it got the same sample again.
  sim::Segment rd;
  rd.addr = 0x28;
  rd.read = true;
  rd.readLen = 4;
  sim::Transfer twice;
  twice.segments = {rd, rd};
  sim::Result r = bus.transfer(twice);
  CHECK(r.ok && r.data == Bytes({0x1F, 0xFF, 0x60, 0xA0, 0x9F, 0xFF, 0x60, 0xA0}));
  // 500 us later there is a new one. Every read starts at the first byte; past the sample the bus reads 0xFF.
  uint64_t t0 = bus.ticks();
  while (us(bus.ticks() - t0) < 2000) std::this_thread::yield();
  r = bus.read(0x28, {}, 6);
  CHECK(r.ok && r.data == Bytes({0x1F, 0xFF, 0x60, 0xA0, 0xFF, 0xFF}));
  t0 = bus.ticks();
  while (us(bus.ticks() - t0) < 2000) std::this_thread::yield();
  CHECK(bus.read(0x28, {}, 2).data == Bytes({0x1F, 0xFF}));

  // A slow sensor (50 ms): polling it faster than that returns stale samples until the time is up.
  CHECK(memWrite(0x28, SAMPLE_PERIOD, {0x50, 0xC3}) == ST_OK);
  t0 = bus.ticks();
  while (us(bus.ticks() - t0) < 2000) std::this_thread::yield();
  const sim::Result first = bus.read(0x28, {}, 4);
  CHECK(first.data[0] == 0x1F);
  const uint64_t period = 50000ull * hal::TICKS_PER_US;
  for (;;) {
    r = bus.read(0x28, {}, 4);
    const bool stale = r.data[0] & 0x80;
    if (r.endTick < first.startTick + period) CHECK(stale);
    if (r.startTick > first.endTick + period) {
      CHECK(!stale);
      break;
    }
    if (!stale) break;
  }
  // The PC changes the sample between two transactions; period 0 switches the stale status off.
  CHECK(memWrite(0x28, SAMPLE_PERIOD, {0x00, 0x00, 0x20, 0x01, 0x02, 0x03}) == ST_OK);
  twice.segments = {rd, rd};
  r = bus.transfer(twice);
  CHECK(r.ok && r.data == Bytes({0x20, 0x01, 0x02, 0x03, 0x20, 0x01, 0x02, 0x03}));
  // Writes are acknowledged and change nothing, not even the memory generation... apart from the PC's own writes.
  const uint32_t seq2 = memRead(0x28, 0, 1).seq;
  CHECK(seq2 != seq);
  CHECK(bus.write(0x28, {0xFF, 0x55}).ok);
  const Mem m = memRead(0x28, 0, 8);
  CHECK(m.seq == seq2 && m.data == Bytes({0x80, 0x00, 0x00, 0x00, 0x20, 0x01, 0x02, 0x03}));
}

static void testTrace() {
  SECTION("trace");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 16) == ST_OK);
  CHECK(memWrite(0x50, 5, {0x77}) == ST_OK);
  CHECK(request(CMD_TRACE, {1}).status == ST_OK);
  CHECK(bus.read(0x50, {0x05}, 1).ok);
  CHECK(!bus.write(0x22, {0x00}).ok);
  txLog.clear();
  link_->poll();
  const auto frames = parseFrames(txLog);
  CHECK(frames.size() == 1 && frames[0].cmd == EVT_TRACE);
  if (frames.size() == 1) {
    std::vector<uint32_t> e;
    for (size_t i = 4; i + 4 <= frames[0].payload.size(); i += 4) e.push_back(get32(frames[0].payload, i));
    CHECK(e.size() == 10);
    if (e.size() == 10) {
      CHECK(e[0] == ((uint32_t)TR_START << 24 | TR_FLAG_ACK << 16 | 0xA0));
      CHECK(e[2] == ((uint32_t)TR_WRITE << 24 | TR_FLAG_ACK << 16 | 0x05));
      CHECK(e[3] == ((uint32_t)TR_START << 24 | TR_FLAG_ACK << 16 | 0xA1));
      CHECK(e[5] == ((uint32_t)TR_READ << 24 | 0x77));  // the master does not acknowledge the last byte
      CHECK(e[6] == (uint32_t)TR_STOP << 24);
      CHECK(e[7] == ((uint32_t)TR_START << 24 | 0x44));
      CHECK(e[9] == (uint32_t)TR_STOP << 24);
    }
  }
  CHECK(request(CMD_TRACE, {0}).status == ST_OK);
}

/** Everything the bridge has traced since the last call. */
static std::vector<uint32_t> takeTrace() {
  txLog.clear();
  link_->poll();
  std::vector<uint32_t> e;
  for (const Frame& f : parseFrames(txLog))
    if (f.cmd == EVT_TRACE)
      for (size_t i = 4; i + 4 <= f.payload.size(); i += 4) e.push_back(get32(f.payload, i));
  return e;
}

static void testListen() {
  SECTION("listening to other devices");
  constexpr uint32_t START = (uint32_t)TR_START << 24, WR = (uint32_t)TR_WRITE << 24, RD = (uint32_t)TR_READ << 24, STOP = (uint32_t)TR_STOP << 24;
  constexpr uint32_t ACK = TR_FLAG_ACK << 16, OTHER = (TR_FLAG_ACK | TR_FLAG_OTHER) << 16;
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 16) == ST_OK);
  CHECK(memWrite(0x50, 5, {0x77}) == ST_OK);
  // A real device on the same bus: it takes two bytes of a write and refuses the third.
  sim::Peer real;
  real.readData = {0xDE, 0xAD, 0xBE};
  real.writeAcks = 2;
  bus.setPeer(0x1E, real);
  CHECK(request(CMD_TRACE, {1}).status == ST_OK);
  const uint32_t nacksBefore = get32(request(CMD_GET_STATS).data, 4);

  // The bridge watches the conversation of the master with the real device and keeps out of it.
  sim::Result r = bus.read(0x1E, {0x03}, 4);
  CHECK(r.ok && r.data == Bytes({0xDE, 0xAD, 0xBE, 0xDE}) && r.stretchTicks == 0);
  r = bus.write(0x1E, {0x01, 0x02, 0x03, 0x04});
  CHECK(!r.ok && r.stretchTicks == 0);
  CHECK(!bus.write(0x22, {0x00}).ok);
  std::vector<uint32_t> e = takeTrace();
  CHECK(e.size() == 19);
  if (e.size() == 19) {
    CHECK(e[0] == (START | OTHER | 0x3C));
    CHECK(e[2] == (WR | ACK | 0x03));
    CHECK(e[3] == (START | OTHER | 0x3D));
    CHECK(e[5] == (RD | ACK | 0xDE) && e[6] == (RD | ACK | 0xAD) && e[7] == (RD | ACK | 0xBE));
    CHECK(e[8] == (RD | 0xDE));  // the master does not acknowledge the last byte
    CHECK(e[9] == STOP);
    CHECK(e[10] == (START | OTHER | 0x3C));
    CHECK(e[12] == (WR | ACK | 0x01) && e[13] == (WR | ACK | 0x02));
    CHECK(e[14] == (WR | 0x03));  // refused by the device, the master stops
    CHECK(e[15] == STOP);
    CHECK(e[16] == (START | 0x44) && e[18] == STOP);
  }
  // Only the address nobody answered counts as unanswered.
  CHECK(get32(request(CMD_GET_STATS).data, 4) == nacksBefore + 1);

  // Listen only: the bridge does not answer for its own devices either.
  CHECK(request(CMD_LISTEN, {}).status == ST_BAD_ARG);
  CHECK(request(CMD_LISTEN, {1}).status == ST_OK);
  CHECK(request(CMD_GET_STATS).data[20] == 3);
  CHECK(!bus.read(0x50, {0x05}, 1).ok);
  e = takeTrace();
  CHECK(e.size() == 3 && e[0] == (START | 0xA0) && e[2] == STOP);
  // A real device at the address of a simulated one: its answers are traced, the simulated one stays as it was.
  sim::Peer twin;
  twin.readData = {0x11, 0x22};
  bus.setPeer(0x50, twin);
  r = bus.read(0x50, {0x05}, 2);
  CHECK(r.ok && r.data == Bytes({0x11, 0x22}) && r.stretchTicks == 0);
  CHECK(bus.write(0x50, {0x05, 0x99}).ok);
  e = takeTrace();
  CHECK(e.size() == 13);
  if (e.size() == 13) {
    CHECK(e[0] == (START | OTHER | 0xA0) && e[2] == (WR | ACK | 0x05));
    CHECK(e[3] == (START | OTHER | 0xA1) && e[5] == (RD | ACK | 0x11) && e[6] == (RD | 0x22) && e[7] == STOP);
    CHECK(e[8] == (START | OTHER | 0xA0) && e[10] == (WR | ACK | 0x05) && e[11] == (WR | ACK | 0x99) && e[12] == STOP);
  }
  CHECK(memRead(0x50, 5, 1).data == Bytes({0x77}));
  const Bytes stats = request(CMD_GET_STATS).data;
  CHECK(stats.size() >= 22 + 26 && stats[22] == 0x50 && get32(stats, 22 + 6) == 0);  // no transaction of the device

  // Back to simulating, once the real device is gone.
  bus.removePeer(0x50);
  bus.removePeer(0x1E);
  CHECK(request(CMD_LISTEN, {0}).status == ST_OK);
  r = bus.read(0x50, {0x05}, 1);
  CHECK(r.ok && r.data == Bytes({0x77}));
  // RESET ends listening too.
  CHECK(request(CMD_LISTEN, {1}).status == ST_OK);
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(request(CMD_GET_STATS).data[20] == 0);
}

static void testRecovery() {
  SECTION("recovery");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 16) == ST_OK);
  CHECK(memWrite(0x50, 0, {0x00, 0xC3}) == ST_OK);
  const uint32_t timeoutsBefore = get32(request(CMD_GET_STATS).data, 8);

  // The master disappears in the middle of a byte the device is sending (it holds SDA low for a 0 bit).
  sim::Transfer t;
  sim::Segment s;
  s.addr = 0x50;
  s.read = true;
  s.readLen = 4;
  t.segments = {s};
  t.abortAfterClocks = 9 + 3;
  bus.transfer(t);
  // Like a real device it keeps holding SDA until it is clocked, so the bus is blocked. Unlike a real device it
  // gives up after its timeout and releases the bus; a new transaction then works.
  const uint64_t t0 = bus.ticks();
  while (us(bus.ticks() - t0) < 40000) std::this_thread::yield();
  sim::Result r = bus.read(0x50, {0x01}, 1);
  CHECK(r.ok && r.data == Bytes({0xC3}));
  CHECK(get32(request(CMD_GET_STATS).data, 8) == timeoutsBefore + 1);

  // Abandoned in the middle of a write: the next START is taken as a repeated START right away.
  t.segments[0].read = false;
  t.segments[0].write = {0x02, 0x55, 0x66};
  t.abortAfterClocks = 9 + 9 + 4;
  bus.transfer(t);
  r = bus.read(0x50, {0x01}, 1);
  CHECK(r.ok && r.data == Bytes({0xC3}));
  CHECK(!(memRead(0x50, 0, 1).seq & 1));

  // START immediately followed by STOP.
  t = {};
  t.segments = {};
  bus.transfer(t);
  CHECK(bus.read(0x50, {0x01}, 1).ok);
}

/**
 * The point of the whole design: neither side ever sees half of the other side's write.
 * 32 registers always hold 32 copies of the same value; both sides rewrite them and both sides check.
 */
struct Hold {
  uint8_t status = 0xFF, state = 0xFF, lines = 0, levels = 0;
  uint32_t holds = 0, timeUs = 0, sclPulses = 0, sdaFalls = 0;
};
static Hold holdCmd(const Bytes& payload = {}) {
  const Reply r = request(CMD_HOLD, payload);
  Hold h;
  h.status = r.status;
  if (r.data.size() == 19) {
    h.state = r.data[0];
    h.lines = r.data[1];
    h.levels = r.data[2];
    h.holds = get32(r.data, 3);
    h.timeUs = get32(r.data, 7);
    h.sclPulses = get32(r.data, 11);
    h.sdaFalls = get32(r.data, 15);
  }
  return h;
}
static Bytes holdArgs(uint8_t lines, uint32_t us, int addr = -1) {
  Bytes p = {lines};
  put32(p, us);
  if (addr >= 0) p.push_back((uint8_t)addr);
  return p;
}
/** Lets simulated time pass. */
static void simWait(uint32_t usec) {
  const uint64_t t0 = bus.ticks();
  while (us(bus.ticks() - t0) < usec) std::this_thread::yield();
}
static bool holdBecomes(uint8_t state) {
  for (uint32_t t0 = millisNow(); millisNow() - t0 < 5000;) {
    if (holdCmd().state == state) return true;
    std::this_thread::yield();
  }
  return false;
}
static std::vector<uint32_t> drainTrace() {
  std::vector<uint32_t> e;
  for (;;) {
    txLog.clear();
    link_->poll();
    const auto frames = parseFrames(txLog);
    if (frames.empty()) return e;
    for (const Frame& f : frames)
      for (size_t i = 4; i + 4 <= f.payload.size(); i += 4) e.push_back(get32(f.payload, i));
  }
}

static void testHold() {
  SECTION("line hold");
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 16) == ST_OK);
  CHECK(memWrite(0x50, 0, {0x00, 0xC3}) == ST_OK);
  const auto transactions = [] { return get32(request(CMD_GET_STATS).data, 22 + 6); };
  const auto starts = [] { return get32(request(CMD_GET_STATS).data, 0); };

  Hold h = holdCmd();
  CHECK(h.status == ST_OK && h.state == HOLD_IDLE && h.levels == 3);
  const uint32_t holds0 = h.holds;
  CHECK(holdCmd({1}).status == ST_BAD_ARG);
  CHECK(holdCmd(holdArgs(0, 5000)).status == ST_BAD_ARG);
  CHECK(holdCmd(holdArgs(4, 5000)).status == ST_BAD_ARG);
  CHECK(holdCmd(holdArgs(HOLD_SDA, 999)).status == ST_BAD_ARG);
  CHECK(holdCmd(holdArgs(HOLD_SDA, 10000001)).status == ST_BAD_ARG);
  CHECK(holdCmd(holdArgs(HOLD_SDA, 5000, 0x51)).status == ST_NO_DEVICE);
  CHECK(holdCmd({0}).status == ST_OK);  // nothing to release

  // On an idle bus it begins at once and holds until it is released. The master sees the line and does not start.
  h = holdCmd(holdArgs(HOLD_SDA, 0));
  CHECK(h.status == ST_OK && h.state == HOLD_ACTIVE && h.lines == HOLD_SDA && h.levels == 2 && h.holds == holds0 + 1);
  CHECK(holdCmd(holdArgs(HOLD_SCL, 5000)).status == ST_HOLD);
  const uint32_t tr0 = transactions(), st0 = starts();
  sim::Result r = bus.read(0x50, {0x01}, 1);
  CHECK(!r.ok && r.busBusy);
  // Longer than a stalled transaction is given: a hold is not one.
  simWait(100000);
  h = holdCmd();
  CHECK(h.state == HOLD_ACTIVE && h.levels == 2 && h.timeUs >= 100000);
  // The master clocks the bus by hand: 8 pulses and the clock of a START / STOP, all counted, none answered.
  r = bus.unstick(8);
  CHECK(!r.ok);
  h = holdCmd();
  CHECK(h.state == HOLD_ACTIVE && h.sclPulses == 9 && h.sdaFalls == 0);
  // A master that talks regardless gets no acknowledge it could tell from the held line, and reaches no device.
  sim::Transfer blind;
  sim::Segment seg;
  seg.addr = 0x50;
  seg.write = {0x01, 0xAA};
  blind.segments = {seg};
  blind.ignoreBusy = true;
  bus.transfer(blind);
  h = holdCmd();
  CHECK(h.sclPulses == 9 + 28);
  CHECK(transactions() == tr0 && starts() == st0);
  CHECK(memRead(0x50, 1, 1).data == Bytes({0xC3}));
  // The devices stay reachable for the PC.
  CHECK(memWrite(0x50, 2, {0x5A}) == ST_OK);
  h = holdCmd({0});
  CHECK(h.status == ST_OK && h.state == HOLD_IDLE && h.levels == 3 && h.holds == holds0 + 1);
  // The first transaction after the release works.
  r = bus.read(0x50, {0x01}, 2);
  CHECK(r.ok && r.data == Bytes({0xC3, 0x5A}));
  CHECK(transactions() == tr0 + 2);  // the register pointer, then the read

  // A hold with an end of its own, on the clock this time; the trace has where it began and ended.
  CHECK(request(CMD_TRACE, {1}).status == ST_OK);
  h = holdCmd(holdArgs(HOLD_SCL, 2000));
  CHECK(h.status == ST_OK && h.lines == HOLD_SCL);
  CHECK(holdBecomes(HOLD_IDLE));
  h = holdCmd();
  CHECK(h.holds == holds0 + 2 && h.timeUs >= 1985 && h.timeUs < 2030 && h.levels == 3);
  std::vector<uint32_t> e = drainTrace();
  CHECK(e.size() == 4);
  if (e.size() == 4) {
    CHECK(e[0] == ((uint32_t)TR_HOLD << 24 | TR_FLAG_ACK << 16 | HOLD_SCL));
    CHECK(e[2] == ((uint32_t)TR_HOLD << 24 | HOLD_SCL));
    const double len = us((uint64_t)(e[3] - e[1]) << 8);
    CHECK(len >= 1980 && len < 2030);
  }
  CHECK(bus.read(0x50, {0x01}, 1).ok);
  drainTrace();

  // Asked for in the middle of a transaction (the device stretches the clock for 2 s): it waits for the STOP,
  // the transaction is not disturbed.
  TimingUs slow;
  slow.addrStretch = 2000000;
  Bytes tp = {0x50};
  putTiming(tp, slow);
  CHECK(request(CMD_DEV_SET_TIMING, tp).status == ST_OK);
  sim::Result during;
  std::thread master([&] { during = bus.read(0x50, {0x01}, 1); });
  while (bus.levels() & hal::SCL) std::this_thread::yield();
  h = holdCmd(holdArgs(HOLD_SDA | HOLD_SCL, 0));
  CHECK(h.status == ST_OK && h.state == HOLD_PENDING && h.holds == holds0 + 2);
  master.join();
  CHECK(during.ok && during.data == Bytes({0xC3}));
  CHECK(holdBecomes(HOLD_ACTIVE));
  h = holdCmd();
  CHECK(h.lines == (HOLD_SDA | HOLD_SCL) && h.levels == 0 && h.holds == holds0 + 3);
  // The timing of the device can be changed while the lines are held.
  tp = {0x50};
  putTiming(tp, {});
  CHECK(request(CMD_DEV_SET_TIMING, tp).status == ST_OK);
  CHECK(holdCmd({0}).state == HOLD_IDLE);
  e = drainTrace();
  size_t stop = 0, begin = 0;
  for (size_t i = 0; i < e.size(); i++) {
    if (e[i] == (uint32_t)TR_STOP << 24 && !stop) stop = i;
    if (e[i] == ((uint32_t)TR_HOLD << 24 | TR_FLAG_ACK << 16 | HOLD_SDA | HOLD_SCL) && !begin) begin = i;
  }
  CHECK(stop > 0 && begin == stop + 1);
  CHECK(request(CMD_TRACE, {0}).status == ST_OK);
  CHECK(bus.read(0x50, {0x01}, 1).ok);

  // Released while the master is in the middle of a byte it began against the held clock: the rest of that
  // byte is not taken for a transaction, and the next real one works.
  CHECK(holdCmd(holdArgs(HOLD_SCL, 0)).state == HOLD_ACTIVE);
  const uint32_t tr1 = transactions(), st1 = starts();
  std::thread stuck([&] { during = bus.transfer(blind); });
  while (holdCmd().sdaFalls == 0) std::this_thread::yield();
  CHECK(holdCmd({0}).state == HOLD_IDLE);
  stuck.join();
  CHECK(!during.ok);
  CHECK(transactions() == tr1 && starts() == st1);
  r = bus.read(0x50, {0x01}, 1);
  CHECK(r.ok && r.data == Bytes({0xC3}));

  // Armed on a device: it begins after the next transaction that device answered, not after any other.
  h = holdCmd(holdArgs(HOLD_SDA, 1000, 0x50));
  CHECK(h.status == ST_OK && h.state == HOLD_WAIT_DEVICE);
  CHECK(!bus.write(0x22, {0x00}).ok);
  simWait(500);
  CHECK(holdCmd().state == HOLD_WAIT_DEVICE);
  const uint32_t holds1 = holdCmd().holds;
  CHECK(bus.read(0x50, {0x01}, 1).ok);
  for (uint32_t t0 = millisNow(); holdCmd().holds == holds1 && millisNow() - t0 < 5000;) std::this_thread::yield();
  CHECK(holdBecomes(HOLD_IDLE));
  h = holdCmd();
  CHECK(h.holds == holds1 + 1 && h.timeUs >= 985 && h.timeUs < 1030);
  CHECK(bus.read(0x50, {0x01}, 1).ok);
  // One that still waits can be taken back.
  CHECK(holdCmd(holdArgs(HOLD_SDA, 1000, 0x50)).state == HOLD_WAIT_DEVICE);
  CHECK(holdCmd({0}).state == HOLD_IDLE);
  CHECK(bus.read(0x50, {0x01}, 1).ok);
  simWait(200);
  CHECK(holdCmd().holds == holds1 + 1);

  // A listener never drives a line; RESET lets go.
  CHECK(request(CMD_LISTEN, {1}).status == ST_OK);
  CHECK(holdCmd(holdArgs(HOLD_SDA, 0)).status == ST_BAD_ARG);
  CHECK(request(CMD_LISTEN, {0}).status == ST_OK);
  CHECK(holdCmd(holdArgs(HOLD_SDA, 0)).state == HOLD_ACTIVE);
  CHECK(request(CMD_RESET).status == ST_OK);
  h = holdCmd();
  CHECK(h.state == HOLD_IDLE && h.levels == 3);
}

static void testAtomicity(uint32_t hz) {
  std::printf("atomicity at %u kHz\n", hz / 1000);
  constexpr uint32_t N = 32;
  CHECK(request(CMD_RESET).status == ST_OK);
  CHECK(addDevice(0x50, KIND_REGMAP, 64) == ST_OK);
  CHECK(memWrite(0x50, 0, Bytes(N, 0)) == ST_OK);

  std::atomic<bool> stop{false};
  std::atomic<int> masterReads{0}, masterWrites{0}, tornForMaster{0}, masterErrors{0};
  std::thread master([&] {
    uint8_t k = 0;
    while (!stop.load()) {
      const sim::Result r = bus.read(0x50, {0x00}, N, hz);
      if (!r.ok || r.data.size() != N) masterErrors++;
      else {
        masterReads++;
        for (uint8_t v : r.data)
          if (v != r.data[0]) {
            tornForMaster++;
            break;
          }
      }
      Bytes w = {0x00};
      w.insert(w.end(), N, ++k);
      if (!bus.write(0x50, w, hz).ok) masterErrors++;
      else masterWrites++;
    }
  });

  int pcReads = 0, pcWrites = 0, tornForPc = 0, pcErrors = 0;
  uint8_t k = 0x80;
  while (masterWrites.load() < 300) {
    const Mem m = memRead(0x50, 0, N);
    if (m.status != ST_OK || m.data.size() != N) pcErrors++;
    else {
      pcReads++;
      for (uint8_t v : m.data)
        if (v != m.data[0]) {
          tornForPc++;
          break;
        }
    }
    if (memWrite(0x50, 0, Bytes(N, ++k)) != ST_OK) pcErrors++;
    else pcWrites++;
  }
  stop.store(true);
  master.join();
  std::printf("  master: %d reads, %d writes, %d torn, %d errors;  PC: %d reads, %d writes, %d torn, %d errors\n", masterReads.load(), masterWrites.load(), tornForMaster.load(), masterErrors.load(), pcReads, pcWrites,
              tornForPc, pcErrors);
  CHECK(tornForMaster.load() == 0 && tornForPc == 0);
  CHECK(masterErrors.load() == 0 && pcErrors == 0);
  CHECK(pcReads > 100 && pcWrites > 100);
}

int main() {
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  static Bridge link(engine, platform);
  link_ = &link;
  std::thread i2cCore([] { engine.run(); });

  testProtocol();
  for (uint32_t hz : {100000u, 400000u, 800000u}) testRegmap(hz);
  testWideAddress();
  testWritePairs();
  testSensorRules();
  testRepeatingMeasurement();
  for (uint32_t hz : {100000u, 400000u, 800000u}) testBusyBus(hz);
  testPagesAndWriteClear();
  testRegisterWidth();
  testCommandAnswer();
  testTiming();
  testFaults();
  testSsd1306();
  testSh110x();
  testPcf8574();
  testMeasureOverlap();
  testDs2482();
  testSample();
  testTrace();
  testListen();
  testRecovery();
  testHold();
  for (uint32_t hz : {100000u, 400000u, 800000u}) testAtomicity(hz);

  bus.stop();
  i2cCore.join();
  std::printf("%d checks, %d failed\n", checks, failures);
  return failures ? 1 : 0;
}
