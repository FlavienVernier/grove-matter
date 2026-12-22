import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULTS, normalizeConfig } from '../src/config.js';
import { analogChannel, digitalPin } from '../src/settings.js';

describe('normalizeConfig', () => {
  it('applies defaults', () => {
    const { config, problems } = normalizeConfig({
      outputs: [{ name: 'Relay', port: 'D4' }],
      inputs: [{ name: 'Button', port: 'D2' }, { name: 'Sound', port: 'A0', type: 'motion' }],
      sensors: [{ name: 'Living room', port: 'D7' }],
    });
    assert.deepEqual(problems, []);
    assert.equal(config.model, 'grovepi+');
    assert.equal(config.i2cBus, 1);
    assert.equal(config.pollInterval, DEFAULTS.pollInterval);
    assert.deepEqual(config.outputs, [{ name: 'Relay', port: 'D4', type: 'switch', autoOff: 0 }]);
    assert.deepEqual(config.inputs, [
      { name: 'Button', port: 'D2', type: 'contact', source: 'digital', invert: false, debounce: 20 },
      { name: 'Sound', port: 'A0', type: 'motion', source: 'analog', invert: false, debounce: 0, threshold: 512, hysteresis: 20 },
    ]);
    assert.deepEqual(config.sensors, [{ name: 'Living room', port: 'D7', type: 'dht11', interval: 30 }]);
    assert.equal(config.lcd, null);
  });

  it('accepts an empty config', () => {
    const { config, problems } = normalizeConfig(undefined);
    assert.deepEqual(problems, []);
    assert.deepEqual([config.outputs, config.inputs, config.sensors], [[], [], []]);
  });

  it('accepts lower-case ports and port numbers', () => {
    const { config, problems } = normalizeConfig({ outputs: [{ name: 'A', port: 'd5' }, { name: 'B', port: 3 }] });
    assert.deepEqual(problems, []);
    assert.deepEqual(config.outputs.map((o) => o.port), ['D5', 'D3']);
  });

  it('checks ports against the board model', () => {
    const { config, problems } = normalizeConfig({
      model: 'GrovePi Zero',
      outputs: [{ name: 'Relay', port: 'D4' }, { name: 'Relay 2', port: 'A2' }, { name: 'LED', port: 'D3', type: 'dimmer' }],
    });
    assert.equal(config.model, 'grovepi0');
    assert.deepEqual(config.outputs.map((o) => o.name), ['Relay 2', 'LED']);
    assert.match(problems.join('\n'), /"port" must be one of D3, A0, A1, A2 on a GrovePi Zero/);
  });

  it('drops invalid entries and explains why', () => {
    const { config, problems } = normalizeConfig({
      model: 'raspberry',
      outputs: [
        { name: 'Ok', port: 'D2', autoOff: 0.5, type: 'outlet' },
        { port: 'D3' },
        { name: 'Bad port', port: 'D9' },
        { name: 'Bad type', port: 'D3', type: 'garage' },
        { name: 'Duplicate', port: 'D2' },
        { name: 'No PWM', port: 'D4', type: 'dimmer' },
        { name: 'Bad delay', port: 'D8', autoOff: -1 },
      ],
      inputs: [
        { name: 'Analog on D', port: 'D5', source: 'analog' },
        { name: 'Analog button', port: 'A1', type: 'button' },
        { name: 'Bad debounce', port: 'D6', debounce: 'x' },
        { name: 'Bad threshold', port: 'A2', threshold: 2000 },
      ],
      sensors: [
        { name: 'Light on D', port: 'D7', type: 'light' },
        { name: 'Bad sensor', port: 'D7', type: 'co2' },
        { name: 'Too fast', port: 'D7', type: 'dht22', interval: 1 },
      ],
      lcd: { enabled: true, language: 'de' },
      pollInterval: 1,
    });
    assert.equal(config.model, 'grovepi+');
    assert.deepEqual(config.outputs.map((o) => o.name), ['Ok', 'Bad delay']);
    assert.equal(config.outputs[0].autoOff, 0.5);
    assert.equal(config.outputs[1].autoOff, 0);
    assert.deepEqual(config.inputs.map((i) => [i.name, i.debounce, i.threshold]), [
      ['Bad debounce', 20, undefined],
      ['Bad threshold', 0, 512],
    ]);
    assert.deepEqual(config.sensors.map((s) => [s.name, s.interval]), [['Too fast', 30]]);
    assert.equal(config.lcd.language, 'fr');
    assert.equal(config.pollInterval, DEFAULTS.pollInterval);
    const text = problems.join('\n');
    for (const pattern of [
      /model/, /"name" is missing/, /"port" must be one of/, /"type" must be one of/, /already used by "Ok"/,
      /needs a PWM port/, /auto-off disabled/, /analog input needs an analog port/, /button must be a digital input/,
      /debounce/, /threshold/, /sensor needs an analog port/, /interval/, /language/, /pollInterval/,
    ]) {
      assert.match(text, pattern);
    }
  });

  it('accepts a sensor correction between -10 and 10 °C', () => {
    const offset = (temperatureOffset) => {
      const { config, problems } = normalizeConfig({
        thermostats: [{ name: 'Heating', sensorPort: 'D7', heaterPort: 'D4', temperatureOffset }],
      });
      return [config.thermostats[0].temperatureOffset, problems.length];
    };
    assert.deepEqual(offset(2), [2, 0]);
    assert.deepEqual(offset(-1.5), [-1.5, 0]);
    assert.deepEqual(offset(20), [0, 1]);
  });

  it('configures a thermostat and reserves its ports', () => {
    const { config, problems } = normalizeConfig({
      outputs: [{ name: 'Lamp', port: 'D8' }],
      thermostats: [
        { name: 'Heating', sensorPort: 'D7', heaterPort: 'd4', buttonPort: 'D2', ledOnPort: 'D5', ledOffPort: 'D6', target: 50 },
        { name: 'Clash', sensorPort: 'A0', sensorType: 'temperature', heaterPort: 'D8' },
        { name: 'Same port twice', sensorPort: 'A1', heaterPort: 'A1' },
        { name: 'No heater', sensorPort: 'A2' },
        { name: 'Digital thermistor', sensorPort: 'D3', sensorType: 'temperature', heaterPort: 'A2' },
        { name: 'Bad mode', sensorPort: 'D3', heaterPort: 'A2', heaterMode: 'toggle' },
      ],
    });
    assert.deepEqual(config.thermostats.map((t) => t.name), ['Heating']);
    const [t] = config.thermostats;
    assert.deepEqual(t.ports, { sensor: 'D7', heater: 'D4', button: 'D2', ledOn: 'D5', ledOff: 'D6' });
    assert.equal(t.target, 30, 'target clamped to maxTemperature');
    assert.equal(t.sensorType, 'dht11');
    assert.equal(t.heaterMode, 'onoff');
    assert.equal(t.pulse, 1);
    assert.equal(t.temperatureOffset, 0);
    assert.deepEqual([t.startDuration, t.stopDuration], [15, 15]);
    const text = problems.join('\n');
    for (const pattern of [/already used by "Lamp"/, /port A1 is already used\./, /"heaterPort" is missing/, /needs an analog port/, /"heaterMode" must be one of onoff, push/]) {
      assert.match(text, pattern);
    }
  });

  it('configures the LCD wake-up ranger', () => {
    const { config, problems } = normalizeConfig({
      outputs: [{ name: 'Relay', port: 'D4' }],
      lcd: { enabled: true, wakePort: 'd8' },
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(config.lcd.wake, { port: 'D8', distance: 10, duration: 30 });
    const clash = normalizeConfig({ outputs: [{ name: 'Relay', port: 'D4' }], lcd: { enabled: true, wakePort: 'D4', wakeDistance: 5 } });
    assert.equal(clash.config.lcd.wake, null);
    assert.match(clash.problems.join('\n'), /D4 is already used by "Relay", wake-up disabled/);
  });

  it('configures the LCD', () => {
    const { config } = normalizeConfig({ lcd: { enabled: true, rotate: 0, language: 'en', name: 'Screen' } });
    assert.deepEqual(config.lcd, { name: 'Screen', rotate: 0, language: 'en', title: 'GrovePi', wake: null });
    assert.equal(normalizeConfig({ lcd: { enabled: false } }).config.lcd, null);
  });
});

describe('ports', () => {
  it('maps Grove ports to Arduino pins and analog channels', () => {
    assert.equal(digitalPin('D4'), 4);
    assert.equal(digitalPin('A0'), 14);
    assert.equal(digitalPin('A2'), 16);
    assert.equal(analogChannel('A1'), 1);
  });
});
