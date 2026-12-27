/*
   Grove Matter thermostat, for an Arduino Nano Matter on a Grove Shield for
   Arduino Nano. Same behaviour as the "thermostats" of homebridge-grovepi,
   without a Raspberry Pi: the board joins Apple Home directly through Matter
   over Thread (a HomePod mini, HomePod 2 or Apple TV 4K is the border router).

   Settings: the config.json of the Homebridge plugin, pasted in config_json.h.

   Modules:
   - DHT11 / DHT22: room temperature and humidity;
   - relay: heats (onoff mode) or presses the heater's push button (push mode);
   - button: switches the thermostat on and off;
   - two LEDs: green while on, red while off; the green one blinks during the
     minimum run time, the red one during the minimum rest time;
   - LCD RGB Backlight: state, temperature, setpoint, pairing code;
   - ultrasonic ranger: lights the screen when a hand comes close.

   Apple Home shows a thermostat (Off / Heat + setpoint), a humidity sensor,
   the screen backlight as a colour light and, in push mode, a
   "<name> resynchro" outlet that inverts the assumed heater state.

   The regulation runs on the board itself: it keeps working without the
   network. Mode, setpoint and the assumed heater state are kept in flash.

   Build: Arduino IDE with the "Silicon Labs" boards package, board
   "Arduino Nano Matter", menu Tools > Protocol stack > Matter.
*/
#include <Matter.h>
#include <MatterThermostat.h>
#include <MatterHumidity.h>
#include <MatterLightbulb.h>
#include <MatterOnOffPluginUnit.h>
#include <EEPROM.h>
#include "Settings.h"
#include "Dht.h"
#include "GroveLcd.h"

MatterThermostat matterThermostat;
MatterHumidity matterHumidity;
MatterColorLightbulb matterScreen;
MatterOnOffPluginUnit matterResync;   // push mode only

Settings settings;
Dht dht;
GroveLcd lcd;

// ---- State ---------------------------------------------------------------
bool thermostatOn = false;   // mode Heat (true) or Off
float target = 20;
bool heating = false;        // relay closed (onoff) or assumed heater state (push)
uint32_t heatingSince = 0;   // millis() of the last heater change
bool held = false;           // a minimum run or rest time is running (LED blinking)
bool resynced = false;       // resynced while off: no press until the next request
uint32_t resyncedAt = 0;
const uint32_t RESYNC_WAIT_MS = 10 * 60000UL;  // then back to Off without a press
uint32_t waitMs = 0;         // > 0 while a minimum time holds the heater

bool sensorKnown = false;     // false until the first reading (or 3 failures)
bool haveTemperature = false;
float temperature = 0;
float humidity = 0;
int failedReadings = 0;

// Stove check: the temperature must follow a start or a stop.
struct {
  bool pending;
  bool heating;
  uint32_t since;
  float temperature;
} check;

uint32_t pulseEnd = 0;       // push mode: when to release the relay
bool pulsing = false;
uint32_t wakeUntil = 0;      // ultrasonic ranger: screen lit until then
bool woken = false;

// ---- Flash storage -------------------------------------------------------
struct Saved {
  uint32_t magic;
  uint8_t on;
  uint8_t heating;
  int16_t target10;
  uint8_t held;
  uint8_t resynced;
  uint8_t unused[2];
};
static const uint32_t SAVED_MAGIC = 0x47524F57;
Saved lastSaved;

float clampTarget(float value)
{
  return constrain(value, (float)settings.minTemperature, (float)settings.maxTemperature);
}

void loadState()
{
  Saved s;
  EEPROM.get(0, s);
  if (s.magic == SAVED_MAGIC) {
    thermostatOn = s.on;
    heating = settings.push && s.heating;
    held = s.held;
    resynced = settings.push && s.resynced;
    if (resynced) thermostatOn = false;  // restarted while waiting for a request
    target = clampTarget(s.target10 / 10.0f);
  }
  lastSaved = s;
}

void saveState()
{
  Saved s = { SAVED_MAGIC, thermostatOn, (uint8_t)(settings.push && heating), (int16_t)lroundf(target * 10), held, resynced, { 0, 0 } };
  if (memcmp(&s, &lastSaved, sizeof(s)) != 0) {
    EEPROM.put(0, s);
    lastSaved = s;
  }
}

// ---- Outputs -------------------------------------------------------------
const uint32_t BLINK_MS = 1000;   // 1 s on, 1 s off

// Minimum time in the current state (run or rest).
uint32_t minimumMs()
{
  return (uint32_t)((heating ? settings.minOnTime : settings.minOffTime) * 60000.0);
}

// The LED of the running minimum time blinks, the other one shows on / off.
void setLeds()
{
  bool on = thermostatOn;
  bool off = !thermostatOn;
  if (held) {
    bool lit = ((millis() - heatingSince) / BLINK_MS) % 2 == 0;
    (heating ? on : off) = lit;
  }
  if (settings.ledOnPin >= 0) digitalWrite(settings.ledOnPin, on ? HIGH : LOW);
  if (settings.ledOffPin >= 0) digitalWrite(settings.ledOffPin, off ? HIGH : LOW);
}

void driveHeater(bool on)
{
  if (settings.push) {
    digitalWrite(settings.heaterPin, HIGH);   // press the heater's button...
    pulsing = true;
    pulseEnd = millis() + (uint32_t)lround(settings.pulse * 1000);  // ...released in loop()
  } else {
    digitalWrite(settings.heaterPin, on ? HIGH : LOW);
  }
}

// ---- Stove check ---------------------------------------------------------
void startCheck()
{
  check.pending = haveTemperature && settings.stoveCheck > 0;
  check.heating = heating;
  check.since = millis();
  check.temperature = temperature;
}

// `stoveCheck` minutes after a start the temperature must have risen by
// `stoveRise`; after a stop it must no longer be rising.
void pollCheck()
{
  if (!check.pending || millis() - check.since < (uint32_t)(settings.stoveCheck * 60000.0)) {
    return;
  }
  check.pending = false;
  if (check.heating != heating) {
    return;
  }
  const char* event = heating ? "start" : "stop";
  if (!haveTemperature) {
    Serial.printf("Stove check impossible after the %s: no temperature\n", event);
    return;
  }
  float delta = lroundf((temperature - check.temperature) * 10) / 10.0f;
  bool rising = delta >= (float)settings.stoveRise;
  if (rising == heating) {
    Serial.printf("Stove check after the %s: %+.1f C, ok\n", event, delta);
  } else if (heating) {
    Serial.printf("WARNING: only %+.1f C since the start, the heater does not seem to run\n", delta);
  } else {
    Serial.printf("WARNING: %+.1f C since the stop, the heater may still be running\n", delta);
  }
}

// Decide whether to heat, and switch the heater if needed.
void regulate()
{
  if (held && millis() - heatingSince >= minimumMs()) {
    held = false;
    saveState();
    setLeds();
  }
  if (pulsing || !sensorKnown) {
    return;                        // one press at a time; nothing before the first reading
  }
  if (resynced) {
    if (thermostatOn && millis() - resyncedAt >= RESYNC_WAIT_MS) {
      thermostatOn = false;
      saveState();
      setLeds();
      Serial.println("No request since the resync: thermostat off, nothing pressed");
    }
    return;
  }
  bool wanted = heating;
  bool mustStop = !thermostatOn || !haveTemperature;
  if (mustStop) {
    wanted = false;
  } else if (temperature < target - (float)settings.hysteresis) {
    wanted = true;
  } else if (temperature > target + (float)settings.hysteresis) {
    wanted = false;
  }

  waitMs = 0;
  if (wanted != heating && !mustStop && held) {
    waitMs = minimumMs() - (millis() - heatingSince);
    wanted = heating;
  }
  if (wanted == heating) {
    return;
  }
  driveHeater(wanted);
  heating = wanted;
  heatingSince = millis();
  held = minimumMs() > 0;
  saveState();
  setLeds();
  startCheck();
  Serial.printf("Heating %s (%.1f C, target %.1f C)\n", heating ? "on" : "off", temperature, target);
}

void setThermostatOn(bool on)
{
  if (on == thermostatOn) {
    return;
  }
  thermostatOn = on;
  resynced = false;
  Serial.printf("Thermostat %s\n", on ? "on" : "off");
  saveState();
  setLeds();
  regulate();
}

// The heater is not in the state we assume: invert it without pressing.
// If the thermostat is off and the heater now assumed on, it goes to Heat, so
// that switching it off stops the heater. Nothing is pressed until a request;
// without one it goes back to Off, so that a resync made by mistake does not
// let a later "off" light a heater that is really off. A second resync undoes
// the first. If the thermostat was already on, it regulates from the new state.
void resync()
{
  heating = !heating;
  bool wasOff = !thermostatOn || resynced;
  resynced = wasOff && heating;
  thermostatOn = !wasOff || heating;
  resyncedAt = millis();
  held = false;                    // unknown start: no minimum time applies
  check.pending = false;
  saveState();
  Serial.printf("Heater now assumed %s (resync)\n", heating ? "on" : "off");
  setLeds();
  regulate();
}

// ---- Inputs --------------------------------------------------------------
bool readModule(float& t, float& h)
{
  if (settings.sensorType != SensorType::Analog) {
    return dht.read(t, h);
  }
  int raw = analogRead(settings.sensorPin);   // 0..1023, see setup()
  if (raw <= 0 || raw >= 1023) {
    return false;
  }
  float ratio = (1023 - raw) / (float)raw;    // thermistor / 10 kohm
  t = 1 / (logf(ratio) / settings.bValue + 1 / 298.15f) - 273.15f;
  h = 0;
  return true;
}

void readSensor()
{
  float t, h;
  bool ok = readModule(t, h);
  if (!ok) {
    delay(50);
    ok = readModule(t, h);         // one quick retry
  }
  if (ok) {
    // temperatureOffset corrects the sensor, for Home, the LCD and the regulation.
    temperature = lroundf((t + (float)settings.temperatureOffset) * 10) / 10.0f;
    humidity = h;
    haveTemperature = true;
    sensorKnown = true;
    failedReadings = 0;
  } else if (++failedReadings >= 3 && (haveTemperature || !sensorKnown)) {
    haveTemperature = false;       // the relay is cut by regulate()
    sensorKnown = true;
    Serial.println("No temperature: heating stopped for safety");
  }
  regulate();
}

void pollButton()
{
  if (settings.buttonPin < 0) {
    return;
  }
  static int stable = LOW;
  static int last = LOW;
  static uint32_t changedAt = 0;
  int level = digitalRead(settings.buttonPin);  // the Grove button reads HIGH when pressed
  if (level != last) {
    last = level;
    changedAt = millis();
  }
  if (level != stable && millis() - changedAt > 40) {
    stable = level;
    if (stable == HIGH) {
      setThermostatOn(!thermostatOn);
    }
  }
}

void pollRanger()
{
  if (settings.wakePin < 0) {
    return;
  }
  static uint32_t lastPing = 0;
  if (millis() - lastPing < 200) {
    return;
  }
  lastPing = millis();
  pinMode(settings.wakePin, OUTPUT);
  digitalWrite(settings.wakePin, LOW);
  delayMicroseconds(2);
  digitalWrite(settings.wakePin, HIGH);
  delayMicroseconds(10);
  digitalWrite(settings.wakePin, LOW);
  pinMode(settings.wakePin, INPUT);
  unsigned long echo = pulseIn(settings.wakePin, HIGH, 30000);
  if (echo > 0 && echo / 58 < (unsigned long)settings.wakeDistance) {
    wakeUntil = millis() + (uint32_t)(settings.wakeDuration * 1000);
    woken = true;
  }
}

// ---- Matter --------------------------------------------------------------
bool matterReady = false;
MatterThermostat::thermostat_mode_t lastMode;
int16_t lastSetpoint = 0;
float lastPublishedTemperature = -1000;
float lastPublishedHumidity = -1;

void publishToMatter()
{
  if (!matterReady) {
    return;
  }
  MatterThermostat::thermostat_mode_t mode = thermostatOn ? MatterThermostat::HEAT : MatterThermostat::OFF;
  if (mode != lastMode) {
    matterThermostat.set_system_mode(mode);
    lastMode = mode;
  }
  int16_t setpoint = (int16_t)lroundf(target * 100);
  if (setpoint != lastSetpoint) {
    matterThermostat.set_heating_setpoint(target);
    lastSetpoint = matterThermostat.get_heating_setpoint_raw();
  }
  if (haveTemperature && temperature != lastPublishedTemperature) {
    matterThermostat.set_local_temperature(temperature);
    lastPublishedTemperature = temperature;
  }
  if (settings.sensorType != SensorType::Analog && haveTemperature && humidity != lastPublishedHumidity) {
    matterHumidity.set_measured_value(humidity);
    lastPublishedHumidity = humidity;
  }
}

// Changes made in Apple Home.
void pollMatter()
{
  if (!matterReady) {
    matterReady = Matter.isDeviceCommissioned() && matterThermostat.is_online();
    if (!matterReady) {
      return;
    }
    Serial.println("Matter device online");
    // The absolute limits (7..30 by default) must be widened first.
    matterThermostat.set_absolute_minimum_heating_setpoint(settings.minTemperature);
    matterThermostat.set_minimum_heating_setpoint(settings.minTemperature);
    matterThermostat.set_absolute_maximum_heating_setpoint(settings.maxTemperature);
    matterThermostat.set_maximum_heating_setpoint(settings.maxTemperature);
    lastMode = (MatterThermostat::thermostat_mode_t)0xFF;   // publish everything
    lastSetpoint = INT16_MIN;
    lastPublishedTemperature = -1000;
    lastPublishedHumidity = -1;
    publishToMatter();
    return;
  }

  MatterThermostat::thermostat_mode_t mode = matterThermostat.get_system_mode();
  if (mode != lastMode) {
    lastMode = mode;
    setThermostatOn(mode == MatterThermostat::HEAT);
  }
  int16_t setpoint = matterThermostat.get_heating_setpoint_raw();
  if (setpoint != lastSetpoint) {
    lastSetpoint = setpoint;
    target = clampTarget(setpoint / 100.0f);
    if (thermostatOn) resynced = false;
    Serial.printf("Target %.1f C\n", target);
    saveState();
    regulate();
  }
  static uint32_t resyncOffAt = 0;
  if (settings.push && matterResync.get_onoff()) {
    if (resyncOffAt == 0) {
      resync();
      resyncOffAt = millis() + 1000;  // the outlet acts as a button
    } else if ((int32_t)(millis() - resyncOffAt) >= 0) {
      matterResync.set_onoff(false);
      resyncOffAt = 0;
    }
  }
}

// ---- Screen --------------------------------------------------------------
void updateScreen()
{
  if (!lcd.present()) {
    return;
  }
  static uint32_t lastUpdate = 0;
  if (millis() - lastUpdate < 250) {
    return;
  }
  lastUpdate = millis();

  // Backlight: the Matter light; the ranger lights it for a while.
  bool lightOn = true;
  uint8_t r = 255, g = 255, b = 255;
  if (matterReady) {
    lightOn = matterScreen.get_onoff();
    matterScreen.get_rgb(&r, &g, &b);
  }
  static bool wasLightOn = true;
  if (lightOn != wasLightOn) {
    wasLightOn = lightOn;
    woken = false;                 // a change made in Home cancels the wake-up
  }
  bool awake = woken && (int32_t)(wakeUntil - millis()) > 0;
  if (!awake) {
    woken = false;
  }
  bool show = lightOn || awake || !Matter.isDeviceCommissioned();
  if (!show) {
    lcd.setColor(0, 0, 0);
    lcd.setDisplay(false);
    return;
  }
  if (!lightOn) {
    r = g = b = 255;                // woken while off from Home: white
  }
  lcd.setDisplay(true);
  lcd.setColor(r, g, b);

  char line[40];
  const char* state = settings.english
                      ? (heating ? "Heating" : thermostatOn ? "Idle" : "Off")
                      : (heating ? "Chauffe" : thermostatOn ? "Attente" : "Arrêt");
  if (haveTemperature) {
    snprintf(line, sizeof(line), "%s %.1f\xC2\xB0", state, temperature);
  } else {
    snprintf(line, sizeof(line), "%s --.-\xC2\xB0", state);
  }
  lcd.print(0, line);

  if (!Matter.isDeviceCommissioned()) {
    snprintf(line, sizeof(line), "Code %s", Matter.getManualPairingCode().c_str());
    lcd.print(1, line);
    return;
  }
  int page = settings.rotate > 0 ? (millis() / (settings.rotate * 1000UL)) % 3 : 0;
  if (page == 1 && haveTemperature && settings.sensorType != SensorType::Analog) {
    snprintf(line, sizeof(line), settings.english ? "Humidity %d%%" : "Humidité %d%%", (int)lroundf(humidity));
  } else if (page == 2 && waitMs > 0) {
    snprintf(line, sizeof(line), "%s: %lu min",
             settings.english ? (heating ? "Stop" : "Start") : (heating ? "Arrêt" : "Marche"), (unsigned long)((waitMs + 59999) / 60000));
  } else if (page == 2 && !Matter.isDeviceThreadConnected()) {
    snprintf(line, sizeof(line), settings.english ? "No Thread" : "Thread absent");
  } else {
    snprintf(line, sizeof(line), settings.english ? "Target %.1f\xC2\xB0" : "Consigne %.1f\xC2\xB0", target);
  }
  lcd.print(1, line);
}

// ---- Arduino -------------------------------------------------------------
void printProblems()
{
  for (const std::string& problem : settings.problems) {
    Serial.printf("config.json: %s\n", problem.c_str());
  }
}

// Matter names hold 31 bytes; do not cut an accented letter in two.
std::string matterName(std::string name)
{
  if (name.size() > 31) {
    size_t end = 31;
    while (end > 0 && ((unsigned char)name[end] & 0xC0) == 0x80) {
      end--;
    }
    name.resize(end);
  }
  return name;
}

void setup()
{
  Serial.begin(115200);
  settings = readSettings();
  printProblems();
  if (!settings.valid) {
    // Drive nothing, and say why on the screen when there is one.
    if (lcd.begin()) {
      lcd.setColor(255, 0, 0);
      lcd.print(0, "config.json");
      lcd.print(1, settings.fatal.c_str());
    }
    return;
  }

  pinMode(settings.heaterPin, OUTPUT);
  digitalWrite(settings.heaterPin, LOW);
  if (settings.buttonPin >= 0) pinMode(settings.buttonPin, INPUT);
  if (settings.ledOnPin >= 0) pinMode(settings.ledOnPin, OUTPUT);
  if (settings.ledOffPin >= 0) pinMode(settings.ledOffPin, OUTPUT);

  target = settings.target;
  loadState();
  // No clock survives a restart: a minimum time that was running starts again
  // from zero, so a power cut never makes a pellet stove start or stop too early.
  heatingSince = millis();
  setLeds();
  if (settings.sensorType == SensorType::Analog) {
    analogReadResolution(10);
  } else {
    dht.begin(settings.sensorPin, settings.sensorType == SensorType::Dht11 ? 11 : 22);
  }
  if (settings.lcd) {
    lcd.begin();
    lcd.print(0, settings.english ? "Starting..." : "Démarrage...");
  }

  Matter.begin();
  // Names can only be set once the endpoints exist.
  matterThermostat.begin();
  matterThermostat.set_device_name(matterName(settings.name).c_str());
  matterThermostat.set_vendor_name("Grove");
  matterThermostat.set_product_name("Grove thermostat");
  if (settings.sensorType != SensorType::Analog) {
    matterHumidity.begin();
    matterHumidity.set_device_name(matterName(settings.name + " humidité").c_str());
  }
  if (settings.lcd) {
    matterScreen.begin();
    matterScreen.set_device_name(matterName(settings.lcdName).c_str());
  }
  if (settings.push) {
    matterResync.begin();
    matterResync.set_device_name(matterName(settings.name + " resynchro").c_str());
  }

  if (!Matter.isDeviceCommissioned()) {
    Serial.println("Not commissioned yet. Add it in Apple Home with:");
    Serial.printf("Manual pairing code: %s\n", Matter.getManualPairingCode().c_str());
    Serial.printf("QR code URL: %s\n", Matter.getOnboardingQRCodeUrl().c_str());
  }

  readSensor();
}

void loop()
{
  static uint32_t lastReading = millis();
  static uint32_t lastRegulation = 0;
  static uint32_t lastLog = millis();

  if (!settings.valid) {
    if (millis() - lastLog >= 10000) {       // the serial monitor may open late
      lastLog = millis();
      printProblems();
    }
    delay(100);
    return;
  }

  if (pulsing && (int32_t)(millis() - pulseEnd) >= 0) {
    digitalWrite(settings.heaterPin, LOW);
    pulsing = false;
  }
  pollCheck();     // before the regulation: a minimum time may end at the same moment
  uint32_t interval = sensorKnown ? (uint32_t)(settings.interval * 1000) : 2000;
  if (millis() - lastReading >= interval) {
    lastReading = millis();
    readSensor();
  }
  if (millis() - lastRegulation >= 1000) {   // ends the minimum times
    lastRegulation = millis();
    regulate();
  }
  if (settings.journal && settings.temperatureInterval > 0
      && millis() - lastLog >= (uint32_t)(settings.temperatureInterval * 60000.0)) {
    lastLog = millis();
    Serial.printf("%s: %.1f C, target %.1f C, thermostat %s, heating %s\n", settings.name.c_str(),
                  haveTemperature ? temperature : NAN, target, thermostatOn ? "on" : "off", heating ? "yes" : "no");
  }
  pollButton();
  pollRanger();
  pollMatter();
  publishToMatter();
  setLeds();
  updateScreen();
  delay(10);
}
