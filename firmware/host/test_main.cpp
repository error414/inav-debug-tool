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

static uint8_t addDevice(uint8_t addr, uint8_t kind, uint32_t memSize, uint8_t regAddrBytes = 1, const TimingUs& t = {}, bool online = true) {
  Bytes p = {addr, kind, regAddrBytes, DEV_FLAG_AUTO_INCREMENT};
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
  CHECK(r.data.size() == 24 && r.data[0] == PROTOCOL_VERSION);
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
  testTiming();
  testSsd1306();
  testTrace();
  testRecovery();
  for (uint32_t hz : {100000u, 400000u, 800000u}) testAtomicity(hz);

  bus.stop();
  i2cCore.join();
  std::printf("%d checks, %d failed\n", checks, failures);
  return failures ? 1 : 0;
}
