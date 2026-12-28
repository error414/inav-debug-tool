#include "bridge.h"
#include <new>
#include <string.h>

namespace bridge {

namespace {

inline uint16_t rd16(const uint8_t* p) { return (uint16_t)(p[0] | p[1] << 8); }
inline uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
inline void wr16(uint8_t* p, uint32_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
}
inline void wr32(uint8_t* p, uint32_t v) {
  wr16(p, v);
  wr16(p + 2, v >> 16);
}

/** Longest configurable delay; keeps the tick arithmetic far away from overflow. */
constexpr uint32_t MAX_DELAY_US = 10000000;
/** Shortest line hold with an end of its own. */
constexpr uint32_t MIN_HOLD_US = 1000;
constexpr uint32_t TIMING_BYTES = 24;
constexpr uint32_t TRACE_PER_FRAME = 256;
constexpr uint32_t STATS_PER_DEVICE = 31;
/**
 * Largest memory write applied in one piece. The I2C core copies it between two polls of the bus, so it has to
 * stay well below the time between a START condition and the first clock edge (0.6 us at 400 kHz).
 */
constexpr uint32_t MAX_ATOMIC_WRITE = 64;

}  // namespace

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF). */
uint16_t crc16(const uint8_t* data, size_t len, uint16_t crc) {
  for (size_t i = 0; i < len; i++) {
    crc ^= (uint16_t)data[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (uint16_t)(crc << 1) ^ 0x1021 : (uint16_t)(crc << 1);
  }
  return crc;
}

// ---------------------------------------------------------------------------------------------------------------
// framing
// ---------------------------------------------------------------------------------------------------------------

void Bridge::feed(const uint8_t* data, size_t len) {
  for (size_t i = 0; i < len; i++) {
    const uint8_t b = data[i];
    switch (rxState_) {
      case 0:
        if (b == SYNC1) rxState_ = 1;
        break;
      case 1:
        rxState_ = b == SYNC2 ? 2 : b == SYNC1 ? 1 : 0;
        rxPos_ = 0;
        break;
      case 2:  // cmd, seq, len
        rxHead_[rxPos_++] = b;
        if (rxPos_ == 4) {
          rxLen_ = rd16(rxHead_ + 2);
          rxPos_ = 0;
          if (rxLen_ > MAX_PAYLOAD) rxState_ = 0;
          else rxState_ = rxLen_ ? 3 : 4;
        }
        break;
      case 3:
        rx_[rxPos_++] = b;
        if (rxPos_ == rxLen_) {
          rxPos_ = 0;
          rxState_ = 4;
        }
        break;
      case 4:
        rxCrc_[rxPos_++] = b;
        if (rxPos_ == 2) {
          rxState_ = 0;
          const uint16_t crc = crc16(rx_, rxLen_, crc16(rxHead_, 4));
          if (crc == rd16(rxCrc_)) handle(rxHead_[0], rxHead_[1], rx_, rxLen_);
        }
        break;
    }
  }
}

/** Sends tx_[6 .. 6 + len) as the payload. */
void Bridge::send(uint8_t cmd, uint8_t seq, uint32_t len) {
  tx_[0] = SYNC1;
  tx_[1] = SYNC2;
  tx_[2] = cmd;
  tx_[3] = seq;
  wr16(tx_ + 4, len);
  wr16(tx_ + 6 + len, crc16(tx_ + 2, 4 + len));
  pf_.write(tx_, 8 + len);
}

/** Response: status byte followed by `dataLen` bytes already placed at tx_ + 7. */
void Bridge::reply(uint8_t cmd, uint8_t seq, Status st, uint32_t dataLen) {
  tx_[6] = st;
  send(cmd | RESPONSE, seq, 1 + dataLen);
}

void Bridge::poll() {
  if (!engine_.traceOn()) return;
  uint32_t entries[TRACE_PER_FRAME];
  const uint32_t n = engine_.readTrace(entries, TRACE_PER_FRAME);
  if (!n) return;
  wr32(tx_ + 6, engine_.traceDropped());
  for (uint32_t i = 0; i < n; i++) wr32(tx_ + 10 + 4 * i, entries[i]);
  send(EVT_TRACE, evtSeq_++, 4 + 4 * n);
}

// ---------------------------------------------------------------------------------------------------------------
// devices
// ---------------------------------------------------------------------------------------------------------------

/** Runs `op` on the I2C core, between two bus transactions. False when the bus never went idle. */
bool Bridge::exec(Op& op, uint32_t timeoutMs) {
  engine_.post(&op);
  const uint32_t t0 = pf_.millis();
  for (;;) {
    if (engine_.done()) return true;
    if ((uint32_t)(pf_.millis() - t0) > timeoutMs) {
      if (engine_.cancel()) return false;
      // The I2C core picked it up at the last moment and finishes within microseconds.
      while (!engine_.done()) pf_.relax();
      return true;
    }
    pf_.relax();
  }
}

Device* Bridge::find(uint8_t addr) const {
  for (Device* d : devices_)
    if (d && d->addr == addr) return d;
  return nullptr;
}

void Bridge::destroy(Device* d) {
  delete[] d->mem;
  delete[] d->wmask;
  delete d;
}

bool Bridge::removeAll() {
  for (Device*& d : devices_) {
    if (!d) continue;
    Op op;
    op.type = OP_INSTALL;
    op.addr = d->addr;
    if (!exec(op)) return false;
    destroy(d);
    d = nullptr;
  }
  return true;
}

/** Lets go of the lines, or takes back a hold that waits. False: the I2C core did not follow. */
bool Bridge::holdEnd() {
  engine_.holdRelease();
  const uint32_t t0 = pf_.millis();
  while (engine_.holdState() != HOLD_IDLE) {
    if ((uint32_t)(pf_.millis() - t0) > 200) return false;
    pf_.relax();
  }
  return true;
}

/** addrStretch, writeStretch, readStretch, busyAfterWrite, powerOn in microseconds, sdaDelay in nanoseconds. */
bool Bridge::readTiming(const uint8_t* p, Timing& t) {
  const uint32_t us[5] = {rd32(p), rd32(p + 4), rd32(p + 8), rd32(p + 12), rd32(p + 16)};
  const uint32_t sdaNs = rd32(p + 20);
  for (uint32_t v : us)
    if (v > MAX_DELAY_US) return false;
  if (sdaNs > 100000) return false;
  t.addrStretch = us[0] * hal::TICKS_PER_US;
  t.writeStretch = us[1] * hal::TICKS_PER_US;
  t.readStretch = us[2] * hal::TICKS_PER_US;
  t.busyAfterWrite = (uint64_t)us[3] * hal::TICKS_PER_US;
  t.powerOn = (uint64_t)us[4] * hal::TICKS_PER_US;
  t.sdaDelay = (uint32_t)((uint64_t)sdaNs * hal::TICKS_PER_US / 1000);
  return true;
}

void Bridge::handle(uint8_t cmd, uint8_t seq, const uint8_t* p, uint32_t len) {
  uint8_t* out = tx_ + 7;

  switch (cmd) {
    case CMD_HELLO: {
      out[0] = PROTOCOL_VERSION;
      out[1] = FW_MAJOR;
      out[2] = FW_MINOR;
      out[3] = pf_.chip;
      wr16(out + 4, pf_.cpuMhz);
      out[6] = pf_.sdaPin;
      out[7] = pf_.sclPin;
      wr16(out + 8, MAX_PAYLOAD);
      wr16(out + 10, MAX_MEM);
      out[12] = MAX_DEVICES;
      out[13] = KIND_COUNT;
      wr32(out + 14, pf_.baud);
      wr32(out + 18, hal::TICKS_PER_US);
      wr16(out + 22, MAX_ATOMIC_WRITE);
      return reply(cmd, seq, ST_OK, 24);
    }

    case CMD_RESET: {
      engine_.setTrace(false);
      holdEnd();
      if (!removeAll()) return reply(cmd, seq, ST_BUSY);
      engine_.setListenOnly(false);  // only now: no device is left that could start answering
      uint32_t scratch[64];
      while (engine_.readTrace(scratch, 64)) {
      }
      return reply(cmd, seq, ST_OK);
    }

    case CMD_GET_STATS: {
      wr32(out, engine_.starts);
      wr32(out + 4, engine_.addrNacks);
      wr32(out + 8, engine_.timeouts);
      wr32(out + 12, engine_.traceDropped());
      wr32(out + 16, pf_.millis());
      out[20] = (engine_.traceOn() ? 1 : 0) | (engine_.listenOnly() ? 2 : 0);
      uint32_t n = 0;
      uint8_t* q = out + 22;
      for (Device* d : devices_) {
        if (!d) continue;
        q[0] = d->addr;
        q[1] = d->online;
        wr32(q + 2, d->seq.load(std::memory_order_acquire));
        wr32(q + 6, d->transactions);
        wr32(q + 10, d->bytesWritten);
        wr32(q + 14, d->bytesRead);
        wr32(q + 18, d->busyNacks);
        wr32(q + 22, d->faultNacks);
        wr32(q + 26, d->measOverlaps);
        q[30] = d->measure.enabled && measuring(d, d->mem[d->measure.trigReg]);
        q += STATS_PER_DEVICE;
        n++;
      }
      out[21] = (uint8_t)n;
      return reply(cmd, seq, ST_OK, 22 + STATS_PER_DEVICE * n);
    }

    case CMD_TRACE: {
      if (len != 1) return reply(cmd, seq, ST_BAD_ARG);
      if (p[0] && !engine_.traceOn()) {
        // What was left in the ring when the trace was switched off is the torn end of an old transaction.
        uint32_t scratch[64];
        while (engine_.readTrace(scratch, 64)) {
        }
      }
      engine_.setTrace(p[0] != 0);
      return reply(cmd, seq, ST_OK);
    }

    case CMD_LISTEN: {
      // on: the bridge acknowledges nothing, its devices included, and only watches the bus
      if (len != 1) return reply(cmd, seq, ST_BAD_ARG);
      if (p[0]) holdEnd();  // a listener never drives a line
      engine_.setListenOnly(p[0] != 0);
      // The I2C core reads the switch with every address byte. Wait for the bus to go idle, so that the answer
      // means "from the next transaction on".
      Op op;
      exec(op);
      return reply(cmd, seq, ST_OK);
    }

    case CMD_HOLD: {
      // nothing: only the state. One byte 0: release (or take back a hold that waits). Otherwise lines u8
      // (bit 0 SDA, bit 1 SCL), duration in us u32 (0 = until released), optionally the address of a device:
      // the hold then begins after the next transaction in which that device answered.
      if (len != 0 && len != 1 && len != 5 && len != 6) return reply(cmd, seq, ST_BAD_ARG);
      if (len == 1) {
        if (p[0]) return reply(cmd, seq, ST_BAD_ARG);
        if (!holdEnd()) return reply(cmd, seq, ST_BUSY);
      } else if (len >= 5) {
        const uint32_t us = rd32(p + 1);
        if (p[0] < 1 || p[0] > (HOLD_SDA | HOLD_SCL) || (us && us < MIN_HOLD_US) || us > MAX_DELAY_US) return reply(cmd, seq, ST_BAD_ARG);
        if (engine_.listenOnly()) return reply(cmd, seq, ST_BAD_ARG);
        if (len == 6 && !find(p[5])) return reply(cmd, seq, ST_NO_DEVICE);
        if (!engine_.holdStart(p[0], (uint64_t)us * hal::TICKS_PER_US, len == 6 ? p[5] : -1)) return reply(cmd, seq, ST_HOLD);
        if (len == 5) {
          // On an idle bus it begins at once, and the answer says so. A busy bus is not waited for.
          const uint32_t t0 = pf_.millis();
          while (engine_.holdState() == HOLD_PENDING && (uint32_t)(pf_.millis() - t0) < 20) pf_.relax();
        }
      }
      while (engine_.holdState() == HOLD_STARTING) pf_.relax();
      // state u8, lines u8, levels u8, holds u32, then for the running or the last hold: time in us u32 (in steps
      // of 256 ticks, so it may read a step short),
      // falling edges of SCL u32, falling edges of SDA u32
      const uint32_t state = engine_.holdState();
      out[0] = (uint8_t)state;
      out[1] = engine_.holdLines();
      out[2] = pf_.lines ? pf_.lines() : 0x80;
      wr32(out + 3, engine_.holds);
      const uint64_t us = (uint64_t)engine_.holdTime256 * 256 / hal::TICKS_PER_US;
      wr32(out + 7, state == HOLD_PENDING || state == HOLD_WAIT_DEVICE ? 0 : us > 0xFFFFFFFFu ? 0xFFFFFFFFu : (uint32_t)us);
      wr32(out + 11, engine_.holdSclPulses);
      wr32(out + 15, engine_.holdSdaFalls);
      return reply(cmd, seq, ST_OK, 19);
    }

    case CMD_DEV_ADD: {
      // addr, kind, regAddrBytes, flags, memSize u16, timing
      if (len != 6 + TIMING_BYTES) return reply(cmd, seq, ST_BAD_ARG);
      const uint8_t addr = p[0], kind = p[1];
      const uint32_t memSize = isOled(kind) ? oledMemSize(kind) : kind == KIND_PCF8574 ? PCF8574_MEM : kind == KIND_DS2482 ? DS2482_MEM : rd16(p + 4);
      // 0x00-0x07 and 0x78-0x7F are reserved by the I2C specification.
      if (addr < 0x08 || addr > 0x77 || kind >= KIND_COUNT || p[2] > 2 || memSize == 0 || memSize > MAX_MEM) return reply(cmd, seq, ST_BAD_ARG);
      if (kind == KIND_SAMPLE && memSize <= SAMPLE_DATA) return reply(cmd, seq, ST_BAD_ARG);
      if ((p[3] & DEV_FLAG_WRITE_PAIRS) && p[2] != 1) return reply(cmd, seq, ST_BAD_ARG);
      Timing timing;
      if (!readTiming(p + 6, timing)) return reply(cmd, seq, ST_BAD_ARG);
      if (find(addr)) return reply(cmd, seq, ST_EXISTS);
      Device** slot = nullptr;
      for (Device*& d : devices_)
        if (!d) {
          slot = &d;
          break;
        }
      if (!slot) return reply(cmd, seq, ST_NO_MEM);

      Device* d = new (std::nothrow) Device();
      if (d) {
        d->mem = new (std::nothrow) uint8_t[memSize];
        d->wmask = new (std::nothrow) uint8_t[memSize];
      }
      if (!d || !d->mem || !d->wmask) {
        if (d) destroy(d);
        return reply(cmd, seq, ST_NO_MEM);
      }
      d->addr = addr;
      d->kind = kind;
      d->regAddrBytes = p[2];
      d->flags = p[3];
      d->memSize = memSize;
      d->timing = timing;
      memset(d->wmask, 0xFF, memSize);
      if (kind == KIND_SSD1306) ssd1306Reset(d->mem);
      else if (isOled(kind)) {
        sh110xReset(d->mem, kind);
        d->oledState = (uint16_t)(memSize - OLED_TAIL);
        d->oledCols = kind == KIND_SH1106 ? SH1106_COLS : 128;
        d->oledPages = kind == KIND_SH1107 ? SH1107_PAGES : 8;
      }
      else if (kind == KIND_DS2482) ds2482Reset(d->mem);
      else memset(d->mem, kind == KIND_PCF8574 ? 0xFF : 0, memSize);  // PCF8574: all pins high after power-on

      Op op;
      op.type = OP_INSTALL;
      op.addr = addr;
      op.dev = d;
      if (!exec(op)) {
        destroy(d);
        return reply(cmd, seq, ST_BUSY);
      }
      *slot = d;
      wr16(out, memSize);
      return reply(cmd, seq, ST_OK, 2);
    }

    case CMD_DEV_REMOVE: {
      if (len != 1) return reply(cmd, seq, ST_BAD_ARG);
      for (Device*& d : devices_) {
        if (!d || d->addr != p[0]) continue;
        if (engine_.holdState() == HOLD_WAIT_DEVICE) holdEnd();  // it may wait for this very device
        Op op;
        op.type = OP_INSTALL;
        op.addr = d->addr;
        if (!exec(op)) return reply(cmd, seq, ST_BUSY);
        destroy(d);
        d = nullptr;
        return reply(cmd, seq, ST_OK);
      }
      return reply(cmd, seq, ST_NO_DEVICE);
    }

    case CMD_DEV_SET_TIMING: {
      if (len != 1 + TIMING_BYTES) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      Timing timing;
      if (!readTiming(p + 1, timing)) return reply(cmd, seq, ST_BAD_ARG);
      Op op;
      op.type = OP_COPY;
      op.dst = (uint8_t*)&d->timing;
      op.src = (const uint8_t*)&timing;
      op.len = sizeof(Timing);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_ONLINE: {
      if (len != 2) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      Op op;
      op.type = OP_ONLINE;
      op.dev = d;
      op.flag = p[1] != 0;
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_READ_CLEAR: {
      // addr, then per rule: first u16, last u16, target u16, mask u8. Replaces all rules of the device.
      if (len < 1 || (len - 1) % 7 || (len - 1) / 7 > MAX_READ_CLEAR) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      if (d->kind != KIND_REGMAP) return reply(cmd, seq, ST_BAD_ARG);
      ReadClearSet set;
      set.count = (uint8_t)((len - 1) / 7);
      for (uint32_t i = 0; i < set.count; i++) {
        const uint8_t* q = p + 1 + 7 * i;
        ReadClear& r = set.rules[i];
        r.first = rd16(q);
        r.last = rd16(q + 2);
        r.target = rd16(q + 4);
        r.mask = q[6];
        if (r.first > r.last || r.last >= d->memSize || r.target >= d->memSize) return reply(cmd, seq, ST_RANGE);
      }
      Op op;
      op.type = OP_COPY;
      op.dst = (uint8_t*)&d->readClear;
      op.src = (const uint8_t*)&set;
      op.len = sizeof(ReadClearSet);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_MEASURE: {
      // addr alone switches it off; otherwise addr, trigReg u16, trigMask, trigValue, delayUs u32, clearReg u16,
      // clearMask, setReg u16, setMask, condReg u16, condMask, copyDst u16, copySrc u16, copyLen,
      // optionally flags (bit 0: the clear bits are cleared at the start, not at the end; bit 1: it repeats while
      // the trigger value stays) and after them the overrun mask (bits of setReg set when a result was not taken)
      if (len != 1 && (len < 23 || len > 25)) return reply(cmd, seq, ST_BAD_ARG);
      if (len >= 24 && (p[23] & ~3)) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      if (d->kind != KIND_REGMAP) return reply(cmd, seq, ST_BAD_ARG);
      Measure ms;
      if (len >= 23) {
        ms.enabled = true;
        ms.clearAtStart = len >= 24 && (p[23] & 1);
        ms.repeat = len >= 24 && (p[23] & 2);
        ms.overMask = len >= 25 ? p[24] : 0;
        ms.trigReg = rd16(p + 1);
        ms.trigMask = p[3];
        ms.trigValue = p[4];
        const uint32_t delayUs = rd32(p + 5);
        ms.clearReg = rd16(p + 9);
        ms.clearMask = p[11];
        ms.setReg = rd16(p + 12);
        ms.setMask = p[14];
        ms.condReg = rd16(p + 15);
        ms.condMask = p[17];
        ms.copyDst = rd16(p + 18);
        ms.copySrc = rd16(p + 20);
        ms.copyLen = p[22];
        if (delayUs > MAX_DELAY_US || ms.copyLen > MAX_MEASURE_COPY) return reply(cmd, seq, ST_BAD_ARG);
        // A repeating measurement needs a period, and a trigger value that can go away to end it.
        if (ms.repeat && (delayUs == 0 || ms.clearAtStart)) return reply(cmd, seq, ST_BAD_ARG);
        const uint32_t size = d->memSize;
        if (ms.trigReg >= size || ms.clearReg >= size || ms.setReg >= size || ms.condReg >= size || (uint32_t)ms.copyDst + ms.copyLen > size || (uint32_t)ms.copySrc + ms.copyLen > size)
          return reply(cmd, seq, ST_RANGE);
        ms.delay = (uint64_t)delayUs * hal::TICKS_PER_US;
      }
      Op op;
      op.type = OP_MEASURE;
      op.dev = d;
      op.dst = (uint8_t*)&d->measure;
      op.src = (const uint8_t*)&ms;
      op.len = sizeof(Measure);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_FAULT: {
      // addr, fault type, count u16, of u16: the fault happens at random, `count` times out of `of`. 0 of anything
      // (also 0 of 0) switches it off.
      if (len != 6) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      const uint32_t count = rd16(p + 2), of = rd16(p + 4);
      if (p[1] >= FAULT_COUNT || count > of) return reply(cmd, seq, ST_BAD_ARG);
      Faults faults = d->faults;  // only this core writes the configuration, through the mailbox
      faults.noAnswerBelow = count ? (uint32_t)(((uint64_t)count << 31) / of) : 0;
      Op op;
      op.type = OP_COPY;
      op.dst = (uint8_t*)&d->faults;
      op.src = (const uint8_t*)&faults;
      op.len = sizeof(Faults);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_WRITE_CLEAR: {
      // addr, then per rule: reg u16, mask u8, target u16, target mask u8. Replaces all rules of the device.
      if (len < 1 || (len - 1) % 6 || (len - 1) / 6 > MAX_WRITE_CLEAR) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      if (d->kind != KIND_REGMAP) return reply(cmd, seq, ST_BAD_ARG);
      WriteClearSet set;
      set.count = (uint8_t)((len - 1) / 6);
      for (uint32_t i = 0; i < set.count; i++) {
        const uint8_t* q = p + 1 + 6 * i;
        WriteClear& w = set.rules[i];
        w.reg = rd16(q);
        w.mask = q[2];
        w.target = rd16(q + 3);
        w.targetMask = q[5];
        if (w.reg >= d->memSize || w.target >= d->memSize) return reply(cmd, seq, ST_RANGE);
      }
      Op op;
      op.type = OP_COPY;
      op.dst = (uint8_t*)&d->writeClear;
      op.src = (const uint8_t*)&set;
      op.len = sizeof(WriteClearSet);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_PAGING: {
      // addr alone switches it off; otherwise addr, page register u8
      if (len != 1 && len != 2) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      // Pages are 256 registers each, so the register address has one byte and page 0 must be there in full.
      if (d->kind != KIND_REGMAP || d->regAddrBytes != 1 || d->memSize < 256) return reply(cmd, seq, ST_BAD_ARG);
      if (len == 2 && d->regWidth > 1) return reply(cmd, seq, ST_BAD_ARG);
      Paging paging;
      if (len == 2) {
        paging.enabled = true;
        paging.reg = p[1];
      }
      Op op;
      op.type = OP_COPY;
      op.dst = (uint8_t*)&d->paging;
      op.src = (const uint8_t*)&paging;
      op.len = sizeof(Paging);
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_DEV_REG_WIDTH: {
      // addr, bytes per register address (1 = plain register map)
      if (len != 2 || p[1] < 1 || p[1] > MAX_REG_WIDTH) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      if (p[1] > 1) {
        const bool plain = d->kind == KIND_REGMAP && d->regAddrBytes == 1 && (d->flags & DEV_FLAG_AUTO_INCREMENT) && !(d->flags & DEV_FLAG_WRITE_PAIRS) && !d->paging.enabled;
        if (!plain || d->memSize < p[1]) return reply(cmd, seq, ST_BAD_ARG);
      }
      Op op;
      op.type = OP_COPY;
      op.dst = &d->regWidth;
      op.src = p + 1;
      op.len = 1;
      return reply(cmd, seq, exec(op) ? ST_OK : ST_BUSY);
    }

    case CMD_MEM_WRITE: {
      // addr, space, offset u16, data
      if (len < 5) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      const uint32_t off = rd16(p + 2), n = len - 4;
      if (p[1] > SPACE_WRITE_MASK || n > MAX_ATOMIC_WRITE) return reply(cmd, seq, ST_BAD_ARG);
      if (off + n > d->memSize) return reply(cmd, seq, ST_RANGE);
      Op op;
      op.type = OP_COPY;
      op.src = p + 4;
      op.len = n;
      if (p[1] == SPACE_MEM) {
        op.dev = d;  // under the sequence lock
        op.dst = d->mem + off;
      } else op.dst = d->wmask + off;
      if (!exec(op)) return reply(cmd, seq, ST_BUSY);
      wr32(out, d->seq.load(std::memory_order_acquire));
      return reply(cmd, seq, ST_OK, 4);
    }

    case CMD_MEM_READ: {
      // addr, space, offset u16, len u16, ifNotSeq u32
      if (len != 10) return reply(cmd, seq, ST_BAD_ARG);
      Device* d = find(p[0]);
      if (!d) return reply(cmd, seq, ST_NO_DEVICE);
      const uint32_t off = rd16(p + 2), n = rd16(p + 4), ifNot = rd32(p + 6);
      if (p[1] > SPACE_WRITE_MASK) return reply(cmd, seq, ST_BAD_ARG);
      if (off + n > d->memSize || n + 5 > MAX_PAYLOAD) return reply(cmd, seq, ST_RANGE);
      if (p[1] == SPACE_WRITE_MASK) {
        wr32(out, d->seq.load(std::memory_order_acquire));
        memcpy(out + 4, d->wmask + off, n);
        return reply(cmd, seq, ST_OK, 4 + n);
      }
      // Sequence lock: copy, then make sure the I2C core did not write meanwhile.
      const uint32_t t0 = pf_.millis();
      for (;;) {
        const uint32_t s1 = d->seq.load(std::memory_order_acquire);
        if (!(s1 & 1)) {
          if (s1 == ifNot) {
            wr32(out, s1);
            return reply(cmd, seq, ST_NOT_MODIFIED, 4);
          }
          memcpy(out + 4, d->mem + off, n);
          if (d->seq.load(std::memory_order_acquire) == s1) {
            wr32(out, s1);
            return reply(cmd, seq, ST_OK, 4 + n);
          }
        }
        if ((uint32_t)(pf_.millis() - t0) > 500) return reply(cmd, seq, ST_BUSY);
        pf_.relax();
      }
    }

    default:
      return reply(cmd, seq, ST_BAD_CMD);
  }
}

}  // namespace bridge
