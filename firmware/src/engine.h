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
  OP_ONLINE = 3,   // dev->online = flag, restarts the power-on delay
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
enum TraceType : uint8_t { TR_START = 1, TR_WRITE = 2, TR_READ = 3, TR_STOP = 4, TR_TIMEOUT = 5 };
// START: the address was acknowledged. WRITE: the device acknowledged the byte. READ: the master did.
constexpr uint32_t TR_FLAG_ACK = 1;
// START: it was not the bridge that acknowledged, but another device on the bus; the bytes that follow were
// only watched (firmware 0.10).
constexpr uint32_t TR_FLAG_OTHER = 2;
constexpr uint32_t TRACE_SIZE = 4096;  // entries, power of two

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

  volatile uint32_t starts = 0;     // START conditions followed by an address byte
  volatile uint32_t addrNacks = 0;  // addresses nobody answered, neither the bridge nor another device on the bus
  volatile uint32_t timeouts = 0;   // transactions abandoned because the bus stalled

 private:
  enum Ev : uint8_t { EV_BYTE, EV_START, EV_STOP, EV_TIMEOUT };
  enum : uint32_t { IDLE = 0, POSTED = 1, RUNNING = 2, DONE = 3 };

  void transaction();
  void serviceOp();
  Ev recvByte(uint8_t& out);
  Ev recvAck(bool& acked);
  Ev sendByte(uint8_t v, uint32_t stretch, uint32_t sdaDelay, bool& acked, uint32_t pendingTrace);
  void ackBegin(uint32_t stretch, uint32_t sdaDelay);
  Ev ackEnd(uint32_t stretch);
  Ev waitStartStop();
  uint64_t time64();
  void trace(uint32_t entry);
  void measureStart(Device* d);
  void measureEnd(Device* d);
  void measureDrop(Device* d);

  Device* table_[128] = {};
  std::atomic<uint32_t> opState_{IDLE};
  Op* volatile op_ = nullptr;
  // Devices with a measurement running, so that it also ends while nobody talks to them. A device that does not
  // fit here still finishes: the next time it is addressed.
  static constexpr uint32_t MAX_MEASURING = 4;
  Device* measuring_[MAX_MEASURING] = {};
  uint32_t measuringCount_ = 0;
  uint64_t t64_ = 0;
  uint32_t rng_ = 0x9E3779B9;  // xorshift32 behind the simulated faults
  uint32_t last32_ = 0;

  uint32_t ring_[TRACE_SIZE];
  std::atomic<uint32_t> head_{0};
  std::atomic<uint32_t> tail_{0};
  std::atomic<bool> traceOn_{false};
  std::atomic<bool> listenOnly_{false};
  volatile uint32_t traceDropped_ = 0;
};

}  // namespace bridge
