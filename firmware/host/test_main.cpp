// Tests of the bridge on the PC: the real engine and protocol code against a simulated bus and I2C master.
#include <atomic>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include "bridge.h"
#include "host_link.h"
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
static const Platform platform = {hostWrite, millisNow, relax, 0, 0, 0, 0, 0};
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
  testTiming();
  testFaults();
  testSsd1306();
  testPcf8574();
  testSample();
  testTrace();
  testRecovery();
  for (uint32_t hz : {100000u, 400000u, 800000u}) testAtomicity(hz);

  bus.stop();
  i2cCore.join();
  std::printf("%d checks, %d failed\n", checks, failures);
  return failures ? 1 : 0;
}
