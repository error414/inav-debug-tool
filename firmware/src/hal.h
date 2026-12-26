// Pin and time access of the I2C engine.
//
// Every platform provides, in namespace hal:
//   SCL, SDA            bit masks inside the value returned by read()
//   read()              samples both lines
//   sdaLow/sdaRelease   open-drain SDA
//   sclLow/sclRelease   open-drain SCL (clock stretching)
//   now()               free-running tick counter (wraps), TICKS_PER_US ticks per microsecond
//   TIMEOUT_ITERS       polling iterations after which a stalled transaction is abandoned
//   work(n)             the engine has just spent about n CPU instructions on something else than the bus. Nothing
//                       on the ESP32; the PC build lets simulated time pass for it, so that its tests see how long
//                       the engine does not look at the bus (the numbers are instruction counts of the ESP32 build)
//   alive()             false makes Engine::run() return (host only)
#pragma once
#include <stdint.h>

#ifdef BRIDGE_HOST

#include "hal_host.h"
#define ENGINE_FN
#define ENGINE_INLINE inline
#define ENGINE_DATA

#else

#include <Arduino.h>
#include "soc/gpio_reg.h"
#include "soc/soc.h"
#include "xtensa/core-macros.h"

#if BRIDGE_PIN_SDA > 31 || BRIDGE_PIN_SCL > 31
#error "SDA and SCL must be GPIO 0-31"
#endif

// Engine code must sit in RAM: it runs with interrupts off and a flash cache miss costs tens of microseconds.
#define ENGINE_FN IRAM_ATTR
#define ENGINE_INLINE inline __attribute__((always_inline))
#define ENGINE_DATA DRAM_ATTR

namespace hal {

constexpr uint32_t SCL = 1u << BRIDGE_PIN_SCL;
constexpr uint32_t SDA = 1u << BRIDGE_PIN_SDA;
constexpr uint32_t TICKS_PER_US = 240;
// One polling iteration takes roughly 0.1 us, so this is a few hundred milliseconds.
constexpr uint32_t TIMEOUT_ITERS = 3000000;

ENGINE_INLINE uint32_t read() { return REG_READ(GPIO_IN_REG); }
ENGINE_INLINE void sdaLow() { REG_WRITE(GPIO_OUT_W1TC_REG, SDA); }
ENGINE_INLINE void sdaRelease() { REG_WRITE(GPIO_OUT_W1TS_REG, SDA); }
ENGINE_INLINE void sclLow() { REG_WRITE(GPIO_OUT_W1TC_REG, SCL); }
ENGINE_INLINE void sclRelease() { REG_WRITE(GPIO_OUT_W1TS_REG, SCL); }
ENGINE_INLINE uint32_t now() { return XTHAL_GET_CCOUNT(); }
ENGINE_INLINE bool alive() { return true; }
ENGINE_INLINE void work(uint32_t) {}

}  // namespace hal

#endif
