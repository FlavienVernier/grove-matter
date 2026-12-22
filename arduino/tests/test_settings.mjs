// The sketch must read a config.json exactly as the Homebridge plugin does:
// the same files go through raspberrypi/src/config.js and through Settings.cpp.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { normalizeConfig } from '../../raspberrypi/src/config.js';

const program = process.argv[2];
const PINS = { D2: 2, D4: 4, D6: 6, A0: 14, A2: 16 };
const pin = (port) => (port ? PINS[port] : -1);

// Ports that exist on both boards.
const base = { name: 'Poêle', sensorPort: 'D6', heaterPort: 'D4' };
const t = (fields, lcd, journal) => ({ platform: 'GrovePi', thermostats: [{ ...base, ...fields }], lcd, journal });

const cases = [
  t({}),
  t({ heaterMode: 'push', pulse: 2, buttonPort: 'D2', ledOnPort: 'A0', ledOffPort: 'A2', temperatureOffset: 2 }),
  t({ sensorType: 'DHT22', heaterMode: 'PUSH', sensorPort: ' d6 ', heaterPort: 4 }),
  t({ sensorType: 'temperature', sensorPort: 'A0', bValue: 4300 }),
  t({ sensorType: 'temperature' }),
  t({ temperatureOffset: -1.5, hysteresis: 0.3, minOnTime: 0, minOffTime: 12.5, stoveCheck: 0, stoveRise: 0.5, interval: 10 }),
  t({ temperatureOffset: 11, hysteresis: -1, minOnTime: 2000, minOffTime: 'x', pulse: 0, interval: 1, stoveRise: 0, bValue: 1.5 }),
  t({ temperatureOffset: '2', target: '21.5', minOnTime: '', minOffTime: null }),
  t({ target: 40 }), t({ target: 2 }),
  t({ minTemperature: 25, maxTemperature: 20 }), t({ minTemperature: 5, maxTemperature: 35, target: 33 }),
  t({ heaterMode: 'other' }), t({ sensorType: 'other' }), t({ name: ' ' }),
  t({ buttonPort: 'D4' }), t({ ledOnPort: 'D13' }), t({ sensorPort: undefined }),
  t({}, { enabled: true }), t({}, { enabled: false, wakePort: 'A0' }), t({}, { enabled: 'yes' }),
  t({}, { enabled: true, name: 'LCD', rotate: 0, language: 'EN', wakePort: 'A0', wakeDistance: 25, wakeDuration: 12 }),
  t({}, { enabled: true, rotate: -1, language: 'de', wakePort: 'D4' }),
  t({}, { enabled: true, wakePort: 'A2', wakeDistance: 1, wakeDuration: 0 }),
  t({}, undefined, { enabled: false, temperatureInterval: 15 }), t({}, undefined, { temperatureInterval: -1 }),
];

for (const platform of cases) {
  // Alternately the whole Homebridge file and the block alone.
  for (const file of [platform, { bridge: { name: 'H' }, platforms: [{ platform: 'config' }, platform] }]) {
    const actual = JSON.parse(execFileSync(program, ['--settings'], { input: JSON.stringify(file) }));
    const { config, problems } = normalizeConfig(platform);
    const [thermostat] = config.thermostats;
    const context = JSON.stringify(platform);
    assert.equal(actual.valid, Boolean(thermostat), context);
    assert.equal(actual.problems, problems.length, `${context}\n${problems.join('\n')}`);
    if (thermostat) {
      const { ports } = thermostat;
      assert.deepEqual(actual.ports, [ports.sensor, ports.heater, ports.button, ports.ledOn, ports.ledOff].map(pin), context);
      for (const key of ['name', 'sensorType', 'heaterMode', 'pulse', 'minOnTime', 'minOffTime', 'stoveCheck', 'stoveRise',
        'interval', 'hysteresis', 'temperatureOffset', 'minTemperature', 'maxTemperature', 'target', 'bValue']) {
        // The board keeps short decimals in single precision.
        const same = typeof thermostat[key] === 'number' ? Math.abs(actual[key] - thermostat[key]) < 1e-6 : actual[key] === thermostat[key];
        assert.ok(same, `${key}: ${actual[key]} instead of ${thermostat[key]}, ${context}`);
      }
      assert.equal(actual.lcd, Boolean(config.lcd), context);
      if (config.lcd) {
        assert.equal(actual.lcdName, config.lcd.name);
        assert.equal(actual.rotate, config.lcd.rotate);
        assert.equal(actual.language, config.lcd.language);
        assert.equal(actual.wakePin, pin(config.lcd.wake?.port), context);
        if (config.lcd.wake) {
          assert.equal(actual.wakeDistance, config.lcd.wake.distance);
          assert.equal(actual.wakeDuration, config.lcd.wake.duration);
        }
      }
      assert.equal(actual.journal, config.journal.enabled);
      assert.equal(actual.temperatureInterval, config.journal.temperatureInterval);
    }
  }
}

// A thermostat or LCD setting added to the plugin must be added to the sketch too.
const schema = JSON.parse(readFileSync(new URL('../../raspberrypi/config.schema.json', import.meta.url)));
const source = readFileSync(new URL('../grove_matter_thermostat/Settings.cpp', import.meta.url), 'utf8');
const PI_ONLY = ['title'];   // shown when nothing is configured: impossible here
const { thermostats, lcd } = schema.schema.properties;
for (const key of [...Object.keys(thermostats.items.properties), ...Object.keys(lcd.properties)]) {
  assert.ok(PI_ONLY.includes(key) || source.includes(`"${key}"`), `"${key}" of config.schema.json is not read by the sketch`);
}
console.log(`settings: ${cases.length * 2} files read as by the plugin`);
