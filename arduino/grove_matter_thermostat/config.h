// Settings of the Grove Matter thermostat. Change them here, then upload
// the sketch again. Pins are the Grove ports of the "Grove Shield for
// Arduino Nano" (each port is named after its first pin). Leave a pin at -1
// when the module is not plugged in.
#pragma once

// ---- Names shown in Apple Home -------------------------------------------
#define THERMOSTAT_NAME   "Chauffage"
#define LCD_LIGHT_NAME    "Ecran"

// ---- Temperature sensor --------------------------------------------------
// DHT_TYPE: 11 for the blue Grove DHT11, 22 for the white DHT22 / AM2302.
#define DHT_PIN           D6
#define DHT_TYPE          11
#define DHT_INTERVAL_S    10      // seconds between two readings (2 minimum)

// ---- Heater relay --------------------------------------------------------
#define RELAY_PIN         D4
// HEATER_PUSH 0: the relay stays closed while heating.
// HEATER_PUSH 1: the relay presses the on/off push button of the heater
//                (pellet stove...) for PULSE_MS, once per change.
#define HEATER_PUSH       1
#define PULSE_MS          1000

// ---- Regulation ----------------------------------------------------------
#define DEFAULT_TARGET    20.0f   // setpoint at first start, then kept
#define HYSTERESIS        0.5f    // heats below target - 0.5, stops above target + 0.5
#define MIN_TEMPERATURE   10.0f   // setpoint range offered in Apple Home
#define MAX_TEMPERATURE   30.0f
#define MIN_ON_MINUTES    30      // once started, run at least this long (0 = none)
#define MIN_OFF_MINUTES   30      // once stopped, rest at least this long (0 = none)

// ---- Button and LEDs (optional) -----------------------------------------
#define BUTTON_PIN        D2      // each press switches the thermostat on / off
#define LED_ON_PIN        A0      // lit while the thermostat is on (green)
#define LED_OFF_PIN       A2      // lit while the thermostat is off (red)

// ---- LCD RGB Backlight on the I2C port (optional) ------------------------
#define LCD_ENABLED       1
#define LCD_PAGE_S        5       // seconds between the pages of line 2

// ---- Ultrasonic ranger: lights the screen when a hand comes close --------
#define WAKE_PIN          A6      // -1 = no ranger
#define WAKE_DISTANCE_CM  10
#define WAKE_DURATION_S   30
