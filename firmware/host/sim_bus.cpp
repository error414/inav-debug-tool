#include "sim_bus.h"
#include "hal_host.h"

namespace sim {

SimBus bus;

Result SimBus::transfer(const Transfer& t) {
  auto job = std::make_shared<Job>();
  job->t = t;
  std::unique_lock<std::mutex> lock(mutex_);
  queue_.push_back(job);
  hasQueued_.store(true);
  cv_.wait(lock, [&] { return job->finished || !alive_.load(); });
  return job->r;
}

std::vector<Result> SimBus::transferAll(const std::vector<Transfer>& all) {
  std::vector<std::shared_ptr<Job>> jobs;
  for (const Transfer& t : all) {
    jobs.push_back(std::make_shared<Job>());
    jobs.back()->t = t;
  }
  std::vector<Result> results;
  if (jobs.empty()) return results;
  std::unique_lock<std::mutex> lock(mutex_);
  for (const auto& job : jobs) queue_.push_back(job);
  hasQueued_.store(true);
  cv_.wait(lock, [&] { return jobs.back()->finished || !alive_.load(); });
  for (const auto& job : jobs) results.push_back(job->r);
  return results;
}

void SimBus::setPeer(uint8_t addr, Peer peer) {
  std::lock_guard<std::mutex> lock(mutex_);
  peers_[addr] = std::move(peer);
}

void SimBus::removePeer(uint8_t addr) {
  std::lock_guard<std::mutex> lock(mutex_);
  peers_.erase(addr);
}

Result SimBus::write(uint8_t addr, std::vector<uint8_t> bytes, uint32_t hz) {
  Transfer t;
  t.hz = hz;
  Segment s;
  s.addr = addr;
  s.write = std::move(bytes);
  t.segments.push_back(s);
  return transfer(t);
}

Result SimBus::writeWhenReady(uint8_t addr, std::vector<uint8_t> bytes, uint32_t timeoutUs, uint32_t hz) {
  Transfer t;
  t.hz = hz;
  t.retryForTicks = (uint64_t)timeoutUs * hal::TICKS_PER_US;
  Segment s;
  s.addr = addr;
  s.write = std::move(bytes);
  t.segments.push_back(s);
  return transfer(t);
}

Result SimBus::read(uint8_t addr, std::vector<uint8_t> prefix, uint32_t len, uint32_t hz) {
  Transfer t;
  t.hz = hz;
  if (!prefix.empty()) {
    Segment w;
    w.addr = addr;
    w.write = std::move(prefix);
    t.segments.push_back(w);
  }
  Segment r;
  r.addr = addr;
  r.read = true;
  r.readLen = len;
  t.segments.push_back(r);
  return transfer(t);
}

Result SimBus::unstick(uint32_t clocks, uint32_t hz) {
  Transfer t;
  t.hz = hz;
  t.unstickClocks = clocks ? clocks : 1;
  return transfer(t);
}

void SimBus::advance(uint32_t ticks) {
  for (uint32_t i = 0; i < ticks; i++) {
    tick_.store(tick_.load(std::memory_order_relaxed) + 1, std::memory_order_relaxed);
    step();
  }
}

/** One tick of the master. */
void SimBus::step() {
  if (wait_) {
    wait_--;
    return;
  }
  for (;;) {
    if (ops_.empty()) {
      if (job_ || !hasQueued_.load(std::memory_order_relaxed)) return;
      std::shared_ptr<Job> next;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        next = queue_.front();
        queue_.pop_front();
        jobPeers_ = peers_;
        hasQueued_.store(!queue_.empty());
      }
      begin(next);
      continue;
    }
    MOp op = std::move(ops_.front());
    switch (op.kind) {
      case MOp::SET_SDA:
        masterSda_ = op.value != 0;
        ops_.pop_front();
        break;
      case MOp::SET_SCL:
        masterScl_ = op.value != 0;
        ops_.pop_front();
        break;
      case MOp::WAIT:
        ops_.pop_front();
        wait_ = op.value;
        if (wait_) {
          wait_--;
          return;
        }
        break;
      case MOp::WAIT_SCL_HIGH:
        if (!(lines() & 1)) {
          if (job_) job_->r.stretchTicks++;
          return;
        }
        ops_.pop_front();
        break;
      case MOp::CALL:
        ops_.pop_front();
        op.fn();
        break;
    }
  }
}

void SimBus::begin(std::shared_ptr<Job> job) {
  job_ = job;
  const uint32_t period = (uint32_t)(1000000ull * hal::TICKS_PER_US / job->t.hz);
  tLow_ = period - period / 2;
  tHigh_ = period / 2;
  tStartHold_ = job->t.startHoldTicks ? job->t.startHoldTicks : tHigh_;
  clocks_ = 0;
  job->r.ok = true;
  job->r.attempts = 1;
  if (job->t.preWaitTicks) {
    push(MOp::WAIT, job->t.preWaitTicks);
    call([this] { beginTransfer(); });
  } else beginTransfer();
}

void SimBus::beginTransfer() {
  const std::shared_ptr<Job> job = job_;
  job->r.startTick = tick_.load();
  if (job->t.unstickClocks) {
    for (uint32_t i = 0; i < job->t.unstickClocks; i++) {
      push(MOp::SET_SCL, 0);
      push(MOp::WAIT, tLow_);
      push(MOp::SET_SCL, 1);
      push(MOp::WAIT, tHigh_);
    }
    push(MOp::SET_SDA, 0);
    push(MOp::WAIT, tHigh_);
    push(MOp::SET_SCL, 0);
    push(MOp::WAIT, tLow_);
    push(MOp::SET_SCL, 1);
    push(MOp::WAIT, tHigh_);
    push(MOp::SET_SDA, 1);
    push(MOp::WAIT, tLow_ + tHigh_);
    call([this] {
      job_->r.ok = lines() == 3;
      finish();
    });
    return;
  }
  if (!job->t.ignoreBusy && lines() != 3) {
    job->r.ok = false;
    job->r.busBusy = true;
    push(MOp::WAIT, tLow_ + tHigh_);
    call([this] { finish(); });
    return;
  }
  startCondition(false);
  call([this] { runSegment(0); });
}

void SimBus::startCondition(bool repeated) {
  if (repeated) {
    push(MOp::SET_SDA, 1);
    push(MOp::WAIT, tLow_ / 2);
    push(MOp::SET_SCL, 1);
    push(MOp::WAIT_SCL_HIGH);
    push(MOp::WAIT, tHigh_);
  }
  push(MOp::SET_SDA, 0);
  push(MOp::WAIT, tStartHold_);
  push(MOp::SET_SCL, 0);
  push(MOp::WAIT, tLow_ / 2);
}

void SimBus::stopCondition() {
  push(MOp::SET_SDA, 0);
  push(MOp::WAIT, tLow_ / 2);
  push(MOp::SET_SCL, 1);
  push(MOp::WAIT_SCL_HIGH);
  push(MOp::WAIT, tHigh_);
  push(MOp::SET_SDA, 1);
  push(MOp::WAIT, tLow_ + tHigh_);  // bus free time
}

/**
 * Nine clocks. Entered a quarter period into the low phase of SCL and leaves at the same point of the next byte.
 * Write: sends `out`, `done(out, slaveAcked)`. Read: `done(received, masterAck)`.
 * With `peer` a device that is not the bridge takes the slave's part: it acknowledges a written byte and sends
 * `out` in a read. It pulls the same wire as the master, so its bits go out through the master's side.
 */
void SimBus::clockByte(uint8_t out, bool isRead, bool masterAck, std::function<void(uint8_t, bool)> done, bool peer) {
  shift_ = 0;
  for (int i = 8; i >= 0; i--) {
    const bool ackBit = i == 0;
    // Bits 8..1 are data, bit 0 is the acknowledge.
    bool drive = true;  // released
    if (!ackBit && (!isRead || peer)) drive = (out >> (i - 1)) & 1;
    if (ackBit) drive = isRead ? !masterAck : !peer;
    push(MOp::SET_SDA, drive);
    push(MOp::WAIT, tLow_ - tLow_ / 2);
    push(MOp::SET_SCL, 1);
    push(MOp::WAIT_SCL_HIGH);
    push(MOp::WAIT, tHigh_ / 2);
    call([this] { shift_ = (shift_ << 1) | ((lines() & 2) ? 1 : 0); });
    push(MOp::WAIT, tHigh_ - tHigh_ / 2);
    call([this] {
      // The master walking away mid-transaction: both lines go idle without a STOP.
      if (job_->t.abortAfterClocks && ++clocks_ >= job_->t.abortAfterClocks) {
        ops_.clear();
        masterSda_ = true;
        masterScl_ = true;
        job_->r.ok = false;
        push(MOp::WAIT, (tLow_ + tHigh_) * 4);
        call([this] { finish(); });
      }
    });
    push(MOp::SET_SCL, 0);
    push(MOp::WAIT, tLow_ / 2);
  }
  call([this, done] { done((uint8_t)(shift_ >> 1), !(shift_ & 1)); });
}

void SimBus::runSegment(size_t index) {
  if (index >= job_->t.segments.size()) {
    stopCondition();
    call([this] { finish(); });
    return;
  }
  const Segment seg = job_->t.segments[index];
  const auto found = jobPeers_.find(seg.addr);
  const bool hasPeer = found != jobPeers_.end();
  const Peer peer = hasPeer ? found->second : Peer();
  auto nack = [this, index] {
    job_->r.ok = false;
    if (job_->r.nackSegment < 0) job_->r.nackSegment = (int)index;
    stopCondition();
    call([this] { finish(); });
  };
  auto next = [this, index] {
    if (index + 1 < job_->t.segments.size()) startCondition(true);
    call([this, index] { runSegment(index + 1); });
  };

  auto addressed = [this, index, seg, nack, next, hasPeer, peer](uint8_t, bool acked) {
    if (!acked && index == 0 && tick_.load() - job_->r.startTick < job_->t.retryForTicks) {
      job_->r.attempts++;
      stopCondition();
      startCondition(false);
      call([this] { runSegment(0); });
      return;
    }
    if (!acked) return nack();
    if (index == 0) job_->r.ackTick = tick_.load();
    if (seg.read) {
      auto remaining = std::make_shared<uint32_t>(seg.readLen);
      auto loop = std::make_shared<std::function<void()>>();
      *loop = [this, seg, remaining, loop, next, hasPeer, peer] {
        if (*remaining == 0) return next();
        const bool last = *remaining == 1;
        const uint8_t sent = hasPeer && !peer.readData.empty() ? peer.readData[(seg.readLen - *remaining) % peer.readData.size()] : 0xFF;
        clockByte(sent, true, !last, [this, remaining, loop](uint8_t value, bool) {
          job_->r.data.push_back(value);
          (*remaining)--;
          (*loop)();
        }, hasPeer);
      };
      (*loop)();
    } else {
      auto pos = std::make_shared<size_t>(0);
      auto loop = std::make_shared<std::function<void()>>();
      *loop = [this, seg, pos, loop, nack, next, hasPeer, peer] {
        if (*pos >= seg.write.size()) return next();
        clockByte(seg.write[*pos], false, false, [pos, loop, nack](uint8_t, bool acked) {
          if (!acked) return nack();
          (*pos)++;
          (*loop)();
        }, hasPeer && *pos < peer.writeAcks);
      };
      (*loop)();
    }
  };
  clockByte((uint8_t)(seg.addr << 1 | (seg.read ? 1 : 0)), false, false, addressed, hasPeer);
}

void SimBus::finish() {
  std::shared_ptr<Job> job = job_;
  job_.reset();
  job->r.endTick = tick_.load();
  std::lock_guard<std::mutex> lock(mutex_);
  job->finished = true;
  cv_.notify_all();
}

}  // namespace sim

// ---------------------------------------------------------------------------------------------------------------
// HAL
// ---------------------------------------------------------------------------------------------------------------

namespace hal {

namespace {
// Engine thread only, except the maximum, which a test takes.
uint64_t lastSample = 0;
bool lastSampleIdle = false;
std::atomic<uint32_t> idleGap{0};
uint32_t workLeft = 0;
}  // namespace

uint32_t read() {
  sim::bus.advance(2);
  const uint64_t t = sim::bus.ticks();
  const uint32_t l = sim::bus.lines();
  if (lastSampleIdle && t - lastSample > idleGap.load(std::memory_order_relaxed)) idleGap.store((uint32_t)(t - lastSample), std::memory_order_relaxed);
  lastSample = t;
  lastSampleIdle = l == (SCL | SDA) && sim::bus.slaveSda_ && sim::bus.slaveScl_;
  return l;
}
void work(uint32_t instructions) {
  workLeft += instructions;
  sim::bus.advance(workLeft / WORK_PER_TICK);
  workLeft %= WORK_PER_TICK;
}
uint32_t takeIdleGap() { return idleGap.exchange(0); }
void sdaLow() {
  sim::bus.advance(1);
  sim::bus.slaveSda_ = false;
}
void sdaRelease() {
  sim::bus.advance(1);
  sim::bus.slaveSda_ = true;
}
void sclLow() {
  sim::bus.advance(1);
  sim::bus.slaveScl_ = false;
}
void sclRelease() {
  sim::bus.advance(1);
  sim::bus.slaveScl_ = true;
}
uint32_t now() {
  sim::bus.advance(1);
  return (uint32_t)sim::bus.ticks();
}
bool alive() { return sim::bus.alive(); }

}  // namespace hal
