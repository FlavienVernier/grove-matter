// DHT11 / DHT22 temperature and humidity sensor.
// The bits are timed with the CPU cycle counter: micros() on this board only
// counts in 30 us steps, too coarse for the 26 / 70 us pulses of a DHT.
#pragma once
#include <Arduino.h>

class Dht {
public:
  Dht(int pin, int type) : pin(pin), type(type) {}
  void begin();
  // true and the values on success, false on a timeout or bad checksum.
  bool read(float& temperature, float& humidity);

private:
  int pin;
  int type;
};
