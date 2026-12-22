// The configuration of the thermostat: the same config.json as the Homebridge
// plugin (raspberrypi/). Paste it between the two marked lines, either the
// whole Homebridge file or only its "GrovePi" platform block, then change the
// ports to those of the Grove Shield for Arduino Nano:
//
//     D2  D4  D6  A0  A2  A6        (the LCD goes on the I2C port)
//
// The settings are described in arduino/README.md. Upload the sketch again
// after a change.
//
// A whole Homebridge file also holds the pairing PIN of the bridge: prefer the
// "GrovePi" block alone if this file goes to a public repository.
#pragma once

static const char CONFIG_JSON[] = R"CONFIG_JSON(
//================ config.json: paste below this line ================
{
  "platform": "GrovePi",
  "name": "GrovePi",
  "thermostats": [
    {
      "name": "Chauffage",
      "sensorType": "dht11",
      "sensorPort": "D6",
      "heaterPort": "D4",
      "heaterMode": "push",
      "pulse": 1,
      "buttonPort": "D2",
      "ledOnPort": "A0",
      "ledOffPort": "A2",
      "target": 20,
      "hysteresis": 0.5,
      "temperatureOffset": 0,
      "minOnTime": 30,
      "minOffTime": 30
    }
  ],
  "lcd": {
    "enabled": true,
    "name": "Écran",
    "wakePort": "A6",
    "wakeDistance": 10,
    "wakeDuration": 30
  }
}
//================ config.json: paste above this line ================
)CONFIG_JSON";
