// Bit-banged I2C slave for any number of addresses.
//
// Engine::run() owns one CPU core: it polls SCL / SDA in a tight loop and never blocks on anything else.
// It is the only writer of device memory. The UART core talks to it through
//   - a one-slot mailbox (post / cancel), served only while the bus is idle, i.e. between two transactions,
//   - the per-device sequence lock for reading memory,
//   - a single-producer single-consumer ring with the bus trace.
#pragma once
#include <atomic>
#include <stdint.h>
#include "device.h"

namespace bridge {

enum OpType : uint8_t {
  OP_SYNC = 0,     // does nothing; completes when the bus is idle
  OP_INSTALL = 1,  // table[addr] = dev (nullptr removes); the previous device comes back in `dev`
  OP_COPY = 2,     // memcpy(dst, src, len), under the sequence lock of `dev` when it is set
  OP_ONLINE = 3,   // dev->online = flag, restarts the power-on delay; registers and a running measurement stay
  OP_MEASURE = 4,  // dev->measure = *src; a measurement whose trigger value is already in the register is started
};

struct Op {
  OpType type = OP_SYNC;
  uint8_t addr = 0;
  bool flag = false;
  Device* dev = nullptr;
  uint8_t* dst = nullptr;
  const uint8_t* src = nullptr;
  uint32_t len = 0;
};

// Trace entry: type << 24 | flags << 16 | data. A START entry is followed by one raw entry with the time
// in units of 256 HAL ticks.
// A HOLD entry (firmware 0.14) has the held lines in its data (HOLD_SDA | HOLD_SCL) and flag bit 0 set where the
// hold begins, clear where it ends; like a START entry it is followed by one raw entry with the time.
enum TraceType : uint8_t { TR_START = 1, TR_WRITE = 2, TR_READ = 3, TR_STOP = 4, TR_TIMEOUT = 5, TR_HOLD = 6 };
// START: the address was acknowledged. WRITE: the device acknowledged the byte. READ: the master did.
constexpr uint32_t TR_FLAG_ACK = 1;
// START: it was not the bridge that acknowledged, but another device on the bus; the bytes that follow were
// only watched (firmware 0.10).
constexpr uint32_t TR_FLAG_OTHER = 2;
constexpr uint32_t TRACE_SIZE = 4096;  // entries, power of two

// Line hold (firmware 0.14): the bridge pulls SDA, SCL or both low while no transaction is running, the way a
// device that hangs does. See Engine::holdStart().
constexpr uint8_t HOLD_SDA = 1;
constexpr uint8_t HOLD_SCL = 2;
enum HoldState : uint32_t {
  HOLD_IDLE = 0,
  HOLD_PENDING = 1,      // starts as soon as the bus is idle
  HOLD_WAIT_DEVICE = 2,  // starts after the next transaction that addresses a given device
  HOLD_ACTIVE = 3,
  HOLD_STARTING = 4,     // for a few microseconds: the I2C core has taken it and is pulling the lines
};

class Engine {
 public:
  /** The I2C core. Returns only when hal::alive() turns false. */
  void run();

  // ---- UART core ----
  /** Hands an operation to the I2C core. `op` must stay valid until done() or a successful cancel(). */
  void post(Op* op) {
    op_ = op;
    opState_.store(POSTED, std::memory_order_release);
  }
  bool done() {
    if (opState_.load(std::memory_order_acquire) != DONE) return false;
    opState_.store(IDLE, std::memory_order_release);
    return true;
  }
  /** Takes back an operation the I2C core has not started. False: it is running, keep waiting for done(). */
  bool cancel() {
    uint32_t expected = POSTED;
    return opState_.compare_exchange_strong(expected, IDLE);
  }

  /** Copies up to `max` trace entries out of the ring. */
  uint32_t readTrace(uint32_t* out, uint32_t max);
  void setTrace(bool on) { traceOn_.store(on, std::memory_order_relaxed); }
  bool traceOn() const { return traceOn_.load(std::memory_order_relaxed); }
  uint32_t traceDropped() const { return traceDropped_; }

  /**
   * Listen only: the bridge acknowledges nothing and never touches the lines, also for the devices it has.
   * It only watches (and traces) what the master and the real devices on the bus say to each other.
   * Takes effect with the next address byte.
   */
  void setListenOnly(bool on) { listenOnly_.store(on, std::memory_order_relaxed); }
  bool listenOnly() const { return listenOnly_.load(std::memory_order_relaxed); }

  /**
   * Asks for a line hold: `lines` (HOLD_SDA | HOLD_SCL) are pulled low for `ticks` (0: until holdRelease()).
   * It begins at the first moment the bus is idle, so between two transactions; with `addr` >= 0 only after a
   * transaction in which the bridge answered for that address. False: a hold is already waiting or active.
   */
  bool holdStart(uint8_t lines, uint64_t ticks, int addr = -1) {
    if (holdState_.load(std::memory_order_acquire) != HOLD_IDLE) return false;
    holdStop_.store(false, std::memory_order_relaxed);
    holdLines_ = lines;
    holdLen_ = ticks;
    holdAddr_ = (uint8_t)addr;
    holdState_.store(addr >= 0 ? HOLD_WAIT_DEVICE : HOLD_PENDING, std::memory_order_release);
    return true;
  }
  /** Ends the running hold, or takes back one that still waits. The I2C core follows within microseconds. */
  void holdRelease() {
    for (;;) {
      uint32_t s = holdState_.load(std::memory_order_acquire);
      if (s == HOLD_IDLE) return;
      if (s == HOLD_ACTIVE || s == HOLD_STARTING) {
        holdStop_.store(true, std::memory_order_release);
        return;
      }
      if (holdState_.compare_exchange_strong(s, HOLD_IDLE)) return;
    }
  }
  uint32_t holdState() const { return holdState_.load(std::memory_order_acquire); }
  /** Lines of the hold that waits, runs or ran last. */
  uint8_t holdLines() const { return holdLines_; }

  volatile uint32_t holds = 0;          // holds that began
  // The running hold, or the last one. While a line is held its own edges cannot be seen, so each counter
  // only moves for a line the bridge does not hold.
  volatile uint32_t holdTime256 = 0;    // how long, in units of 256 ticks
  volatile uint32_t holdSclPulses = 0;  // falling edges of SCL
  volatile uint32_t holdSdaFalls = 0;   // falling edges of SDA

  volatile uint32_t starts = 0;     // START conditions followed by an address byte
  volatile uint32_t addrNacks = 0;  // addresses nobody answered, neither the bridge nor another device on the bus
  volatile uint32_t timeouts = 0;   // transactions abandoned because the bus stalled

 private:
  enum Ev : uint8_t { EV_BYTE, EV_START, EV_STOP, EV_TIMEOUT };
  enum : uint32_t { IDLE = 0, POSTED = 1, RUNNING = 2, DONE = 3 };

  void transaction();
  void hold();
  void measureScan(uint64_t now);
  void endStep();
  void endBegin(Device* d, uint64_t now) {
    ending_ = d;
    endNow_ = now;
    endStage_ = END_BEGIN;
  }
  void endAll() {
    while (ending_) endStep();
  }
  void serviceOp();
  Ev recvByte(uint8_t& out);
  Ev recvAck(bool& acked);
  Ev sendByte(uint8_t v, uint32_t stretch, uint32_t sdaDelay, bool& acked, uint32_t pendingTrace);
  void ackBegin(uint32_t sdaDelay);
  Ev ackEnd(uint32_t stretch, bool holdClock);
  Ev waitStartStop();
  uint64_t time64();
  void trace(uint32_t entry);
  void measureStart(Device* d);
  void measureEnd(Device* d, uint64_t now);
  void measureDrop(Device* d);

  Device* table_[128] = {};
  std::atomic<uint32_t> opState_{IDLE};
  Op* volatile op_ = nullptr;
  // Devices with a measurement running, so that it also ends while nobody talks to them. A device that does not
  // fit here still finishes: the next time it answers to its address.
  static constexpr uint32_t MAX_MEASURING = 4;  // a power of two
  Device* measuring_[MAX_MEASURING] = {};
  uint32_t measuringCount_ = 0;
  uint32_t scan_ = 0;  // the entry of measuring_ that is looked at next
  // The end of a measurement the I2C core is in the middle of (firmware 0.16), see endStep(): its device, the
  // step that comes next, how much of the result is copied, and what the first step found out.
  enum : uint8_t { END_BEGIN, END_COPY, END_SET, END_DONE };
  static constexpr uint32_t END_CHUNK = 4;  // bytes of the result copied in one step
  Device* ending_ = nullptr;
  uint8_t endStage_ = END_BEGIN;
  uint8_t endPos_ = 0;
  bool endOver_ = false;
  bool endAgain_ = false;
  uint64_t endNow_ = 0;
  uint64_t t64_ = 0;
  uint32_t rng_ = 0x9E3779B9;  // xorshift32 behind the simulated faults
  uint32_t last32_ = 0;

  uint32_t ring_[TRACE_SIZE];
  std::atomic<uint32_t> head_{0};
  std::atomic<uint32_t> tail_{0};
  std::atomic<bool> traceOn_{false};
  std::atomic<bool> listenOnly_{false};
  std::atomic<uint32_t> holdState_{HOLD_IDLE};
  std::atomic<bool> holdStop_{false};
  // Written by the UART core while the state is HOLD_IDLE, read by the I2C core after it.
  volatile uint8_t holdLines_ = 0;
  volatile uint8_t holdAddr_ = 0;
  volatile uint64_t holdLen_ = 0;
  volatile uint32_t traceDropped_ = 0;
};

}  // namespace bridge
