// HAL of the PC build: the two bus lines are simulated together with an I2C master (see sim_bus.h).
// Every call costs simulated time, the way every register access costs time on the ESP32.
#pragma once
#include <stdint.h>

namespace hal {

constexpr uint32_t SCL = 1;
constexpr uint32_t SDA = 2;
/** One tick = 50 ns. */
constexpr uint32_t TICKS_PER_US = 20;
/** 30 ms of simulated time at 2 ticks per read(). */
constexpr uint32_t TIMEOUT_ITERS = 300000;

uint32_t read();
void sdaLow();
void sdaRelease();
void sclLow();
void sclRelease();
uint32_t now();
bool alive();

}  // namespace hal
