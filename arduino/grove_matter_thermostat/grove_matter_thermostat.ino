/*
   Grove Matter thermostat, for an Arduino Nano Matter on a Grove Shield for
   Arduino Nano. Same behaviour as the "thermostats" of homebridge-grovepi,
   without a Raspberry Pi: the board joins Apple Home directly through Matter
   over Thread (a HomePod mini, HomePod 2 or Apple TV 4K is the border router).

   Modules (ports in config.h):
   - DHT11 / DHT22: room temperature and humidity;
   - relay: heats (onoff mode) or presses the heater's push button (push mode);
   - button: switches the thermostat on and off;
   - two LEDs: green while on, red while off;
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
#include "config.h"
#include "Dht.h"
#include "GroveLcd.h"

MatterThermostat matterThermostat;
MatterHumidity matterHumidity;
MatterColorLightbulb matterScreen;
#if HEATER_PUSH
MatterOnOffPluginUnit matterResync;
#endif

Dht dht(DHT_PIN, DHT_TYPE);
GroveLcd lcd;

// ---- State ---------------------------------------------------------------
bool thermostatOn = false;   // mode Heat (true) or Off
float target = DEFAULT_TARGET;
bool heating = false;        // relay closed (onoff) or assumed heater state (push)
uint32_t heatingSince = 0;   // millis() of the last heater change
bool noMinimum = false;      // after a resync, the minimum times do not apply
uint32_t waitMs = 0;         // > 0 while a minimum time holds the heater

bool sensorKnown = false;     // false until the first reading (or 3 failures)
bool haveTemperature = false;
float temperature = 0;
float humidity = 0;
int failedReadings = 0;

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
};
static const uint32_t SAVED_MAGIC = 0x47524F56;  // "GROV"
Saved lastSaved;

void loadState()
{
  Saved s;
  EEPROM.get(0, s);
  if (s.magic == SAVED_MAGIC) {
    thermostatOn = s.on;
    heating = HEATER_PUSH && s.heating;
    target = constrain(s.target10 / 10.0f, MIN_TEMPERATURE, MAX_TEMPERATURE);
  }
  lastSaved = s;
}

void saveState()
{
  Saved s = { SAVED_MAGIC, thermostatOn, (uint8_t)(HEATER_PUSH && heating), (int16_t)lroundf(target * 10) };
  if (memcmp(&s, &lastSaved, sizeof(s)) != 0) {
    EEPROM.put(0, s);
    lastSaved = s;
  }
}

// ---- Outputs -------------------------------------------------------------
void setLeds()
{
  if (LED_ON_PIN >= 0) digitalWrite(LED_ON_PIN, thermostatOn ? HIGH : LOW);
  if (LED_OFF_PIN >= 0) digitalWrite(LED_OFF_PIN, thermostatOn ? LOW : HIGH);
}

void driveHeater(bool on)
{
#if HEATER_PUSH
  (void)on;
  digitalWrite(RELAY_PIN, HIGH);   // press the heater's button...
  pulsing = true;
  pulseEnd = millis() + PULSE_MS;  // ...released in loop()
#else
  digitalWrite(RELAY_PIN, on ? HIGH : LOW);
#endif
}

// Decide whether to heat, and switch the heater if needed.
void regulate()
{
  if (pulsing || !sensorKnown) {
    return;                        // one press at a time; nothing before the first reading
  }
  bool wanted = heating;
  bool mustStop = !thermostatOn || !haveTemperature;
  if (mustStop) {
    wanted = false;
  } else if (temperature < target - HYSTERESIS) {
    wanted = true;
  } else if (temperature > target + HYSTERESIS) {
    wanted = false;
  }

  waitMs = 0;
  if (wanted != heating && !mustStop && !noMinimum) {
    uint32_t minimum = (uint32_t)(heating ? MIN_ON_MINUTES : MIN_OFF_MINUTES) * 60000UL;
    uint32_t elapsed = millis() - heatingSince;
    if (elapsed < minimum) {
      waitMs = minimum - elapsed;
      wanted = heating;
    }
  }
  if (wanted == heating) {
    return;
  }
  driveHeater(wanted);
  heating = wanted;
  heatingSince = millis();
  noMinimum = false;
  saveState();
  Serial.printf("Heating %s (%.1f C, target %.1f C)\n", heating ? "on" : "off", temperature, target);
}

void setThermostatOn(bool on)
{
  if (on == thermostatOn) {
    return;
  }
  thermostatOn = on;
  Serial.printf("Thermostat %s\n", on ? "on" : "off");
  saveState();
  setLeds();
  regulate();
}

#if HEATER_PUSH
// The heater is not in the state we assume: invert it without pressing.
void resync()
{
  heating = !heating;
  noMinimum = true;
  saveState();
  Serial.printf("Heater now assumed %s (resync)\n", heating ? "on" : "off");
  regulate();
}
#endif

// ---- Inputs --------------------------------------------------------------
void readSensor()
{
  float t, h;
  bool ok = dht.read(t, h);
  if (!ok) {
    delay(50);
    ok = dht.read(t, h);           // one quick retry
  }
  if (ok) {
    temperature = t;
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
  if (BUTTON_PIN < 0) {
    return;
  }
  static int stable = LOW;
  static int last = LOW;
  static uint32_t changedAt = 0;
  int level = digitalRead(BUTTON_PIN);  // the Grove button reads HIGH when pressed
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
  if (WAKE_PIN < 0) {
    return;
  }
  static uint32_t lastPing = 0;
  if (millis() - lastPing < 200) {
    return;
  }
  lastPing = millis();
  pinMode(WAKE_PIN, OUTPUT);
  digitalWrite(WAKE_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(WAKE_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(WAKE_PIN, LOW);
  pinMode(WAKE_PIN, INPUT);
  unsigned long echo = pulseIn(WAKE_PIN, HIGH, 30000);
  if (echo > 0 && echo / 58 < WAKE_DISTANCE_CM) {
    wakeUntil = millis() + WAKE_DURATION_S * 1000UL;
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
  if (haveTemperature && humidity != lastPublishedHumidity) {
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
    matterThermostat.set_minimum_heating_setpoint(MIN_TEMPERATURE);
    matterThermostat.set_maximum_heating_setpoint(MAX_TEMPERATURE);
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
    target = constrain(setpoint / 100.0f, MIN_TEMPERATURE, MAX_TEMPERATURE);
    Serial.printf("Target %.1f C\n", target);
    saveState();
    regulate();
  }
#if HEATER_PUSH
  static uint32_t resyncOffAt = 0;
  if (matterResync.get_onoff()) {
    if (resyncOffAt == 0) {
      resync();
      resyncOffAt = millis() + 1000;  // the outlet acts as a button
    } else if ((int32_t)(millis() - resyncOffAt) >= 0) {
      matterResync.set_onoff(false);
      resyncOffAt = 0;
    }
  }
#endif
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
  const char* state = heating ? "Chauffe" : thermostatOn ? "En attente" : "Arret";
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
  int page = (millis() / (LCD_PAGE_S * 1000UL)) % 3;
  if (page == 1 && haveTemperature) {
    snprintf(line, sizeof(line), "Humidite %d%%", (int)lroundf(humidity));
  } else if (page == 2 && waitMs > 0) {
    snprintf(line, sizeof(line), "%s dans %lu min", heating ? "Arret" : "Marche", (unsigned long)((waitMs + 59999) / 60000));
  } else if (page == 2 && !Matter.isDeviceThreadConnected()) {
    snprintf(line, sizeof(line), "Thread absent");
  } else {
    snprintf(line, sizeof(line), "Consigne %.1f\xC2\xB0", target);
  }
  lcd.print(1, line);
}

// ---- Arduino -------------------------------------------------------------
void setup()
{
  Serial.begin(115200);

  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, LOW);
  if (BUTTON_PIN >= 0) pinMode(BUTTON_PIN, INPUT);
  if (LED_ON_PIN >= 0) pinMode(LED_ON_PIN, OUTPUT);
  if (LED_OFF_PIN >= 0) pinMode(LED_OFF_PIN, OUTPUT);

  loadState();
  // No clock survives a restart: start counting the minimum times now,
  // so a restart never makes a pellet stove start or stop too early.
  heatingSince = millis();
  setLeds();
  dht.begin();
#if LCD_ENABLED
  lcd.begin();
  lcd.print(0, "Demarrage...");
#endif

  Matter.begin();
  matterThermostat.begin();
  matterHumidity.begin();
  matterScreen.begin();
#if HEATER_PUSH
  matterResync.begin();
#endif
  // Names can only be set once the endpoints exist.
  matterThermostat.set_device_name(THERMOSTAT_NAME);
  matterThermostat.set_vendor_name("Grove");
  matterThermostat.set_product_name("Grove thermostat");
  matterHumidity.set_device_name(THERMOSTAT_NAME " humidite");
  matterScreen.set_device_name(LCD_LIGHT_NAME);
#if HEATER_PUSH
  matterResync.set_device_name(THERMOSTAT_NAME " resynchro");
#endif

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

  if (pulsing && (int32_t)(millis() - pulseEnd) >= 0) {
    digitalWrite(RELAY_PIN, LOW);
    pulsing = false;
  }
  uint32_t interval = sensorKnown ? DHT_INTERVAL_S * 1000UL : 2000;
  if (millis() - lastReading >= interval) {
    lastReading = millis();
    readSensor();
  }
  if (millis() - lastRegulation >= 1000) {   // ends the minimum times
    lastRegulation = millis();
    regulate();
  }
  pollButton();
  pollRanger();
  pollMatter();
  publishToMatter();
  updateScreen();
  delay(10);
}
