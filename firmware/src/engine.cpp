#include "engine.h"
#include <string.h>

namespace bridge {

using hal::SCL;
using hal::SDA;

namespace {

ENGINE_INLINE void spin(uint32_t ticks) {
  if (!ticks) return;
  const uint32_t t0 = hal::now();
  while ((uint32_t)(hal::now() - t0) < ticks) {
  }
}

}  // namespace

ENGINE_INLINE uint64_t Engine::time64() {
  const uint32_t n = hal::now();
  t64_ += (uint32_t)(n - last32_);
  last32_ = n;
  return t64_;
}

ENGINE_INLINE void Engine::trace(uint32_t entry) {
  if (!traceOn_.load(std::memory_order_relaxed)) return;
  const uint32_t h = head_.load(std::memory_order_relaxed);
  const uint32_t n = (h + 1) & (TRACE_SIZE - 1);
  if (n == tail_.load(std::memory_order_acquire)) {
    traceDropped_ = traceDropped_ + 1;
    return;
  }
  ring_[h] = entry;
  head_.store(n, std::memory_order_release);
}

ENGINE_INLINE void Engine::measureDrop(Device* d) {
  d->measPending = false;
  for (uint32_t i = 0; i < MAX_MEASURING; i++)
    if (measuring_[i] == d) {
      measuring_[i] = nullptr;
      measuringCount_--;
    }
}

ENGINE_INLINE void Engine::measureStart(Device* d) {
  d->measAt = time64() + d->measure.delay;
  if (d->measPending) return;  // started again while running: only the end moves
  d->measPending = true;
  for (uint32_t i = 0; i < MAX_MEASURING; i++)
    if (!measuring_[i]) {
      measuring_[i] = d;
      measuringCount_++;
      return;
    }
}

/** Only between transactions or right after an address byte: nobody else holds the sequence lock of `d` then. */
ENGINE_INLINE void Engine::measureEnd(Device* d, uint64_t now) {
  const uint64_t period = d->measure.delay;
  d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
  const bool again = measureFinish(d, d->measure.repeat && period && now - d->measAt >= period);
  d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
  if (!again || !period) return measureDrop(d);
  // A repeating measurement: the next one ends a period later. Where periods were missed (the bus was busy for
  // longer than one) the rhythm starts over from now; no division in here, this runs from RAM with interrupts off.
  d->measAt += period;
  if (d->measAt <= now) d->measAt = now + period;
}

/** Ends the measurements that are due. Only between transactions. */
ENGINE_INLINE void Engine::measureDue(uint64_t now) {
  for (uint32_t i = 0; i < MAX_MEASURING; i++) {
    Device* d = measuring_[i];
    if (d && now >= d->measAt) measureEnd(d, now);
  }
}

uint32_t Engine::readTrace(uint32_t* out, uint32_t max) {
  uint32_t t = tail_.load(std::memory_order_relaxed);
  const uint32_t h = head_.load(std::memory_order_acquire);
  uint32_t n = 0;
  while (t != h && n < max) {
    out[n++] = ring_[t];
    t = (t + 1) & (TRACE_SIZE - 1);
  }
  tail_.store(t, std::memory_order_release);
  return n;
}

/**
 * Receives 8 bits. Entered with SCL low; returns EV_BYTE right after the falling edge of the 8th clock.
 * SDA changing while SCL is high is a (repeated) START or a STOP.
 */
ENGINE_INLINE Engine::Ev Engine::recvByte(uint8_t& out) {
  uint32_t v = 0;
  uint32_t budget = hal::TIMEOUT_ITERS;
  for (int i = 0; i < 8; i++) {
    uint32_t p;
    do {
      p = hal::read();
      if (!--budget) return EV_TIMEOUT;
    } while (!(p & SCL));
    const uint32_t bit = p & SDA;
    for (;;) {
      p = hal::read();
      if (!(p & SCL)) break;
      if ((p & SDA) != bit) return bit ? EV_START : EV_STOP;
      if (!--budget) return EV_TIMEOUT;
    }
    v = (v << 1) | (bit ? 1 : 0);
  }
  out = (uint8_t)v;
  return EV_BYTE;
}

/**
 * Watches the ninth clock of a byte somebody else acknowledges (or does not). Entered with SCL low after the 8th
 * clock; returns EV_BYTE right after the falling edge of the 9th. Never drives a line.
 */
ENGINE_INLINE Engine::Ev Engine::recvAck(bool& acked) {
  uint32_t budget = hal::TIMEOUT_ITERS;
  uint32_t p;
  do {
    p = hal::read();
    if (!--budget) return EV_TIMEOUT;
  } while (!(p & SCL));
  const uint32_t bit = p & SDA;
  for (;;) {
    p = hal::read();
    if (!(p & SCL)) break;
    if ((p & SDA) != bit) return bit ? EV_START : EV_STOP;
    if (!--budget) return EV_TIMEOUT;
  }
  acked = !bit;
  return EV_BYTE;
}

/**
 * Acknowledges a byte, first half: pulls SDA low. Entered with SCL low after the 8th clock.
 *
 * The master raises the clock again after its low time (1.3 us at 400 kHz, half of that at 800 kHz) and samples
 * the acknowledge then, so this must be the first thing done with a received byte. Whatever the byte means for the
 * device (memory, measurements, the trace) is worked out between the two halves, under the ninth clock. Measured
 * with an STM32H7 master: with that work in front of the acknowledge, one write in sixty that started a
 * measurement was acknowledged too late, and the master counted a bus error.
 *
 * The clock is held low as well, always (firmware 0.15), and let go in ackEnd(): the ninth clock cannot come
 * before the work is done, however long it takes (a measurement that ends, rules, the trace). Without that a
 * QMC5883L in continuous mode, whose measurement is due at nearly every address, now and then made the bridge
 * miss the ninth clock and send from then on one bit late. While the work is shorter than the low time of the
 * master's clock the master does not notice; otherwise it sees a clock stretch of a fraction of a microsecond.
 */
ENGINE_INLINE void Engine::ackBegin(uint32_t sdaDelay) {
  hal::sclLow();
  spin(sdaDelay);
  hal::sdaLow();
}

/**
 * Acknowledges a byte, second half: the configured clock stretch, then the ninth clock. Returns after its falling
 * edge; with `holdClock` the clock is taken again there, for sendByte() to let go once its first bit is out.
 */
ENGINE_INLINE Engine::Ev Engine::ackEnd(uint32_t stretch, bool holdClock) {
  spin(stretch);
  hal::sclRelease();
  uint32_t budget = hal::TIMEOUT_ITERS;
  while (!(hal::read() & SCL)) {
    if (!--budget) return EV_TIMEOUT;
  }
  while (hal::read() & SCL) {
    if (!--budget) return EV_TIMEOUT;
  }
  if (holdClock) hal::sclLow();
  hal::sdaRelease();
  return EV_BYTE;
}

/**
 * Sends 8 bits and samples the master's ACK. Entered with SCL low; returns after the falling edge of the 9th clock.
 * `pendingTrace` (0 = none) is a trace entry written once the first bit is on the line: the master is about to
 * raise the clock for that bit, so nothing may come before it.
 * The clock is held low until that first bit is out (the caller worked out the byte meanwhile), and taken again
 * after a byte the master acknowledged, for the next call to let go.
 */
ENGINE_INLINE Engine::Ev Engine::sendByte(uint8_t v, uint32_t stretch, uint32_t sdaDelay, bool& acked, uint32_t pendingTrace) {
  uint32_t budget = hal::TIMEOUT_ITERS;
  hal::sclLow();
  for (int i = 7; i >= 0; i--) {
    const bool bit = (v >> i) & 1;
    spin(sdaDelay);
    if (bit) hal::sdaRelease();
    else hal::sdaLow();
    if (i == 7 && pendingTrace) trace(pendingTrace);
    if (i == 7) {
      spin(stretch);
      hal::sclRelease();
    }
    uint32_t p;
    do {
      p = hal::read();
      if (!--budget) return EV_TIMEOUT;
    } while (!(p & SCL));
    const uint32_t seen = p & SDA;
    for (;;) {
      p = hal::read();
      if (!(p & SCL)) break;
      // While we send a 1 the line is free: the master pulling it low under a high clock starts a new transaction.
      if (bit && seen && !(p & SDA)) return EV_START;
      if (!--budget) return EV_TIMEOUT;
    }
  }
  spin(sdaDelay);
  hal::sdaRelease();
  uint32_t p;
  do {
    p = hal::read();
    if (!--budget) return EV_TIMEOUT;
  } while (!(p & SCL));
  acked = !(p & SDA);
  while (hal::read() & SCL) {
    if (!--budget) return EV_TIMEOUT;
  }
  if (acked) hal::sclLow();
  return EV_BYTE;
}

/** Ignores the bus until the next START or STOP. */
ENGINE_INLINE Engine::Ev Engine::waitStartStop() {
  uint32_t budget = hal::TIMEOUT_ITERS;
  uint32_t prev = hal::read();
  for (;;) {
    const uint32_t p = hal::read();
    if (p & prev & SCL) {
      if ((prev & SDA) && !(p & SDA)) return EV_START;
      if (!(prev & SDA) && (p & SDA)) return EV_STOP;
    }
    prev = p;
    if (!--budget) return EV_TIMEOUT;
  }
}

ENGINE_FN void Engine::serviceOp() {
  uint32_t expected = POSTED;
  if (!opState_.compare_exchange_strong(expected, RUNNING)) return;
  Op* op = op_;
  if (op->type == OP_INSTALL) {
    Device* old = table_[op->addr & 127];
    table_[op->addr & 127] = op->dev;
    op->dev = old;
    if (old) measureDrop(old);
  } else if (op->type == OP_COPY) {
    Device* d = op->dev;
    if (d) d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
    memcpy(op->dst, op->src, op->len);
    if (d) d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
  } else if (op->type == OP_ONLINE) {
    Device* d = op->dev;
    d->online = op->flag;
    d->busy = false;
    measureDrop(d);  // power cycled
    d->onlineAt = time64() + d->timing.powerOn;
  }
  opState_.store(DONE, std::memory_order_release);
}

/** One transaction, from just after the START condition to STOP (or to the point where the bus stalls). */
ENGINE_FN void Engine::transaction() {
  Device* dev = nullptr;
  // Address the bridge answered for last. Nothing else is done about it under the ninth clock, where every
  // instruction counts: a hold that waits for a device is looked at when the transaction is over.
  uint32_t answered = 0xFF;
  bool dirty = false;
  bool wrote = false;
  Ev e;

  // Ends the part of the transaction that belongs to `dev`: unlocks its memory, starts its busy time.
  auto finish = [&]() __attribute__((always_inline)) {
    if (!dev) return;
    if (dirty) dev->seq.store(dev->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
    if (wrote && dev->timing.busyAfterWrite) {
      dev->busy = true;
      dev->busyUntil = time64() + dev->timing.busyAfterWrite;
    }
    dev = nullptr;
    dirty = wrote = false;
  };

  for (;;) {
    // START: the master still holds SCL high. SDA going back up before the clock falls is an empty transaction.
    {
      uint32_t budget = hal::TIMEOUT_ITERS;
      e = EV_BYTE;
      for (;;) {
        const uint32_t p = hal::read();
        if (!(p & SCL)) break;
        if (p & SDA) {
          e = EV_STOP;
          break;
        }
        if (!--budget) {
          e = EV_TIMEOUT;
          break;
        }
      }
      if (e != EV_BYTE) break;
    }

    uint8_t ab = 0;
    e = recvByte(ab);
    if (e == EV_START) continue;
    if (e != EV_BYTE) break;
    starts = starts + 1;
    finish();  // a repeated START may address another device

    const uint64_t now = time64();
    const bool listen = listenOnly_.load(std::memory_order_relaxed);
    Device* d = listen ? nullptr : table_[ab >> 1];
    // A measurement that ended while the bus was busy: the master must see its result from here on. It is
    // carried out below, once the acknowledge is on the line.
    Device* const due = d && d->measPending && now >= d->measAt ? d : nullptr;
    if (d && (!d->online || now < d->onlineAt)) d = nullptr;
    if (d && d->busy) {
      if (now < d->busyUntil) {
        d->busyNacks = d->busyNacks + 1;
        d = nullptr;
      } else d->busy = false;
    }
    // Simulated fault: a device that would answer stays silent, at random, as often as the PC asked for.
    if (d && d->faults.noAnswerBelow) {
      uint32_t x = rng_ ^ (uint32_t)now;  // the moment the master chose is part of the dice
      if (!x) x = 0x9E3779B9;
      x ^= x << 13;
      x ^= x >> 17;
      x ^= x << 5;
      rng_ = x;
      if ((x >> 1) < d->faults.noAnswerBelow) {
        d->faultNacks = d->faultNacks + 1;
        d = nullptr;
      }
    }
    if (!d) {
      // Not ours: leave both lines alone and watch what the master and the rest of the bus say to each other.
      if (due) measureEnd(due, now);
      bool acked = false;
      e = recvAck(acked);
      trace((uint32_t)TR_START << 24 | (acked ? (TR_FLAG_ACK | TR_FLAG_OTHER) << 16 : 0) | ab);
      trace((uint32_t)(now >> 8));
      if (!acked && (listen || !table_[ab >> 1])) addrNacks = addrNacks + 1;
      const uint32_t type = (uint32_t)((ab & 1) ? TR_READ : TR_WRITE) << 24;
      while (e == EV_BYTE) {
        uint8_t b = 0;
        e = recvByte(b);
        if (e != EV_BYTE) break;
        bool byteAcked = false;
        e = recvAck(byteAcked);
        trace(type | (byteAcked ? TR_FLAG_ACK << 16 : 0) | b);
      }
      if (e == EV_START) continue;
      break;
    }

    // The acknowledge first, the bookkeeping under the ninth clock: see ackBegin().
    ackBegin(d->timing.sdaDelay);
    if (due) measureEnd(due, now);
    trace((uint32_t)TR_START << 24 | TR_FLAG_ACK << 16 | ab);
    trace((uint32_t)(now >> 8));
    dev = d;
    answered = ab >> 1;
    d->transactions = d->transactions + 1;
    e = ackEnd(d->timing.addrStretch, ab & 1);
    if (e != EV_BYTE) break;

    if (ab & 1) {
      modelReadBegin(d, now);
      uint32_t taken = 0;
      // The trace entry of a byte is written when the next byte is on its way, or when it turns out to be the last.
      uint32_t pending = 0;
      for (;;) {
        if (!dirty && modelReadTouchesMem(d)) {
          dirty = true;
          d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
        }
        const uint8_t v = modelRead(d);
        bool acked = false;
        e = sendByte(v, d->timing.readStretch, d->timing.sdaDelay, acked, pending);
        if (e != EV_BYTE) break;
        d->bytesRead = d->bytesRead + 1;
        taken++;
        pending = (uint32_t)TR_READ << 24 | (acked ? TR_FLAG_ACK << 16 : 0) | v;
        if (!acked) {
          trace(pending);
          e = waitStartStop();
          break;
        }
      }
      modelReadEnd(d, time64(), taken);
    } else {
      modelWriteBegin(d);
      uint32_t idx = 0;
      for (;;) {
        uint8_t b = 0;
        e = recvByte(b);
        if (e != EV_BYTE) break;
        ackBegin(d->timing.sdaDelay);
        if (modelWriteTouchesMem(d, idx)) {
          if (!dirty) {
            dirty = true;
            d->seq.store(d->seq.load(std::memory_order_relaxed) + 1, std::memory_order_release);
          }
          wrote = true;
        }
        if (modelWrite(d, idx++, b)) measureStart(d);
        d->bytesWritten = d->bytesWritten + 1;
        trace((uint32_t)TR_WRITE << 24 | TR_FLAG_ACK << 16 | b);
        e = ackEnd(d->timing.writeStretch, false);
        if (e != EV_BYTE) break;
      }
    }
    if (e != EV_START) break;
  }

  hal::sdaRelease();
  hal::sclRelease();
  finish();
  if (e == EV_TIMEOUT) {
    timeouts = timeouts + 1;
    trace((uint32_t)TR_TIMEOUT << 24);
  } else trace((uint32_t)TR_STOP << 24);
  // A hold that waits for the device this transaction was for: the idle loop begins it.
  if (answered == holdAddr_ && holdState_.load(std::memory_order_relaxed) == HOLD_WAIT_DEVICE) {
    uint32_t expected = HOLD_WAIT_DEVICE;
    holdState_.compare_exchange_strong(expected, HOLD_PENDING);
  }
}

/**
 * A line hold: the chosen lines are pulled low and stay low, whatever the master does, until the time is up or the
 * PC lets go. Entered from the idle loop with the bus idle, so never inside a transaction, and nothing in here
 * follows the bus: the edges the bridge makes itself and the ones the master makes while it tries to get the bus
 * back (clock pulses by hand, START attempts) are counted, never taken for a transaction, and nothing is
 * acknowledged. The stall timeout of a transaction does not exist here.
 */
ENGINE_FN void Engine::hold() {
  const uint32_t lines = holdLines_;
  const uint64_t len = holdLen_;
  // A line the bridge holds cannot show what the master does with it.
  const uint32_t watch = ((lines & HOLD_SDA) ? 0 : SDA) | ((lines & HOLD_SCL) ? 0 : SCL);
  uint32_t pulses = 0, falls = 0;
  holdSclPulses = 0;
  holdSdaFalls = 0;
  holdTime256 = 0;
  holds = holds + 1;
  const uint64_t t0 = time64();
  if (lines & HOLD_SDA) hal::sdaLow();
  if (lines & HOLD_SCL) hal::sclLow();
  trace((uint32_t)TR_HOLD << 24 | TR_FLAG_ACK << 16 | lines);
  trace((uint32_t)(t0 >> 8));
  holdState_.store(HOLD_ACTIVE, std::memory_order_release);
  uint64_t now = t0;
  uint32_t prev = hal::read();
  uint32_t n = 0;
  for (;;) {
    const uint32_t p = hal::read();
    const uint32_t fell = prev & ~p & watch;
    prev = p;
    if (fell) {
      if (fell & SCL) holdSclPulses = ++pulses;
      if (fell & SDA) holdSdaFalls = ++falls;
    }
    if (++n & 0x3F) continue;
    now = time64();
    const uint64_t t = (now - t0) >> 8;
    holdTime256 = t > 0xFFFFFFFFu ? 0xFFFFFFFFu : (uint32_t)t;
    if (holdStop_.load(std::memory_order_relaxed) || (len && now - t0 >= len)) break;
    // The devices live on: measurements end, the PC reads and writes their memory.
    if (measuringCount_) measureDue(now);
    if (opState_.load(std::memory_order_acquire) == POSTED) {
      serviceOp();
      prev = hal::read();
    }
    if (!(n & 0x3FFF) && !hal::alive()) break;
  }
  hal::sdaRelease();
  hal::sclRelease();
  trace((uint32_t)TR_HOLD << 24 | lines);
  trace((uint32_t)(now >> 8));
  holdState_.store(HOLD_IDLE, std::memory_order_release);
}

ENGINE_FN void Engine::run() {
  const uint32_t IDLE_BUS = SCL | SDA;
  // After a hold: this many idle samples in a row (about 100 us) before a falling clock alone counts as a START.
  const uint32_t SETTLE = 1000;
  hal::sdaRelease();
  hal::sclRelease();
  last32_ = hal::now();
  uint32_t prev = 0;
  uint32_t housekeeping = 0;
  uint32_t settle = 0;
  for (;;) {
    uint32_t p = hal::read() & IDLE_BUS;
    if (opState_.load(std::memory_order_acquire) == POSTED) {
      serviceOp();
      // The copy took a moment. `prev` is from before it, so a START that happened meanwhile is still seen below.
      p = hal::read() & IDLE_BUS;
    }
    if (prev == IDLE_BUS && p != IDLE_BUS) {
      // SDA fell under a high clock: START. (SCL already low: the START itself slipped past, the address has not.)
      // Right after a hold the master may still be clocking the bus free by hand or be in the middle of a byte
      // it began against the held line: until the bus has been quiet for a moment only a real START counts.
      if (!settle || p == SCL) {
        settle = 0;
        transaction();
        prev = hal::read() & IDLE_BUS;
        continue;
      }
    }
    if (settle) settle = p == IDLE_BUS ? settle - 1 : SETTLE;
    if (p == IDLE_BUS && holdState_.load(std::memory_order_relaxed) == HOLD_PENDING) {
      uint32_t expected = HOLD_PENDING;
      if (holdState_.compare_exchange_strong(expected, HOLD_STARTING)) {
        hold();
        // The lines are on their way up; the bus counts as idle again once it has been seen idle.
        prev = 0;
        settle = SETTLE;
        continue;
      }
    }
    prev = p;
    ++housekeeping;
    if (measuringCount_ && !(housekeeping & 0xFF)) measureDue(time64());
    if (!(housekeeping & 0x3FFF)) {
      time64();
      if (!hal::alive()) return;
    }
  }
}

}  // namespace bridge
