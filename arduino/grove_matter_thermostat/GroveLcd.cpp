#include "GroveLcd.h"
#include <Wire.h>
#include <string.h>

static const uint8_t TEXT_ADDRESS = 0x3E;
static const uint8_t RGB_ADDRESS = 0x62;
static const uint8_t RGB_ADDRESS_V5 = 0x30;

static bool send(uint8_t address, uint8_t first, uint8_t second)
{
  Wire.beginTransmission(address);
  Wire.write(first);
  Wire.write(second);
  return Wire.endTransmission() == 0;
}

bool GroveLcd::command(uint8_t value)
{
  return send(TEXT_ADDRESS, 0x80, value);
}

void GroveLcd::setReg(uint8_t reg, uint8_t value)
{
  send(rgbAddress, reg, value);
}

bool GroveLcd::begin()
{
  Wire.begin();
  delay(50);
  found = command(0x28);           // 2 lines
  if (!found) {
    return false;
  }
  delay(5);
  command(0x28);
  delay(1);
  command(0x28);
  command(0x08 | 0x04);            // display on
  command(0x01);                   // clear
  delay(2);
  command(0x06);                   // left to right
  displayOn = true;
  memset(lines, 0, sizeof(lines));

  if (send(RGB_ADDRESS_V5, 0x00, 0x07)) {   // v5: reset
    rgbAddress = RGB_ADDRESS_V5;
    delay(1);
    setReg(0x04, 0x15);            // all LEDs always on
  } else {
    rgbAddress = RGB_ADDRESS;
    setReg(0x00, 0x00);            // MODE1: normal
    setReg(0x08, 0xFF);            // LEDOUT: PWM
    setReg(0x01, 0x20);            // MODE2
  }
  return true;
}

void GroveLcd::setColor(uint8_t r, uint8_t g, uint8_t b)
{
  if (!found) {
    return;
  }
  if (rgbAddress == RGB_ADDRESS_V5) {
    setReg(0x06, r);
    setReg(0x07, g);
    setReg(0x08, b);
  } else {
    setReg(0x04, r);
    setReg(0x03, g);
    setReg(0x02, b);
  }
}

void GroveLcd::setDisplay(bool on)
{
  if (!found || on == displayOn) {
    return;
  }
  displayOn = on;
  command(0x08 | (on ? 0x04 : 0x00));
}

// UTF-8 to the LCD character ROM: é -> e, ° -> 0xDF, others -> '?'.
static void encode(const char* text, char out[17])
{
  int n = 0;
  const unsigned char* s = (const unsigned char*)text;
  while (*s && n < 16) {
    unsigned char c = *s++;
    if (c < 0x80) {
      out[n++] = (c >= 0x20 && c < 0x7F) ? c : '?';
      continue;
    }
    unsigned char c2 = *s ? *s++ : 0;
    char mapped = '?';
    if (c == 0xC2 && c2 == 0xB0) {
      mapped = (char)0xDF;
    } else if (c == 0xC3) {
      if (c2 >= 0xA8 && c2 <= 0xAB) mapped = 'e';
      else if (c2 >= 0x88 && c2 <= 0x8B) mapped = 'E';
      else if (c2 >= 0xA0 && c2 <= 0xA5) mapped = 'a';
      else if (c2 >= 0x80 && c2 <= 0x85) mapped = 'A';
      else if (c2 >= 0xAC && c2 <= 0xAF) mapped = 'i';
      else if (c2 >= 0xB2 && c2 <= 0xB6) mapped = 'o';
      else if (c2 >= 0xB9 && c2 <= 0xBC) mapped = 'u';
      else if (c2 == 0xA7) mapped = 'c';
      else if (c2 == 0x87) mapped = 'C';
    } else {
      while ((*s & 0xC0) == 0x80) {  // skip the rest of a 3 or 4 byte sequence
        s++;
      }
    }
    out[n++] = mapped;
  }
  while (n < 16) {
    out[n++] = ' ';
  }
  out[16] = 0;
}

void GroveLcd::print(uint8_t row, const char* text)
{
  if (!found || row > 1) {
    return;
  }
  char bytes[17];
  encode(text, bytes);
  if (memcmp(bytes, lines[row], 17) == 0) {
    return;
  }
  command(0x80 | (row == 0 ? 0x00 : 0x40));
  for (int i = 0; i < 16; i++) {
    send(TEXT_ADDRESS, 0x40, (uint8_t)bytes[i]);
  }
  memcpy(lines[row], bytes, 17);
}
