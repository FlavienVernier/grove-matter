// Settings of the thermostat, read from the config.json of the Homebridge
// plugin (see config_json.h). Same names, defaults and limits as
// raspberrypi/src/config.js; only the ports are those of the Grove Shield for
// Arduino Nano. arduino/tests compares both.
#pragma once
#include <string>
#include <vector>

enum class SensorType { Dht11, Dht22, Analog };

struct Settings {
  // false: no usable thermostat, nothing must be driven (see `problems`).
  bool valid = false;

  // thermostats[0]
  std::string name;
  SensorType sensorType = SensorType::Dht11;
  int sensorPin = -1;
  int heaterPin = -1;
  int buttonPin = -1;             // -1 = none, also for the pins below
  int ledOnPin = -1;
  int ledOffPin = -1;
  bool push = false;              // heaterMode: "push" (true) or "onoff"
  double pulse = 1;               // seconds
  double minOnTime = 30;          // minutes
  double minOffTime = 30;         // minutes
  double stoveCheck = 30;         // minutes, 0 = no check
  double stoveRise = 0.3;
  double interval = 30;           // seconds between two readings
  double hysteresis = 0.5;
  double temperatureOffset = 0;
  double minTemperature = 10;
  double maxTemperature = 30;
  double target = 20;
  int bValue = 4250;              // analog temperature sensor

  // lcd
  bool lcd = false;
  std::string lcdName;
  int rotate = 5;                 // seconds, 0 = always the same page
  bool english = false;
  int wakePin = -1;
  int wakeDistance = 10;          // cm
  double wakeDuration = 30;       // seconds

  // journal: written to the serial monitor, there is no file on the board
  bool journal = true;
  double temperatureInterval = 5; // minutes, 0 = never

  // What was ignored or replaced, in English, for the serial monitor.
  std::vector<std::string> problems;
  // Short cause of `valid == false`, for the 16 characters of the LCD.
  std::string fatal;
};

// Never fails: wrong values are replaced by their default and described in
// `problems`, as in the plugin.
Settings readSettings();                  // from config_json.h
Settings readSettings(const char* json);  // for the tests
