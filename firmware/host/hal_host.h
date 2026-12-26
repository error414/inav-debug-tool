// HAL of the PC build: the two bus lines are simulated together with an I2C master (see sim_bus.h).
// Every call costs simulated time, the way every register access costs time on the ESP32. What the engine computes
// in between costs time only where it says so with work(): see WORK_PER_TICK.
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

/**
 * Instructions of the ESP32 per tick: 50 ns are 12 CPU cycles at 240 MHz, and the engine code averages about
 * 1.5 cycles per instruction (loads, taken branches). An estimate, not a measurement.
 */
constexpr uint32_t WORK_PER_TICK = 8;
void work(uint32_t instructions);

/**
 * The longest time between two samples of the bus of which the first one saw it idle (both lines high, the bridge
 * driving neither), in ticks, since the last call: for that long the engine could not have seen a START. A master
 * raises the clock for the first address bit t(HD;STA) + t(LOW) after the START, 1.9 us at 400 kHz; an engine
 * that was away for longer takes that bit for the START and reads the address one bit late.
 */
uint32_t takeIdleGap();

}  // namespace hal
