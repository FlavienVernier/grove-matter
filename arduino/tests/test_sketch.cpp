// Runs the whole sketch on a simulated board: clock, pins, sensor, LCD, Matter.
//   test_sketch                    runs the tests
//   test_sketch --settings < json  prints the settings read (test_settings.mjs)
#include <iostream>
#include <iterator>
#include <Arduino.h>
#include "../grove_matter_thermostat/Settings.h"

namespace sim {
uint64_t now = 0;
int pins[32];
int modes[32];
int analog = 0;
unsigned long echo = 0;
std::string serial;
bool sensorOk = true;
float temperature = 20;
std::string lines[2];
bool display = true;
const char* config = "{}";
}

// Hardware drivers, replaced.
#include "../grove_matter_thermostat/Dht.h"
#include "../grove_matter_thermostat/GroveLcd.h"
void Dht::begin(int, int) {}
bool Dht::read(float& t, float& h) { t = sim::temperature; h = 45; return sim::sensorOk; }
bool GroveLcd::begin() { return found = true; }
void GroveLcd::setColor(uint8_t, uint8_t, uint8_t) {}
void GroveLcd::setDisplay(bool on) { sim::display = on; }
void GroveLcd::print(uint8_t row, const char* text) { sim::lines[row] = text; }

#define readSettings() readSettings(sim::config)
#include "../grove_matter_thermostat/grove_matter_thermostat.ino"
#undef readSettings

static int failures = 0;
#define CHECK(condition) \
  do { if (!(condition)) { failures++; printf("FAILED line %d: %s\n", __LINE__, #condition); } } while (0)

static int presses = 0;

static void run(double seconds)
{
  uint64_t end = sim::now + (uint64_t)(seconds * 1000);
  while (sim::now < end) {
    int before = sim::pins[4];
    loop();
    if (!before && sim::pins[4]) presses++;
  }
}

// Power on. `keepFlash`: a restart of the same board.
static void boot(const char* config, bool keepFlash = false)
{
  sim::config = config;
  if (!keepFlash) {
    EEPROM = EepromStub();
    matterThermostat = MatterThermostat();
  }
  matterResync = MatterOnOffPluginUnit();
  matterHumidity = MatterHumidity();
  matterScreen = MatterColorLightbulb();
  for (int& mode : sim::modes) mode = -1;
  memset(sim::pins, 0, sizeof(sim::pins));
  sim::serial.clear();
  sim::sensorOk = true;
  thermostatOn = heating = held = resynced = pulsing = woken = false;
  sensorKnown = haveTemperature = matterReady = false;
  failedReadings = 0;
  waitMs = 0;
  check = {};
  presses = 0;
  setup();
}

static bool logged(const char* text) { return sim::serial.find(text) != std::string::npos; }

// Changes of a LED over 10 s: 0 when steady, about 10 when blinking.
static int blinks(int pin)
{
  int changes = 0, last = sim::pins[pin];
  for (int i = 0; i < 100; i++) {
    run(0.1);
    if (sim::pins[pin] != last) changes++;
    last = sim::pins[pin];
  }
  return changes;
}

static const char* STOVE = R"({"bridge":{"name":"Homebridge","pin":"031-45-154"},"accessories":[],
  "platforms":[{"platform":"config","port":8581},{"platform":"GrovePi","model":"grovepi+","thermostats":[{
  "name":"Poêle","sensorType":"dht11","sensorPort":"D6","heaterPort":"D4","heaterMode":"push","pulse":2,
  "buttonPort":"D2","ledOnPort":"A0","ledOffPort":"A2","temperatureOffset":2,"minOnTime":30,"minOffTime":20}],
  "lcd":{"enabled":true,"name":"Écran","wakePort":"A6"}}]})";

static void testStove()
{
  sim::temperature = 16;
  boot(STOVE);
  run(5);
  CHECK(settings.valid && settings.problems.empty());
  CHECK(fabsf(matterThermostat.local - 18) < 0.01);        // offset applied for Home
  CHECK(matterResync.begun && matterResync.name == "Poêle resynchro");
  CHECK(matterScreen.begun && matterScreen.name == "Écran");
  CHECK(!heating && sim::pins[16] && !sim::pins[14]);
  CHECK(blinks(14) == 0 && blinks(16) == 0);

  matterThermostat.mode = MatterThermostat::HEAT;          // from Home
  run(0.5);
  CHECK(heating && sim::pins[4] == HIGH);
  run(1.2);
  CHECK(sim::pins[4] == HIGH);                             // 2 s press
  run(0.6);
  CHECK(sim::pins[4] == LOW && presses == 1);
  int green = blinks(14);
  CHECK(green >= 9 && green <= 11 && blinks(16) == 0 && !sim::pins[16]);

  sim::temperature = 20;                                   // 22 corrected: too warm, but held
  run(20 * 60);
  CHECK(heating && presses == 1 && waitMs > 0);
  run(10 * 60);
  CHECK(!heating && presses == 2);
  CHECK(logged("Stove check after the start: +4.0 C, ok"));
  int red = blinks(16);
  CHECK(red >= 9 && red <= 11 && blinks(14) == 0 && sim::pins[14]);

  sim::temperature = 16;
  run(15 * 60);
  CHECK(!heating);                                         // rest time
  run(6 * 60);
  CHECK(heating && presses == 3);
  run(31 * 60);
  CHECK(logged("WARNING: only +0.0 C since the start"));
  CHECK(blinks(14) == 0 && sim::pins[14]);

  // Restart after the minimum time: nothing is pressed, the state is kept.
  boot(STOVE, true);
  run(60);
  CHECK(heating && !held && presses == 0);
  // Sensor lost: stops at once.
  sim::sensorOk = false;
  run(120);
  CHECK(!heating && presses == 1 && held);
  // Resync: no press by itself and no minimum time any more.
  sim::sensorOk = true;
  sim::temperature = 18;                                   // 20 corrected, in the range
  run(60);
  matterResync.on = true;
  run(3);
  CHECK(heating && !held && presses == 1 && !matterResync.on);
}

static void tapResync()
{
  matterResync.on = true;
  run(3);
}

// Resync while the thermostat is off: it goes to Heat, without a press.
static void testResyncWhileOff()
{
  sim::temperature = 25;                                   // too warm: still no press
  boot(STOVE);
  run(5);
  tapResync();
  run(60);
  CHECK(heating && thermostatOn && matterThermostat.mode == MatterThermostat::HEAT && presses == 0);
  matterThermostat.mode = MatterThermostat::OFF;
  run(5);
  CHECK(!heating && !resynced && presses == 1);

  boot(STOVE);                                             // a second resync undoes the first
  run(5);
  tapResync();
  tapResync();
  CHECK(!heating && !thermostatOn && !resynced && presses == 0);

  tapResync();                                             // no answer: back to Off
  run(11 * 60);
  CHECK(heating && !thermostatOn && matterThermostat.mode == MatterThermostat::OFF && presses == 0);

  boot(STOVE);                                             // restart while waiting
  run(5);
  tapResync();
  boot(STOVE, true);
  run(60);
  CHECK(heating && !thermostatOn && presses == 0);
  matterThermostat.mode = MatterThermostat::HEAT;          // a request: regulates again
  run(5);
  CHECK(!heating && presses == 1);
}

static void testLongUptime()
{
  sim::temperature = 16;
  boot(STOVE);
  setThermostatOn(true);
  run(3);
  CHECK(heating && held);
  run(31 * 60);
  sim::now = heatingSince + (1ULL << 32) + 1000;           // millis() came back to the start
  loop();
  CHECK(!held && heating);
}

static void testButtonAndRanger()
{
  sim::temperature = 25;
  boot(STOVE);
  run(1);
  sim::pins[2] = HIGH;
  run(0.2);
  sim::pins[2] = LOW;
  run(0.2);
  CHECK(thermostatOn && matterThermostat.mode == MatterThermostat::HEAT);
  matterScreen.on = false;
  run(1);
  CHECK(!sim::display);
  sim::echo = 5 * 58;
  run(0.5);
  sim::echo = 0;
  run(5);
  CHECK(sim::display);
  run(30);
  CHECK(!sim::display);
}

static void testOnOffWithoutOptions()
{
  sim::analog = 512;                                       // about 25 °C
  boot(R"({"platform":"GrovePi","thermostats":[{"name":"Radiateur","sensorType":"temperature","sensorPort":"A2",
    "heaterPort":"D4","minOnTime":0,"minOffTime":0,"minTemperature":5,"maxTemperature":35,"target":27}]})");
  run(2);
  CHECK(fabsf(matterThermostat.local - 25) < 0.2);
  CHECK(!matterResync.begun && !matterHumidity.begun && !matterScreen.begun);
  CHECK(matterThermostat.min == 5 && matterThermostat.max == 35 && matterThermostat.setpoint == 2700);
  matterThermostat.mode = MatterThermostat::HEAT;
  run(10);
  CHECK(sim::pins[4] == HIGH && !held);
  matterThermostat.setpoint = 2000;
  run(2);
  CHECK(sim::pins[4] == LOW);
}

static void testRaspberryPortsDriveNothing()
{
  boot(R"({"platform":"GrovePi","thermostats":[{"name":"Chauffage","sensorPort":"D7","heaterPort":"D4"}]})");
  run(30);
  CHECK(!settings.valid && logged("\"sensorPort\" D7 does not exist on the shield"));
  CHECK(sim::lines[1] == "sensorPort D7");
  for (int mode : sim::modes) CHECK(mode == -1);
  CHECK(!matterThermostat.begun);
}

static void testBadFiles()
{
  for (const char* json : { "", "// nothing", "{\"platforms\": [", "{\"platforms\": []}", "[1, 2]",
                            "{\"thermostats\": [null]}", "{\"thermostats\": [{\"name\": \"x\", \"sensorPort\": \"D4\", \"heaterPort\": \"D4\"}]}" }) {
    Settings s = readSettings(json);
    CHECK(!s.valid && !s.fatal.empty() && s.fatal.size() <= 16);
  }
}

static void testDefaultFile()
{
  Settings s = readSettings();
  CHECK(s.valid && s.problems.empty() && s.lcd && s.push);
}

static int printSettings()
{
  std::string json((std::istreambuf_iterator<char>(std::cin)), std::istreambuf_iterator<char>());
  Settings s = readSettings(json.c_str());
  const char* types[] = { "dht11", "dht22", "temperature" };
  printf("{\"valid\":%s,\"name\":\"%s\",\"sensorType\":\"%s\",\"ports\":[%d,%d,%d,%d,%d],\"heaterMode\":\"%s\","
         "\"pulse\":%.10g,\"minOnTime\":%.10g,\"minOffTime\":%.10g,\"stoveCheck\":%.10g,\"stoveRise\":%.10g,"
         "\"interval\":%.10g,\"hysteresis\":%.10g,\"temperatureOffset\":%.10g,\"minTemperature\":%.10g,"
         "\"maxTemperature\":%.10g,\"target\":%.10g,\"bValue\":%d,",
         s.valid ? "true" : "false", s.name.c_str(), types[(int)s.sensorType], s.sensorPin, s.heaterPin, s.buttonPin,
         s.ledOnPin, s.ledOffPin, s.push ? "push" : "onoff", s.pulse, s.minOnTime, s.minOffTime, s.stoveCheck,
         s.stoveRise, s.interval, s.hysteresis, s.temperatureOffset, s.minTemperature, s.maxTemperature, s.target, s.bValue);
  printf("\"lcd\":%s,\"lcdName\":\"%s\",\"rotate\":%d,\"language\":\"%s\",\"wakePin\":%d,\"wakeDistance\":%d,"
         "\"wakeDuration\":%.10g,\"journal\":%s,\"temperatureInterval\":%.10g,\"problems\":%zu}\n",
         s.lcd ? "true" : "false", s.lcdName.c_str(), s.rotate, s.english ? "en" : "fr", s.wakePin, s.wakeDistance,
         s.wakeDuration, s.journal ? "true" : "false", s.temperatureInterval, s.problems.size());
  return 0;
}

int main(int argc, char** argv)
{
  if (argc > 1 && strcmp(argv[1], "--settings") == 0) {
    return printSettings();
  }
  testStove();
  testResyncWhileOff();
  testLongUptime();
  testButtonAndRanger();
  testOnOffWithoutOptions();
  testRaspberryPortsDriveNothing();
  testBadFiles();
  testDefaultFile();
  printf(failures ? "%d failure(s)\n" : "sketch: all tests passed\n", failures);
  return failures ? 1 : 0;
}
