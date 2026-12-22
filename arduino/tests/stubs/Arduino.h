// Just enough of the Arduino core to run the sketch on a computer, with a
// simulated clock and pins (see test_sketch.cpp).
#pragma once
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <string>

#define HIGH 1
#define LOW 0
#define INPUT 0
#define OUTPUT 1
#define INPUT_PULLUP 2
#define D2 (2u)
#define D4 (4u)
#define D6 (6u)
static const uint8_t A0 = 14;
static const uint8_t A2 = 16;
static const uint8_t A6 = 20;
#define constrain(v, low, high) ((v) < (low) ? (low) : (v) > (high) ? (high) : (v))

namespace sim {
extern uint64_t now;        // ms
extern int pins[32];
extern int modes[32];       // -1 = never configured
extern int analog;
extern unsigned long echo;  // microseconds, 0 = nothing in range
extern std::string serial;
}

inline uint32_t millis() { return (uint32_t)sim::now; }
inline void delay(uint32_t ms) { sim::now += ms; }
inline void delayMicroseconds(uint32_t) {}
inline void pinMode(int pin, int mode) { sim::modes[pin] = mode; }
inline void digitalWrite(int pin, int level) { sim::pins[pin] = level; }
inline int digitalRead(int pin) { return sim::pins[pin]; }
inline int analogRead(int) { return sim::analog; }
inline void analogReadResolution(int) {}
inline unsigned long pulseIn(int, int, unsigned long) { return sim::echo; }

struct SerialStub {
  void begin(unsigned long) {}
  void println(const char* text) { sim::serial += std::string(text) + "\n"; }
  __attribute__((format(printf, 2, 3))) void printf(const char* format, ...)
  {
    char buffer[512];
    va_list args;
    va_start(args, format);
    vsnprintf(buffer, sizeof(buffer), format, args);
    va_end(args);
    sim::serial += buffer;
  }
};
inline SerialStub Serial;
