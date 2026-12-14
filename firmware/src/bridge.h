// UART side of the bridge: frames from the PC in, device configuration and memory access out.
// The wire format is described in firmware/README.md and mirrored by src/shared/i2cBridge.ts in the app.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "engine.h"

namespace bridge {

constexpr uint8_t PROTOCOL_VERSION = 1;
constexpr uint8_t FW_MAJOR = 0;
constexpr uint8_t FW_MINOR = 15;

constexpr uint8_t SYNC1 = 0xA5;
constexpr uint8_t SYNC2 = 0x5A;
constexpr uint32_t MAX_PAYLOAD = 4352;  // a whole device memory plus headers

enum Cmd : uint8_t {
  CMD_HELLO = 0x01,
  CMD_RESET = 0x02,
  CMD_GET_STATS = 0x04,
  CMD_TRACE = 0x05,
  CMD_LISTEN = 0x06,
  CMD_HOLD = 0x07,
  CMD_DEV_ADD = 0x10,
  CMD_DEV_REMOVE = 0x11,
  CMD_DEV_SET_TIMING = 0x12,
  CMD_DEV_ONLINE = 0x13,
  CMD_DEV_READ_CLEAR = 0x14,
  CMD_DEV_MEASURE = 0x15,
  CMD_DEV_FAULT = 0x16,
  CMD_DEV_WRITE_CLEAR = 0x17,
  CMD_DEV_PAGING = 0x18,
  CMD_DEV_REG_WIDTH = 0x19,
  CMD_MEM_WRITE = 0x20,
  CMD_MEM_READ = 0x21,
  EVT_TRACE = 0x70,
  RESPONSE = 0x80,
};

enum Status : uint8_t {
  ST_OK = 0,
  ST_BAD_CMD = 1,
  ST_BAD_ARG = 2,
  ST_NO_DEVICE = 3,
  ST_EXISTS = 4,
  ST_NO_MEM = 5,
  ST_BUSY = 6,  // the bus did not go idle in time
  ST_NOT_MODIFIED = 7,
  ST_RANGE = 8,
  ST_HOLD = 9,  // a line hold is already waiting or active
};

enum : uint8_t { SPACE_MEM = 0, SPACE_WRITE_MASK = 1 };

/** What the bridge needs from the board. */
struct Platform {
  void (*write)(const uint8_t* data, size_t len);
  uint32_t (*millis)();
  /** Called while waiting for the I2C core; must let time pass. */
  void (*relax)();
  uint8_t chip;  // 0 = PC simulator, 1 = ESP32
  uint16_t cpuMhz;
  uint8_t sdaPin, sclPin;
  uint32_t baud;
  /** Levels of the bus lines right now: bit 0 SDA, bit 1 SCL (1 = high). May be null. */
  uint8_t (*lines)();
};

uint16_t crc16(const uint8_t* data, size_t len, uint16_t crc = 0xFFFF);

class Bridge {
 public:
  Bridge(Engine& engine, const Platform& platform) : engine_(engine), pf_(platform) {}

  /** Bytes received from the PC. */
  void feed(const uint8_t* data, size_t len);
  /** Call regularly: sends the bus trace. */
  void poll();

 private:
  void handle(uint8_t cmd, uint8_t seq, const uint8_t* p, uint32_t len);
  void send(uint8_t cmd, uint8_t seq, uint32_t len);
  void reply(uint8_t cmd, uint8_t seq, Status st, uint32_t dataLen = 0);
  bool exec(Op& op, uint32_t timeoutMs = 1500);
  Device* find(uint8_t addr) const;
  void destroy(Device* d);
  bool removeAll();
  static bool readTiming(const uint8_t* p, Timing& t);
  bool holdEnd();

  Engine& engine_;
  Platform pf_;
  Device* devices_[MAX_DEVICES] = {};

  // receiver
  uint8_t rxState_ = 0;
  uint8_t rxHead_[4] = {};
  uint32_t rxLen_ = 0, rxPos_ = 0;
  uint8_t rxCrc_[2] = {};
  uint8_t rx_[MAX_PAYLOAD];
  // transmitter: 6 header bytes, payload (status first for responses), CRC
  uint8_t tx_[MAX_PAYLOAD + 16];
  uint8_t evtSeq_ = 0;
};

}  // namespace bridge
