#include "Dht.h"

static uint32_t cyclesPerMicro = 1;

void Dht::begin(int pin, int type)
{
  this->pin = pin;
  this->type = type;
  CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
  DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
  cyclesPerMicro = getCPUClock() / 1000000u;
  if (cyclesPerMicro == 0) {
    cyclesPerMicro = 1;
  }
  pinMode(pin, INPUT_PULLUP);
}

// Waits while the pin is at `level`; returns how long it stayed there in
// microseconds, or -1 after `timeout_us`.
static int32_t levelDuration(int pin, int level, uint32_t timeout_us)
{
  uint32_t start = DWT->CYCCNT;
  uint32_t limit = timeout_us * cyclesPerMicro;
  while (digitalRead(pin) == level) {
    if (DWT->CYCCNT - start > limit) {
      return -1;
    }
  }
  return (int32_t)((DWT->CYCCNT - start) / cyclesPerMicro);
}

bool Dht::read(float& temperature, float& humidity)
{
  uint8_t data[5] = { 0, 0, 0, 0, 0 };

  // Start signal: hold the line low (18 ms for a DHT11, 1 ms for a DHT22).
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(type == 11 ? 20 : 2);
  pinMode(pin, INPUT_PULLUP);

  bool ok = true;
  noInterrupts();
  // The sensor answers 80 us low then 80 us high, after up to 40 us.
  if (levelDuration(pin, HIGH, 200) < 0
      || levelDuration(pin, LOW, 200) < 0
      || levelDuration(pin, HIGH, 200) < 0) {
    ok = false;
  }
  // 40 bits: 50 us low, then high for ~26 us (0) or ~70 us (1).
  for (int i = 0; ok && i < 40; i++) {
    if (levelDuration(pin, LOW, 150) < 0) {
      ok = false;
      break;
    }
    int32_t high = levelDuration(pin, HIGH, 150);
    if (high < 0) {
      ok = false;
      break;
    }
    if (high > 45) {
      data[i / 8] |= 0x80 >> (i % 8);
    }
  }
  interrupts();

  if (!ok || (uint8_t)(data[0] + data[1] + data[2] + data[3]) != data[4]) {
    return false;
  }
  if (type == 11) {
    humidity = data[0] + data[1] / 10.0f;
    temperature = (data[2] & 0x7F) + data[3] / 10.0f;
    if (data[2] & 0x80) {
      temperature = -temperature;
    }
  } else {
    humidity = ((data[0] << 8) | data[1]) / 10.0f;
    temperature = (((data[2] & 0x7F) << 8) | data[3]) / 10.0f;
    if (data[2] & 0x80) {
      temperature = -temperature;
    }
  }
  return humidity >= 0 && humidity <= 100 && temperature > -40 && temperature < 80;
}
