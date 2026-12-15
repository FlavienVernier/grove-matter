// Grove LCD RGB Backlight: 16x2 text (AiP31068 / JHD1313 at 0x3E) and an
// RGB backlight, either v1-v4 (PCA9633 at 0x62) or v5 (0x30), found at start.
#pragma once
#include <Arduino.h>

class GroveLcd {
public:
  bool begin();
  bool present() const { return found; }
  void setColor(uint8_t r, uint8_t g, uint8_t b);
  void setDisplay(bool on);
  // Writes one line, padded with spaces. Accents are dropped, '°' is kept.
  void print(uint8_t row, const char* text);

private:
  bool command(uint8_t value);
  void setReg(uint8_t reg, uint8_t value);
  bool found = false;
  bool displayOn = true;
  uint8_t rgbAddress = 0x62;
  char lines[2][17] = { { 0 }, { 0 } };
};
