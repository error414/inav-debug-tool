// ESP32 glue.
//
// Core 1 runs the I2C engine with interrupts disabled and never leaves it.
// Core 0 runs FreeRTOS as usual and talks to the PC over UART0 (the USB-serial converter of the dev board).
#include <Arduino.h>
#include "driver/gpio.h"
#include "soc/gpio_reg.h"
#include "soc/soc.h"
#include "soc/timer_group_reg.h"
#include "soc/timer_group_struct.h"
#include "bridge.h"

using namespace bridge;

static Engine engine;

static void uartWrite(const uint8_t* data, size_t len) { Serial.write(data, len); }
static uint32_t uartMillis() { return millis(); }
static void uartRelax() { delayMicroseconds(50); }
static uint8_t busLines() {
  const uint32_t in = REG_READ(GPIO_IN_REG);
  return (uint8_t)(((in >> BRIDGE_PIN_SDA) & 1) | (((in >> BRIDGE_PIN_SCL) & 1) << 1));
}

static void commTask(void*) {
  static const Platform platform = {uartWrite, uartMillis, uartRelax, 1, 240, BRIDGE_PIN_SDA, BRIDGE_PIN_SCL, BRIDGE_BAUD, busLines};
  static Bridge link(engine, platform);
  static uint8_t buf[1024];

  // The UART driver and its interrupt are installed from this task, so they live on core 0.
  Serial.setRxBufferSize(8192);
  Serial.setTxBufferSize(8192);
  Serial.begin(BRIDGE_BAUD);

  for (;;) {
    const int n = Serial.available();
    if (n > 0) link.feed(buf, Serial.read(buf, (size_t)n < sizeof(buf) ? (size_t)n : sizeof(buf)));
    link.poll();
    if (n <= 0) vTaskDelay(1);
  }
}

/**
 * The interrupt watchdog expects the tick interrupt of both cores. Core 1 will never take an interrupt again,
 * so the watchdog has to go (it lives in timer group 1).
 */
static void disableInterruptWatchdog() {
  TIMERG1.wdt_wprotect = TIMG_WDT_WKEY_VALUE;
  TIMERG1.wdt_config0.en = 0;
  TIMERG1.wdt_wprotect = 0;
}

void setup() {
  // WiFi and Bluetooth are never started, so the radio stays off.
  setCpuFrequencyMhz(240);

  gpio_config_t io = {};
  io.pin_bit_mask = (1ULL << BRIDGE_PIN_SDA) | (1ULL << BRIDGE_PIN_SCL);
  io.mode = GPIO_MODE_INPUT_OUTPUT_OD;
  io.pull_up_en = BRIDGE_INTERNAL_PULLUPS ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
  io.pull_down_en = GPIO_PULLDOWN_DISABLE;
  io.intr_type = GPIO_INTR_DISABLE;
  gpio_set_level((gpio_num_t)BRIDGE_PIN_SDA, 1);
  gpio_set_level((gpio_num_t)BRIDGE_PIN_SCL, 1);
  gpio_config(&io);
  gpio_set_level((gpio_num_t)BRIDGE_PIN_SDA, 1);
  gpio_set_level((gpio_num_t)BRIDGE_PIN_SCL, 1);

  xTaskCreatePinnedToCore(commTask, "comm", 8192, nullptr, 5, nullptr, 0);
  delay(50);

  disableCore1WDT();
  disableInterruptWatchdog();
  portDISABLE_INTERRUPTS();
  engine.run();
}

void loop() {}
