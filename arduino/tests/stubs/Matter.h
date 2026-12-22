// The parts of the Silicon Labs Matter library used by the sketch.
#pragma once
#include <Arduino.h>

struct Appliance {
  bool begun = false;
  std::string name;
  bool begin() { begun = true; return true; }
  bool is_online() { return begun; }
  void set_device_name(const char* value) { name = value; }
  void set_vendor_name(const char*) {}
  void set_product_name(const char*) {}
};

struct MatterThermostat : Appliance {
  enum thermostat_mode_t { OFF = 0, HEAT = 4 };
  thermostat_mode_t mode = OFF;
  int16_t setpoint = 2000;
  float local = 0;
  // Same order rules as the library: a limit outside the absolute one is ignored.
  float absMin = 7, min = 7, absMax = 30, max = 30;
  thermostat_mode_t get_system_mode() { return mode; }
  void set_system_mode(thermostat_mode_t value) { mode = value; }
  int16_t get_heating_setpoint_raw() { return setpoint; }
  void set_heating_setpoint(float value) { setpoint = (int16_t)lroundf(value * 100); }
  void set_local_temperature(float value) { local = value; }
  void set_absolute_minimum_heating_setpoint(float v) { if (v <= min) absMin = v; }
  void set_minimum_heating_setpoint(float v) { if (v >= absMin) min = v; }
  void set_absolute_maximum_heating_setpoint(float v) { if (v >= max) absMax = v; }
  void set_maximum_heating_setpoint(float v) { if (v <= absMax) max = v; }
};
struct MatterHumidity : Appliance {
  float value = 0;
  void set_measured_value(float v) { value = v; }
};
struct MatterColorLightbulb : Appliance {
  bool on = true;
  bool get_onoff() { return on; }
  void get_rgb(uint8_t* r, uint8_t* g, uint8_t* b) { *r = *g = *b = 200; }
};
struct MatterOnOffPluginUnit : Appliance {
  bool on = false;
  bool get_onoff() { return on; }
  void set_onoff(bool value) { on = value; }
};
struct MatterStub {
  void begin() {}
  bool isDeviceCommissioned() { return true; }
  bool isDeviceThreadConnected() { return true; }
  std::string getManualPairingCode() { return "12345678901"; }
  std::string getOnboardingQRCodeUrl() { return "https://example.invalid"; }
};
static MatterStub Matter;
