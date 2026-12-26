// Simulated I2C bus with a master on it. The engine thread advances the simulation through the HAL;
// any other thread queues transactions with SimBus::transfer() and waits for the result.
// The bus can also carry "real" devices (setPeer): slaves that are not the bridge, for it to listen to.
#pragma once
#include <atomic>
#include <condition_variable>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <stdint.h>
#include <vector>

namespace sim {

/** One addressed part of a transaction; parts are joined by repeated STARTs. */
struct Segment {
  uint8_t addr = 0;
  bool read = false;
  std::vector<uint8_t> write;
  uint32_t readLen = 0;
};

struct Result {
  bool ok = false;          // every address and every written byte was acknowledged
  int nackSegment = -1;     // segment whose address or data was not acknowledged
  std::vector<uint8_t> data;  // all bytes read
  uint64_t startTick = 0, endTick = 0;
  uint64_t stretchTicks = 0;  // time the slave held SCL low after the master released it
  uint32_t attempts = 0;      // times the transfer was started (see Transfer::retryForTicks)
  uint64_t ackTick = 0;       // when the first address of the last attempt was acknowledged
  // The bus was not free (a line was low) when the master wanted to start, so it did not: what the BUSY flag
  // of an I2C peripheral does. Nothing was put on the bus.
  bool busBusy = false;
};

/** A slave on the bus that is not the bridge: it acknowledges its address and answers on its own. */
struct Peer {
  /** What a read returns, from the first byte in every read; past the end it starts over. Empty: 0xFF. */
  std::vector<uint8_t> readData;
  /** Bytes of a write it acknowledges; the next one is not acknowledged. */
  uint32_t writeAcks = 0xFFFFFFFF;
};

struct Transfer {
  std::vector<Segment> segments;
  /** Master speed. */
  uint32_t hz = 400000;
  /** > 0: the master walks away (releases both lines, no STOP) after this many clock pulses. */
  uint32_t abortAfterClocks = 0;
  /**
   * > 0: while the first address is not acknowledged, send STOP and start again, for up to this many ticks.
   * The polling happens inside the simulation, so its timing does not depend on how the PC schedules threads.
   */
  uint64_t retryForTicks = 0;
  /** The master starts even when a line is low. */
  bool ignoreBusy = false;
  /**
   * > 0: no transfer; the master clocks the bus free by hand, the way a driver does when the bus is stuck:
   * this many SCL pulses with SDA released, then SDA low, SCL low, SCL high, SDA high (a START and a STOP).
   * It does not wait for a line somebody else holds. `ok` says whether both lines were high in the end.
   */
  uint32_t unstickClocks = 0;
  /** The master waits this long before it does anything (transferAll: the distance to the transfer before). */
  uint32_t preWaitTicks = 0;
  /** > 0: time from the START condition to the falling clock, t(HD;STA). 0: half a clock period. */
  uint32_t startHoldTicks = 0;
};

class SimBus {
 public:
  /** Blocks until the simulated master has finished the transfer. */
  Result transfer(const Transfer& t);
  /**
   * Several transfers, one right after the other, the way a flight controller works through its queue: the next
   * one begins in the tick the one before ends (plus its preWaitTicks), whatever the PC's scheduler does.
   */
  std::vector<Result> transferAll(const std::vector<Transfer>& all);
  Result write(uint8_t addr, std::vector<uint8_t> bytes, uint32_t hz = 400000);
  /** Write `prefix` (register pointer), repeated START, read `len` bytes. An empty prefix is a plain read. */
  Result read(uint8_t addr, std::vector<uint8_t> prefix, uint32_t len, uint32_t hz = 400000);
  /** Addresses the device again and again until it acknowledges (or `timeoutUs` passes), then writes `bytes`. */
  Result writeWhenReady(uint8_t addr, std::vector<uint8_t> bytes, uint32_t timeoutUs, uint32_t hz = 400000);

  /** The master clocks the bus free by hand, see Transfer::unstickClocks. */
  Result unstick(uint32_t clocks = 8, uint32_t hz = 100000);
  /** Levels of the lines right now, from any thread: bit 0 SCL, bit 1 SDA (as hal::SCL / hal::SDA). */
  uint32_t levels() const { return lines(); }

  /** Puts a device that is not the bridge on the bus. Not while a transfer is running. */
  void setPeer(uint8_t addr, Peer peer);
  void removePeer(uint8_t addr);

  void stop() { alive_.store(false); }
  uint64_t ticks() const { return tick_.load(); }

  // ---- HAL, engine thread only ----
  void advance(uint32_t ticks);
  uint32_t lines() const { return (masterScl_ && slaveScl_ ? 1u : 0u) | (masterSda_ && slaveSda_ ? 2u : 0u); }
  std::atomic<bool> slaveSda_{true}, slaveScl_{true};
  bool alive() const { return alive_.load(std::memory_order_relaxed); }

 private:
  struct MOp {
    enum Kind { SET_SDA, SET_SCL, WAIT, WAIT_SCL_HIGH, CALL } kind;
    uint32_t value;
    std::function<void()> fn;
  };
  struct Job {
    Transfer t;
    Result r;
    bool finished = false;
  };

  void step();
  void begin(std::shared_ptr<Job> job);
  void beginTransfer();
  void startCondition(bool repeated);
  void stopCondition();
  void clockByte(uint8_t out, bool isRead, bool masterAck, std::function<void(uint8_t, bool)> done, bool peer = false);
  void runSegment(size_t index);
  void finish();
  void push(MOp::Kind kind, uint32_t value = 0) { ops_.push_back({kind, value, nullptr}); }
  void call(std::function<void()> fn) { ops_.push_back({MOp::CALL, 0, std::move(fn)}); }

  std::atomic<bool> alive_{true};
  std::atomic<uint64_t> tick_{0};
  std::atomic<bool> masterSda_{true}, masterScl_{true};

  std::deque<MOp> ops_;
  uint32_t wait_ = 0;
  uint32_t tLow_ = 0, tHigh_ = 0, tStartHold_ = 0;
  uint32_t clocks_ = 0;
  uint32_t shift_ = 0;
  std::shared_ptr<Job> job_;
  // Peers pull the same wire as the master, so they share its side of the bus. Guarded by mutex_; the engine
  // thread takes a copy with each job.
  std::map<uint8_t, Peer> peers_, jobPeers_;

  std::mutex mutex_;
  std::condition_variable cv_;
  std::deque<std::shared_ptr<Job>> queue_;
  std::atomic<bool> hasQueued_{false};
};

/** The bus the HAL talks to. */
extern SimBus bus;

}  // namespace sim
