import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import { GrovePiPlatform } from '../src/platform.js';
import {
  fromLevel, miredsToHueSaturation, toIlluminance, toLevel, xyToHueSaturation,
} from '../src/matter.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { FakeI2c, noSleep, recordingLog } from './fake-i2c.js';
import { FakeApi, FakeMatterApi } from './fake-homebridge.js';

const { Service, Characteristic } = hap;

GrovePiPlatform.sleep = noSleep;

async function start(config, { bus = FakeI2c.withGrovePi(), matter = new FakeMatterApi(), cached = [] } = {}) {
  const api = new FakeApi();
  api.matter = matter;
  const log = recordingLog();
  GrovePiPlatform.openTransport = async () => bus;
  const platform = new GrovePiPlatform(log, { platform: PLATFORM_NAME, ...config }, api);
  cached.forEach((acc) => platform.configureMatterAccessory(acc));
  api.emit('didFinishLaunching');
  await platform.ready;
  return { api, log, platform, bus, fake: bus.grovepi, matter };
}

const hapAccessory = (ctx, name) => ctx.api.registered.find((a) => a.displayName === name);

describe('Matter', () => {
  let platform;

  afterEach(async () => {
    await platform?.shutdown();
    platform = undefined;
    mock.timers.reset();
  });

  it('is not used when the bridge has no Matter', async () => {
    const api = new FakeApi();
    GrovePiPlatform.openTransport = async () => FakeI2c.withGrovePi();
    platform = new GrovePiPlatform(recordingLog(), { outputs: [{ name: 'Relay', port: 'D4' }] }, api);
    api.emit('didFinishLaunching');
    await platform.ready;
    assert.equal(platform.matter, null);
    assert.equal(api.registered.length, 1);
  });

  it('can be switched off in the config', async () => {
    const ctx = await start({ matter: false, outputs: [{ name: 'Relay', port: 'D4' }] });
    platform = ctx.platform;
    assert.equal(ctx.matter.accessories.size, 0);
    assert.equal(ctx.api.registered.length, 1, 'HomeKit accessory still there');
    assert.match(ctx.log.lines.join('\n'), /switched off for GrovePi/);
  });

  it('publishes every accessory with a matching device type, next to HomeKit', async () => {
    const bus = FakeI2c.withGrovePi().addLcd();
    bus.grovepi.dht.set(7, { temperature: 21.5, humidity: 40 });
    const ctx = await start({
      outputs: [
        { name: 'Relay', port: 'D4', type: 'outlet' },
        { name: 'Gate', port: 'D2', type: 'switch' },
        { name: 'Bulb', port: 'D8', type: 'lightbulb' },
        { name: 'Lamp', port: 'D5', type: 'dimmer' },
        { name: 'Fan', port: 'D6', type: 'fan' },
      ],
      inputs: [
        { name: 'Door', port: 'D3' },
        { name: 'Leak', port: 'A0', type: 'leak', source: 'analog' },
        { name: 'PIR', port: 'A1', type: 'motion', source: 'analog' },
      ],
      sensors: [{ name: 'Room', port: 'D7', type: 'dht22' }, { name: 'Light', port: 'A2', type: 'light' }],
      lcd: { enabled: true, name: 'Screen' },
    }, { bus });
    platform = ctx.platform;
    const types = Object.fromEntries([...ctx.matter.accessories.values()].map((a) => [a.displayName, a.deviceType.name]));
    assert.deepEqual(types, {
      Relay: 'OnOffOutlet',
      Gate: 'OnOffOutlet',
      Bulb: 'OnOffLight',
      Lamp: 'DimmableLight',
      Fan: 'Fan',
      Door: 'ContactSensor',
      Leak: 'LeakSensor',
      PIR: 'MotionSensor',
      Room: 'TemperatureSensor',
      Light: 'LightSensor',
      Screen: 'ExtendedColorLight',
    });
    assert.equal(ctx.api.registered.length, 11, 'HomeKit accessories are kept');
    const room = ctx.matter.byName('Room');
    assert.equal(room.serialNumber, 'D7-sensor');
    assert.equal(room.parts[0].deviceType.name, 'HumiditySensor');
    assert.deepEqual(await ctx.matter.get('Room', 'temperatureMeasurement'), { measuredValue: 2150, minMeasuredValue: -4000, maxMeasuredValue: 10_000 });
    assert.equal((await ctx.matter.get('Room', 'relativeHumidityMeasurement', 'humidity')).measuredValue, 4000);
    assert.match(ctx.log.lines.join('\n'), /Matter: 11 accessory\(ies\) published/);
  });

  it('switches an output from Matter and shows it in HomeKit', async () => {
    const ctx = await start({ outputs: [{ name: 'Relay', port: 'D4', type: 'outlet' }] });
    platform = ctx.platform;
    await ctx.matter.command('Relay', 'onOff', 'on');
    assert.equal(ctx.fake.outputs.get(4), 1);
    assert.equal(hapAccessory(ctx, 'Relay').getService(Service.Outlet).getCharacteristic(Characteristic.On).value, true);
    await ctx.matter.command('Relay', 'onOff', 'toggle');
    assert.equal(ctx.fake.outputs.get(4), 0);
  });

  it('sends HomeKit changes and auto-off to Matter', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const ctx = await start({ outputs: [{ name: 'Gate', port: 'D4', autoOff: 1 }] });
    platform = ctx.platform;
    await hapAccessory(ctx, 'Gate').getService(Service.Switch).getCharacteristic(Characteristic.On).handleSetRequest(true);
    await ctx.platform.matter.sync(ctx.platform.handlers[0]);
    assert.deepEqual(await ctx.matter.get('Gate', 'onOff'), { onOff: true });
    mock.timers.tick(1000);
    await new Promise(setImmediate);
    await ctx.platform.matter.sync(ctx.platform.handlers[0]);
    assert.deepEqual(await ctx.matter.get('Gate', 'onOff'), { onOff: false });
  });

  it('dims a PWM light from Matter', async () => {
    const ctx = await start({ outputs: [{ name: 'Lamp', port: 'D5', type: 'dimmer' }] });
    platform = ctx.platform;
    await ctx.matter.command('Lamp', 'levelControl', 'moveToLevelWithOnOff', { level: 127 });
    assert.equal(ctx.fake.pwm.get(5), Math.round(50 * 255 / 100));
    const service = hapAccessory(ctx, 'Lamp').getService(Service.Lightbulb);
    assert.equal(service.getCharacteristic(Characteristic.On).value, true);
    assert.equal(service.getCharacteristic(Characteristic.Brightness).value, 50);
    await ctx.matter.command('Lamp', 'levelControl', 'moveToLevelWithOnOff', { level: 0 });
    assert.equal(ctx.fake.pwm.get(5), 0);
    assert.equal(service.getCharacteristic(Characteristic.On).value, false);
  });

  it('runs a fan from Matter', async () => {
    const ctx = await start({ outputs: [{ name: 'Fan', port: 'D4', type: 'fan' }] });
    platform = ctx.platform;
    await ctx.matter.command('Fan', 'fanControl', 'fanModeChange', { fanMode: 3, oldFanMode: 0 });
    assert.equal(ctx.fake.outputs.get(4), 1);
    assert.equal((await ctx.matter.get('Fan', 'fanControl')).percentSetting, 100);
    await ctx.matter.command('Fan', 'fanControl', 'percentSettingChange', { percentSetting: 0, oldPercentSetting: 100 });
    assert.equal(ctx.fake.outputs.get(4), 0);
  });

  it('reports inputs and button presses', async () => {
    const ctx = await start({
      inputs: [{ name: 'Door', port: 'D2', debounce: 0 }, { name: 'Bell', port: 'D3', type: 'button', debounce: 0 }],
    });
    platform = ctx.platform;
    assert.deepEqual(await ctx.matter.get('Door', 'booleanState'), { stateValue: false });
    ctx.fake.inputs.set(2, 1);
    ctx.fake.inputs.set(3, 1);
    await ctx.platform.controller.poll({ force: true });
    ctx.fake.inputs.set(3, 0);
    await ctx.platform.controller.poll({ force: true });
    await ctx.platform.matter.sync(ctx.platform.handlers[0]);
    assert.deepEqual(await ctx.matter.get('Door', 'booleanState'), { stateValue: true });
    const bell = ctx.matter.byName('Bell').UUID;
    assert.deepEqual(ctx.matter.switchEvents, [[bell, 'press'], [bell, 'release']]);
  });

  describe('thermostat', () => {
    const config = {
      thermostats: [{
        name: 'Chauffage', sensorType: 'dht11', sensorPort: 'D7', heaterPort: 'D4',
        target: 20, hysteresis: 0.5, minOnTime: 0, minOffTime: 0,
      }],
    };

    async function setup(extra = {}) {
      const bus = FakeI2c.withGrovePi();
      bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
      const ctx = await start({ thermostats: [{ ...config.thermostats[0], ...extra }] }, { bus });
      platform = ctx.platform;
      return ctx;
    }

    it('is a heating-only thermostat with the humidity as a part', async () => {
      const ctx = await setup();
      const thermostat = await ctx.matter.get('Chauffage', 'thermostat');
      assert.equal(thermostat.localTemperature, 1800);
      assert.equal(thermostat.occupiedHeatingSetpoint, 2000);
      assert.equal(thermostat.systemMode, 0);
      assert.equal(thermostat.controlSequenceOfOperation, 2);
      assert.equal((await ctx.matter.get('Chauffage', 'relativeHumidityMeasurement', 'humidity')).measuredValue, 5000);
      assert.equal(ctx.matter.byName('Chauffage').parts.length, 1, 'no resync switch in on/off mode');
    });

    it('heats when switched to Heat from Matter, and HomeKit follows', async () => {
      const ctx = await setup();
      await ctx.matter.command('Chauffage', 'thermostat', 'systemModeChange', { systemMode: 4, oldSystemMode: 0 });
      assert.equal(ctx.fake.outputs.get(4), 1, 'relay on');
      const service = hapAccessory(ctx, 'Chauffage').getService(Service.Thermostat);
      assert.equal(service.getCharacteristic(Characteristic.TargetHeatingCoolingState).value, Characteristic.TargetHeatingCoolingState.HEAT);

      await ctx.matter.command('Chauffage', 'thermostat', 'occupiedHeatingSetpointChange', { occupiedHeatingSetpoint: 1700, oldOccupiedHeatingSetpoint: 2000 });
      assert.equal(ctx.fake.outputs.get(4), 0, 'relay off: warm enough');
      assert.equal(service.getCharacteristic(Characteristic.TargetTemperature).value, 17);
      assert.equal((await ctx.matter.get('Chauffage', 'thermostat')).occupiedHeatingSetpoint, 1700);
    });

    it('keeps the target within the configured limits', async () => {
      const ctx = await setup();
      await ctx.matter.command('Chauffage', 'thermostat', 'occupiedHeatingSetpointChange', { occupiedHeatingSetpoint: 4000, oldOccupiedHeatingSetpoint: 2000 });
      assert.equal(ctx.platform.handlers[0].target, 30);
    });

    it('has a resync switch in push mode', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const ctx = await setup({ heaterMode: 'push', pulse: 0.5 });
      const resync = ctx.matter.byName('Chauffage').parts.find((p) => p.id === 'resync');
      assert.equal(resync.displayName, 'Chauffage resynchro');
      await ctx.matter.command('Chauffage', 'onOff', 'on', undefined, 'resync');
      assert.equal(ctx.platform.handlers[0].heating, false, 'assumed on, then stopped: the thermostat is off');
      assert.match(ctx.log.lines.join('\n'), /heater now assumed on \(resync\)/);
    });
  });

  it('drives the LCD backlight colour from Matter', async () => {
    const bus = FakeI2c.withGrovePi().addLcd();
    const ctx = await start({ lcd: { enabled: true, name: 'Screen' } }, { bus });
    platform = ctx.platform;
    const service = hapAccessory(ctx, 'Screen').getService(Service.Lightbulb);
    await ctx.matter.command('Screen', 'colorControl', 'moveToHueAndSaturationLogic', { hue: 85, saturation: 254, transitionTime: 0 });
    assert.equal(service.getCharacteristic(Characteristic.Hue).value, 120);
    assert.equal(service.getCharacteristic(Characteristic.Saturation).value, 100);
    await ctx.matter.command('Screen', 'onOff', 'off');
    assert.equal(service.getCharacteristic(Characteristic.On).value, false);
    assert.deepEqual(await ctx.matter.get('Screen', 'onOff'), { onOff: false });
  });

  it('removes Matter accessories no longer in the config, keeps the others when the GrovePi is missing', async () => {
    const matter = new FakeMatterApi();
    const uuid = (id) => hap.uuid.generate(`${PLATFORM_NAME}:matter:${id}`);
    const cached = [{ UUID: uuid('output:D4'), displayName: 'Relay', context: {} }, { UUID: uuid('output:D7'), displayName: 'Old', context: {} }];
    const bus = new FakeI2c();
    const ctx = await start({ outputs: [{ name: 'Relay', port: 'D4' }] }, { bus, matter, cached });
    platform = ctx.platform;
    assert.deepEqual(matter.unregistered, [uuid('output:D7')]);
  });
});

describe('Matter conversions', () => {
  it('levels', () => {
    assert.equal(toLevel(100), 254);
    assert.equal(toLevel(0), 1);
    assert.equal(fromLevel(254), 100);
    assert.equal(fromLevel(127), 50);
  });

  it('illuminance', () => {
    assert.equal(toIlluminance(0), 0);
    assert.equal(toIlluminance(1), 1);
    assert.equal(toIlluminance(1000), 30_001);
  });

  it('colours', () => {
    // Pure red, green and blue of sRGB.
    assert.deepEqual(xyToHueSaturation(0.64 * 65_535, 0.33 * 65_535), { hue: 0, saturation: 100 });
    assert.equal(xyToHueSaturation(0.30 * 65_535, 0.60 * 65_535).hue, 120);
    assert.equal(xyToHueSaturation(0.15 * 65_535, 0.06 * 65_535).hue, 240);
    // Warm white is orange-ish and pale, cold white bluish and paler.
    const warm = miredsToHueSaturation(370);
    assert.ok(warm.hue > 20 && warm.hue < 40 && warm.saturation > 40, JSON.stringify(warm));
    const cold = miredsToHueSaturation(153);
    assert.ok(cold.saturation < 20, JSON.stringify(cold));
  });
});
