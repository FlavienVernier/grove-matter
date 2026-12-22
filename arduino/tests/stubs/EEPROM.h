#pragma once
#include <string.h>
struct EepromStub {
  unsigned char data[64];
  EepromStub() { memset(data, 0xFF, sizeof(data)); }
  template <class T> void get(int at, T& value) { memcpy((void*)&value, data + at, sizeof(T)); }
  template <class T> void put(int at, const T& value) { memcpy(data + at, (const void*)&value, sizeof(T)); }
};
static EepromStub EEPROM;
