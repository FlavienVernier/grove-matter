#include "Settings.h"
#include <Arduino.h>
#include <math.h>
#include <stdlib.h>
#include <ctype.h>
#include <stdio.h>
#include <string.h>
#include "ArduinoJson.h"
#include "config_json.h"

namespace {

struct Port {
  const char* name;
  int pin;
  bool analog;
};

// Sockets of the Grove Shield for Arduino Nano, named after their first pin.
const Port PORTS[] = {
  { "D2", D2, false }, { "D4", D4, false }, { "D6", D6, false },
  { "A0", A0, true }, { "A2", A2, true }, { "A6", A6, true },
};
const char PORT_NAMES[] = "D2, D4, D6, A0, A2, A6";

class Reader {
public:
  explicit Reader(Settings& settings) : s(settings) {}

  void thermostat(JsonObjectConst raw)
  {
    label = "Thermostat #1";
    s.name = text(raw["name"]);
    if (s.name.empty()) {
      fail("\"name\" is missing", "name ?");
      return;
    }
    label += " \"" + s.name + "\"";

    std::string type = lower(raw["sensorType"], "dht11");
    if (type == "dht11") {
      s.sensorType = SensorType::Dht11;
    } else if (type == "dht22" || type == "dht21" || type == "am2301") {
      s.sensorType = SensorType::Dht22;       // same protocol
    } else if (type == "temperature") {
      s.sensorType = SensorType::Analog;
    } else {
      fail("\"sensorType\" must be one of dht11, dht22, dht21, am2301, temperature", "sensorType ?");
      return;
    }

    if (!port(raw, "sensorPort", true, s.sensorPin)
        || !port(raw, "heaterPort", true, s.heaterPin)
        || !port(raw, "buttonPort", false, s.buttonPin)
        || !port(raw, "ledOnPort", false, s.ledOnPin)
        || !port(raw, "ledOffPort", false, s.ledOffPin)) {
      return;
    }
    bool isAnalog = s.sensorType == SensorType::Analog;
    if (isAnalog && !analogPin(s.sensorPin)) {
      fail("an analog temperature sensor needs an analog port (A0, A2, A6)", "sensorPort ?");
      return;
    }

    std::string mode = lower(raw["heaterMode"], "onoff");
    if (mode != "onoff" && mode != "push") {
      fail("\"heaterMode\" must be one of onoff, push", "heaterMode ?");
      return;
    }
    s.push = mode == "push";

    s.minTemperature = number(raw, "minTemperature", 10, -20, 50);
    s.maxTemperature = number(raw, "maxTemperature", 30, -10, 60);
    if (s.maxTemperature <= s.minTemperature) {
      s.maxTemperature = s.minTemperature + 10;
      problem("\"maxTemperature\" must be above \"minTemperature\", using " + format(s.maxTemperature));
    }
    s.pulse = number(raw, "pulse", 1, 0.1, 60);
    s.minOnTime = number(raw, "minOnTime", 30, 0, 1440);
    s.minOffTime = number(raw, "minOffTime", 30, 0, 1440);
    s.stoveCheck = number(raw, "stoveCheck", 30, 0, 1440);
    s.stoveRise = number(raw, "stoveRise", 0.3, 0.1, 10);
    s.interval = number(raw, "interval", isAnalog ? 5 : 30, isAnalog ? 1 : 3, 3600);
    s.hysteresis = number(raw, "hysteresis", 0.5, 0, 5);
    s.temperatureOffset = number(raw, "temperatureOffset", 0, -10, 10);
    s.bValue = integer(raw, "bValue", 4250, 1000, 10000);
    s.target = number(raw, "target", 20, -20, 60);
    s.target = fmin(s.maxTemperature, fmax(s.minTemperature, s.target));
    s.valid = true;
  }

  void lcd(JsonObjectConst raw)
  {
    label = "LCD";
    s.lcd = raw["enabled"].is<bool>() && raw["enabled"].as<bool>();
    if (!s.lcd) {
      return;
    }
    s.lcdName = text(raw["name"]);
    if (s.lcdName.empty()) {
      s.lcdName = "Écran";
    }
    s.rotate = integer(raw, "rotate", 5, 0, 3600);
    std::string language = lower(raw["language"], "fr");
    if (language != "fr" && language != "en") {
      problem("\"language\" must be one of fr, en, using fr");
    }
    s.english = language == "en";
    if (!isEmpty(raw["wakePort"])) {
      std::string name = portName(raw["wakePort"]);
      const Port* found = findPort(name);
      if (!found) {
        problem("\"wakePort\" " + name + " does not exist on the shield (" + PORT_NAMES + "), wake-up disabled");
      } else if (used(found->pin)) {
        problem("port " + name + " is already used, wake-up disabled");
      } else {
        s.wakePin = found->pin;
        s.wakeDistance = integer(raw, "wakeDistance", 10, 2, 400);
        s.wakeDuration = number(raw, "wakeDuration", 30, 1, 3600);
      }
    }
  }

  void journal(JsonObjectConst raw)
  {
    label = "Journal";
    s.journal = !(raw["enabled"].is<bool>() && !raw["enabled"].as<bool>());
    s.temperatureInterval = number(raw, "temperatureInterval", 5, 0, 1440);
  }

  void fail(const std::string& message, const std::string& shortText)
  {
    s.problems.push_back((label.empty() ? "" : label + ": ") + message + ".");
    s.fatal = shortText;
  }

private:
  void problem(const std::string& message)
  {
    s.problems.push_back(label + ": " + message + ".");
  }

  static bool isEmpty(JsonVariantConst v)
  {
    return v.isNull() || (v.is<const char*>() && v.as<std::string>().empty());
  }

  static std::string trim(const std::string& value)
  {
    size_t first = value.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) {
      return "";
    }
    return value.substr(first, value.find_last_not_of(" \t\r\n") - first + 1);
  }

  static std::string text(JsonVariantConst v)
  {
    return v.is<const char*>() ? trim(v.as<std::string>()) : "";
  }

  static std::string lower(JsonVariantConst v, const char* fallback)
  {
    if (isEmpty(v)) {
      return fallback;
    }
    std::string value = v.as<std::string>();
    for (char& c : value) {
      c = tolower((unsigned char)c);
    }
    return value;
  }

  static std::string format(double value)
  {
    char buffer[24];
    snprintf(buffer, sizeof(buffer), "%g", value);
    return buffer;
  }

  // "d4", " D4 " or 4 -> "D4"
  static std::string portName(JsonVariantConst v)
  {
    if (v.is<int>()) {
      return "D" + format(v.as<int>());
    }
    std::string name = text(v);
    for (char& c : name) {
      c = toupper((unsigned char)c);
    }
    return name.empty() ? "?" : name;
  }

  static const Port* findPort(const std::string& name)
  {
    for (const Port& p : PORTS) {
      if (name == p.name) {
        return &p;
      }
    }
    return nullptr;
  }

  static bool analogPin(int pin)
  {
    for (const Port& p : PORTS) {
      if (p.pin == pin) {
        return p.analog;
      }
    }
    return false;
  }

  bool used(int pin) const
  {
    return pin == s.sensorPin || pin == s.heaterPin || pin == s.buttonPin
           || pin == s.ledOnPin || pin == s.ledOffPin;
  }

  bool port(JsonObjectConst raw, const char* field, bool required, int& pin)
  {
    if (isEmpty(raw[field])) {
      if (required) {
        fail(std::string("\"") + field + "\" is missing", std::string(field) + " ?");
      }
      return !required;
    }
    std::string name = portName(raw[field]);
    const Port* found = findPort(name);
    if (!found) {
      fail(std::string("\"") + field + "\" " + name + " does not exist on the shield, use one of " + PORT_NAMES,
           std::string(field) + " " + name);
      return false;
    }
    if (used(found->pin)) {
      fail("port " + name + " is used twice", "2 x " + name);
      return false;
    }
    pin = found->pin;
    return true;
  }

  // The plugin also accepts numbers written as text ("20").
  static double toNumber(JsonVariantConst v)
  {
    if (v.is<double>()) {
      return v.as<double>();
    }
    if (v.is<const char*>()) {
      std::string value = text(v);
      char* end = nullptr;
      double n = strtod(value.c_str(), &end);
      if (!value.empty() && *end == 0) {
        return n;
      }
    }
    return NAN;
  }

  double number(JsonObjectConst raw, const char* field, double fallback, double min, double max, bool whole = false)
  {
    if (isEmpty(raw[field])) {
      return fallback;
    }
    double n = toNumber(raw[field]);
    if (!isfinite(n) || n < min || n > max || (whole && n != floor(n))) {
      problem(std::string("\"") + field + "\" is not " + (whole ? "an integer" : "a number") + " between "
              + format(min) + " and " + format(max) + ", using " + format(fallback));
      return fallback;
    }
    return n;
  }

  int integer(JsonObjectConst raw, const char* field, int fallback, int min, int max)
  {
    return (int)number(raw, field, fallback, min, max, true);
  }

  Settings& s;
  std::string label;
};

// config_json.h surrounds the JSON with two "//" lines, and an editor may add
// a byte order mark: the JSON is what lies between the first '{' or '[' and
// the last '}' or ']'.
bool findJson(const char* text, const char*& start, size_t& length)
{
  const char* p = text;
  while (*p && *p != '{' && *p != '[') {
    p++;
  }
  const char* end = p + strlen(p);
  while (end > p && end[-1] != '}' && end[-1] != ']') {
    end--;
  }
  start = p;
  length = end - p;
  return length > 0;
}

}  // namespace

Settings readSettings(const char* json)
{
  Settings s;
  Reader reader(s);

  const char* start;
  size_t length;
  if (!findJson(json, start, length)) {
    reader.fail("config_json.h holds no JSON", "JSON vide");
    return s;
  }

  // Keep only what is used here: a Homebridge file can be long.
  JsonDocument filter;
  for (JsonObject wanted : { filter["platforms"].add<JsonObject>(), filter.as<JsonObject>() }) {
    for (const char* key : { "platform", "outputs", "inputs", "sensors", "thermostats", "lcd", "journal" }) {
      wanted[key] = true;
    }
  }
  JsonDocument document;
  DeserializationError error = deserializeJson(document, start, length, DeserializationOption::Filter(filter));
  if (error) {
    reader.fail(std::string("config_json.h is not valid JSON (") + error.c_str() + ")", "JSON invalide");
    return s;
  }

  // A whole Homebridge config.json, or only its GrovePi block.
  JsonObjectConst platform = document.as<JsonObjectConst>();
  if (document["platforms"].is<JsonArrayConst>()) {
    platform = JsonObjectConst();
    for (JsonObjectConst candidate : document["platforms"].as<JsonArrayConst>()) {
      if (candidate["platform"] == "GrovePi") {
        platform = candidate;
        break;
      }
    }
    if (platform.isNull()) {
      reader.fail("no \"GrovePi\" platform in config.json", "GrovePi absent");
      return s;
    }
  }

  for (const char* section : { "outputs", "inputs", "sensors" }) {
    if (platform[section].size() > 0) {
      s.problems.push_back(std::string("\"") + section + "\" only exists on the Raspberry Pi, ignored.");
    }
  }
  JsonArrayConst thermostats = platform["thermostats"].as<JsonArrayConst>();
  if (thermostats.size() == 0) {
    reader.fail("\"thermostats\" is empty: this sketch needs one", "thermostats ?");
  } else {
    if (thermostats.size() > 1) {
      s.problems.push_back("The board runs a single thermostat: only the first one is used.");
    }
    reader.thermostat(thermostats[0].as<JsonObjectConst>());
  }
  reader.lcd(platform["lcd"].as<JsonObjectConst>());
  reader.journal(platform["journal"].as<JsonObjectConst>());
  return s;
}

Settings readSettings()
{
  return readSettings(CONFIG_JSON);
}
