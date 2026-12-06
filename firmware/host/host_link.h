// PC-side helper for talking to a Bridge instance directly: builds request frames and decodes the reply.
#pragma once
#include <chrono>
#include <stdint.h>
#include <thread>
#include <vector>
#include "bridge.h"

namespace host {

using Bytes = std::vector<uint8_t>;

inline void put16(Bytes& b, uint32_t v) {
  b.push_back((uint8_t)v);
  b.push_back((uint8_t)(v >> 8));
}
inline void put32(Bytes& b, uint32_t v) {
  put16(b, v);
  put16(b, v >> 16);
}
inline uint32_t get16(const Bytes& b, size_t at) { return b[at] | b[at + 1] << 8; }
inline uint32_t get32(const Bytes& b, size_t at) { return get16(b, at) | get16(b, at + 2) << 16; }

inline Bytes frame(uint8_t cmd, uint8_t seq, const Bytes& payload) {
  Bytes f = {bridge::SYNC1, bridge::SYNC2, cmd, seq};
  put16(f, (uint32_t)payload.size());
  f.insert(f.end(), payload.begin(), payload.end());
  put16(f, bridge::crc16(f.data() + 2, f.size() - 2));
  return f;
}

struct Frame {
  uint8_t cmd = 0, seq = 0;
  Bytes payload;
};

/** Splits a byte stream into frames; frames with a bad CRC are dropped. */
inline std::vector<Frame> parseFrames(const Bytes& in) {
  std::vector<Frame> out;
  size_t i = 0;
  while (i + 8 <= in.size()) {
    if (in[i] != bridge::SYNC1 || in[i + 1] != bridge::SYNC2) {
      i++;
      continue;
    }
    const size_t len = get16(in, i + 4);
    if (i + 8 + len > in.size()) break;
    if (bridge::crc16(in.data() + i + 2, 4 + len) == get16(in, i + 6 + len)) {
      Frame f;
      f.cmd = in[i + 2];
      f.seq = in[i + 3];
      f.payload.assign(in.begin() + i + 6, in.begin() + i + 6 + len);
      out.push_back(f);
    }
    i += 8 + len;
  }
  return out;
}

struct TimingUs {
  uint32_t addrStretch = 0, writeStretch = 0, readStretch = 0, busyAfterWrite = 0, powerOn = 0, sdaDelayNs = 0;
};
inline void putTiming(Bytes& b, const TimingUs& t) {
  put32(b, t.addrStretch);
  put32(b, t.writeStretch);
  put32(b, t.readStretch);
  put32(b, t.busyAfterWrite);
  put32(b, t.powerOn);
  put32(b, t.sdaDelayNs);
}

inline uint32_t millisNow() {
  using namespace std::chrono;
  return (uint32_t)duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}
inline void relax() { std::this_thread::yield(); }

}  // namespace host
