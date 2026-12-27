import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import { GrovePiPlatform, thermistorToCelsius } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { DOUBLE_PRESS_MS, LONG_PRESS_MS } from '../src/accessories/input-accessory.js';
import { FakeI2c, noSleep, recordingLog } from './fake-i2c.js';
import { FakeApi } from './fake-homebridge.js';

const { Service, Characteristic } = hap;

GrovePiPlatform.sleep = noSleep;

async function start(config, { bus = FakeI2c.withGrovePi(), cached = [] } = {}) {
  const api = new FakeApi();
  const log = recordingLog();
  GrovePiPlatform.openTransport = async () => bus;
  const platform = new GrovePiPlatform(log, { platform: PLATFORM_NAME, ...config }, api);
  cached.forEach((acc) => platform.configureAccessory(acc));
  api.emit('didFinishLaunching');
  await platform.ready;
  return { api, log, platform, bus, fake: bus.grovepi };
}

const byName = (accessories, name) => accessories.find((a) => a.displayName === name);
const characteristic = (ctx, name, service, type) => byName(ctx.api.registered, name).getService(service).getCharacteristic(type);

describe('GrovePiPlatform', () => {
  let platform;

  afterEach(async () => {
    await platform?.shutdown();
    platform = undefined;
    mock.timers.reset();
  });

  it('creates one accessory per output, input and sensor', async () => {
    const ctx = await start({
      outputs: [{ name: 'Gate', port: 'D4', autoOff: 1 }, { name: 'Lamp', port: 'D5', type: 'dimmer' }],
      inputs: [{ name: 'Door', port: 'D2' }, { name: 'Bell', port: 'D3', type: 'button' }],
      sensors: [{ name: 'Living room', port: 'D7', type: 'dht22' }, { name: 'Light', port: 'A0', type: 'light' }],
    });
    platform = ctx.platform;
    assert.deepEqual(ctx.api.registered.map((a) => a.displayName), ['Gate', 'Lamp', 'Door', 'Bell', 'Living room', 'Light']);
    assert.ok(byName(ctx.api.registered, 'Gate').getService(Service.Switch));
    assert.ok(byName(ctx.api.registered, 'Lamp').getService(Service.Lightbulb).testCharacteristic(Characteristic.Brightness));
    assert.ok(byName(ctx.api.registered, 'Door').getService(Service.ContactSensor));
    assert.ok(byName(ctx.api.registered, 'Bell').getService(Service.StatelessProgrammableSwitch));
    assert.ok(byName(ctx.api.registered, 'Living room').getService(Service.TemperatureSensor));
    assert.ok(byName(ctx.api.registered, 'Living room').getService(Service.HumiditySensor));
    assert.ok(byName(ctx.api.registered, 'Light').getService(Service.LightSensor));
    const info = byName(ctx.api.registered, 'Lamp').getService(Service.AccessoryInformation);
    assert.equal(info.getCharacteristic(Characteristic.SerialNumber).value, 'D5-out');
    assert.equal(ctx.fake.modes.get(4), 'output');
    assert.equal(ctx.fake.modes.get(2), 'input');
    assert.match(ctx.log.lines.join('\n'), /GrovePi\+ found, firmware 1\.4\.0/);
  });

  it('switches a relay from HomeKit', async () => {
    const ctx = await start({ outputs: [{ name: 'Relay', port: 'D4', type: 'outlet' }] });
    platform = ctx.platform;
    const on = characteristic(ctx, 'Relay', Service.Outlet, Characteristic.On);
    await on.handleSetRequest(true);
    assert.equal(ctx.fake.outputs.get(4), 1);
    assert.equal(await on.handleGetRequest(), true);
    await on.handleSetRequest(false);
    assert.equal(ctx.fake.outputs.get(4), 0);
  });

  it('keeps an output on across a restart', async () => {
    const bus = FakeI2c.withGrovePi();
    bus.grovepi.modes.set(4, 'output');
    bus.grovepi.outputs.set(4, 1);
    const ctx = await start({ outputs: [{ name: 'Relay', port: 'D4' }] }, { bus });
    platform = ctx.platform;
    assert.equal(bus.grovepi.outputs.get(4), 1);
    assert.equal(characteristic(ctx, 'Relay', Service.Switch, Characteristic.On).value, true);
  });

  it('dims a PWM light and remembers its level', async () => {
    const ctx = await start({ outputs: [{ name: 'LED', port: 'D6', type: 'dimmer' }] });
    platform = ctx.platform;
    const on = characteristic(ctx, 'LED', Service.Lightbulb, Characteristic.On);
    const brightness = characteristic(ctx, 'LED', Service.Lightbulb, Characteristic.Brightness);
    assert.equal(ctx.fake.pwm.get(6), 0);
    await brightness.handleSetRequest(50);
    assert.equal(ctx.fake.pwm.get(6), 0, 'still off');
    await on.handleSetRequest(true);
    assert.equal(ctx.fake.pwm.get(6), 128);
    await brightness.handleSetRequest(100);
    assert.equal(ctx.fake.pwm.get(6), 255);
    assert.deepEqual(byName(ctx.api.registered, 'LED').context.saved, { on: true, brightness: 100 });
  });

  it('reports an I2C error to HomeKit instead of crashing', async () => {
    const ctx = await start({ outputs: [{ name: 'Lamp', port: 'D2' }] });
    platform = ctx.platform;
    const on = characteristic(ctx, 'Lamp', Service.Switch, Characteristic.On);
    ctx.bus.failNext = 3;
    await assert.rejects(on.handleSetRequest(true), (status) => status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('turns an output off after the auto-off delay', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const ctx = await start({ outputs: [{ name: 'Gate', port: 'D4', autoOff: 0.5 }] });
    platform = ctx.platform;
    const on = characteristic(ctx, 'Gate', Service.Switch, Characteristic.On);
    await on.handleSetRequest(true);
    assert.equal(ctx.fake.outputs.get(4), 1);
    mock.timers.tick(499);
    await new Promise(setImmediate);
    assert.equal(ctx.fake.outputs.get(4), 1);
    mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(ctx.fake.outputs.get(4), 0);
    assert.equal(on.value, false);
  });

  it('switches off a pulse output that was left on before a restart', async () => {
    const bus = FakeI2c.withGrovePi();
    for (const pin of [4, 5]) {
      bus.grovepi.modes.set(pin, 'output');
      bus.grovepi.outputs.set(pin, 1);
    }
    const ctx = await start({ outputs: [{ name: 'Gate', port: 'D4', autoOff: 1 }, { name: 'Pump', port: 'D5' }] }, { bus });
    platform = ctx.platform;
    assert.equal(bus.grovepi.outputs.get(4), 0);
    assert.equal(bus.grovepi.outputs.get(5), 1, 'a normal output keeps its state');
  });

  it('updates sensors when an input changes, honouring invert', async () => {
    const ctx = await start({
      inputs: [
        { name: 'Door', port: 'D2', debounce: 0 },
        { name: 'PIR', port: 'D8', type: 'motion', invert: true, debounce: 0 },
        { name: 'Water', port: 'A1', type: 'leak', threshold: 300 },
        { name: 'Ranger', port: 'D7', type: 'occupancy', source: 'ultrasonic', threshold: 40 },
      ],
    });
    platform = ctx.platform;
    const door = characteristic(ctx, 'Door', Service.ContactSensor, Characteristic.ContactSensorState);
    const pir = characteristic(ctx, 'PIR', Service.MotionSensor, Characteristic.MotionDetected);
    const water = characteristic(ctx, 'Water', Service.LeakSensor, Characteristic.LeakDetected);
    const ranger = characteristic(ctx, 'Ranger', Service.OccupancySensor, Characteristic.OccupancyDetected);
    assert.equal(door.value, Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);
    assert.equal(pir.value, true, 'inverted input low = motion');
    assert.equal(water.value, Characteristic.LeakDetected.LEAK_NOT_DETECTED);
    assert.equal(ranger.value, Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED);

    ctx.fake.inputs.set(2, 1);
    ctx.fake.inputs.set(8, 1);
    ctx.fake.analog.set(1, 600);
    ctx.fake.distance.set(7, 25);
    await ctx.platform.controller.poll({ force: true });
    assert.equal(door.value, Characteristic.ContactSensorState.CONTACT_DETECTED);
    assert.equal(pir.value, false);
    assert.equal(water.value, Characteristic.LeakDetected.LEAK_DETECTED);
    assert.equal(ranger.value, Characteristic.OccupancyDetected.OCCUPANCY_DETECTED);
    assert.equal(await door.handleGetRequest(), Characteristic.ContactSensorState.CONTACT_DETECTED);
  });

  it('reads temperature, humidity and light', async () => {
    const bus = FakeI2c.withGrovePi();
    bus.grovepi.dht.set(7, { temperature: 21.5, humidity: 40 });
    bus.grovepi.analog.set(0, 1023);
    bus.grovepi.analog.set(1, 512);
    const ctx = await start({
      sensors: [
        { name: 'Room', port: 'D7', type: 'dht22' },
        { name: 'Light', port: 'A0', type: 'light', maxLux: 500 },
        { name: 'Outside', port: 'A1', type: 'temperature' },
      ],
    }, { bus });
    platform = ctx.platform;
    assert.equal(characteristic(ctx, 'Room', Service.TemperatureSensor, Characteristic.CurrentTemperature).value, 21.5);
    assert.equal(characteristic(ctx, 'Room', Service.HumiditySensor, Characteristic.CurrentRelativeHumidity).value, 40);
    assert.equal(characteristic(ctx, 'Light', Service.LightSensor, Characteristic.CurrentAmbientLightLevel).value, 500);
    assert.equal(characteristic(ctx, 'Outside', Service.TemperatureSensor, Characteristic.CurrentTemperature).value, 25);

    bus.grovepi.dht.set(7, { temperature: 22, humidity: 41 });
    await ctx.platform.controller.poll({ force: true });
    assert.equal(characteristic(ctx, 'Room', Service.TemperatureSensor, Characteristic.CurrentTemperature).value, 22);
  });

  it('reports a sensor that was never read as not responding', async () => {
    const ctx = await start({ sensors: [{ name: 'Room', port: 'D7', type: 'dht11' }] });
    platform = ctx.platform;
    const temperature = characteristic(ctx, 'Room', Service.TemperatureSensor, Characteristic.CurrentTemperature);
    await assert.rejects(temperature.handleGetRequest(), (status) => status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.match(ctx.log.lines.join('\n'), /Room: unable to read: invalid DHT reading/);
  });

  describe('button', () => {
    let ctx;
    let events;

    beforeEach(async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      ctx = await start({ inputs: [{ name: 'Bell', port: 'D3', type: 'button', debounce: 0 }] });
      platform = ctx.platform;
      events = [];
      const service = byName(ctx.api.registered, 'Bell').getService(Service.StatelessProgrammableSwitch);
      service.getCharacteristic(Characteristic.ProgrammableSwitchEvent).on('change', ({ newValue }) => events.push(newValue));
    });

    const press = async (down) => {
      ctx.fake.inputs.set(3, down ? 1 : 0);
      await ctx.platform.controller.poll({ force: true });
    };
    const E = Characteristic.ProgrammableSwitchEvent;

    it('single press', async () => {
      await press(true);
      await press(false);
      assert.deepEqual(events, []);
      mock.timers.tick(DOUBLE_PRESS_MS);
      assert.deepEqual(events, [E.SINGLE_PRESS]);
    });

    it('double press', async () => {
      await press(true);
      await press(false);
      mock.timers.tick(DOUBLE_PRESS_MS / 2);
      await press(true);
      await press(false);
      mock.timers.tick(DOUBLE_PRESS_MS * 2);
      assert.deepEqual(events, [E.DOUBLE_PRESS]);
    });

    it('long press', async () => {
      await press(true);
      mock.timers.tick(LONG_PRESS_MS);
      await press(false);
      mock.timers.tick(DOUBLE_PRESS_MS * 2);
      assert.deepEqual(events, [E.LONG_PRESS]);
    });
  });

  describe('thermostat', () => {
    const config = {
      thermostats: [{
        name: 'Chauffage', sensorType: 'dht11', sensorPort: 'D7', heaterPort: 'D4',
        buttonPort: 'D2', ledOnPort: 'D5', ledOffPort: 'D6', target: 20, hysteresis: 0.5,
        minOnTime: 0, minOffTime: 0,
      }],
    };
    const H = Characteristic.TargetHeatingCoolingState;
    const C = Characteristic.CurrentHeatingCoolingState;

    async function setup(temperature = 18, extra = {}) {
      const bus = FakeI2c.withGrovePi();
      bus.grovepi.dht.set(7, { temperature, humidity: 50 });
      const ctx = await start({ thermostats: [{ ...config.thermostats[0], ...extra }] }, { bus });
      platform = ctx.platform;
      const service = byName(ctx.api.registered, 'Chauffage').getService(Service.Thermostat);
      const get = (type) => service.getCharacteristic(type);
      const leds = () => [bus.grovepi.outputs.get(5), bus.grovepi.outputs.get(6)];
      return { ctx, fake: bus.grovepi, get, leds };
    }

    it('starts off, with the red LED on', async () => {
      const { fake, get, leds } = await setup();
      assert.equal(get(H).value, H.OFF);
      assert.equal(get(Characteristic.CurrentTemperature).value, 18);
      assert.equal(get(Characteristic.CurrentRelativeHumidity).value, 50);
      assert.equal(fake.outputs.get(4), 0, 'relay off');
      assert.deepEqual(leds(), [0, 1]);
    });

    it('heats when switched on from HomeKit and the room is cold', async () => {
      const { fake, get, leds } = await setup(18);
      await get(H).handleSetRequest(H.HEAT);
      assert.equal(fake.outputs.get(4), 1, 'relay on');
      assert.equal(get(C).value, C.HEAT);
      assert.deepEqual(leds(), [1, 0]);
    });

    it('regulates around the target with hysteresis', async () => {
      const { ctx, fake, get } = await setup(19.6);
      await get(H).handleSetRequest(H.HEAT);
      assert.equal(fake.outputs.get(4), 0, '19.6 is within the hysteresis: no heating yet');
      const read = async (t) => {
        fake.dht.set(7, { temperature: t, humidity: 50 });
        await ctx.platform.controller.poll({ force: true });
        await new Promise(setImmediate);
      };
      await read(19.4);
      assert.equal(fake.outputs.get(4), 1);
      await read(20.4);
      assert.equal(fake.outputs.get(4), 1, 'keeps heating up to target + hysteresis');
      await read(20.6);
      assert.equal(fake.outputs.get(4), 0);
      assert.equal(get(C).value, C.OFF);
      await get(Characteristic.TargetTemperature).handleSetRequest(22);
      assert.equal(fake.outputs.get(4), 1, 'a higher target starts heating');
    });

    it('regulates on the corrected temperature', async () => {
      const { ctx, fake, get } = await setup(18, { temperatureOffset: 2 });
      assert.equal(get(Characteristic.CurrentTemperature).value, 20);
      assert.equal(get(Characteristic.CurrentRelativeHumidity).value, 50);
      await get(H).handleSetRequest(H.HEAT);
      assert.equal(fake.outputs.get(4), 0, '18 + 2 is the target: no heating');
      fake.dht.set(7, { temperature: 17, humidity: 50 });
      await ctx.platform.controller.poll({ force: true });
      await new Promise(setImmediate);
      assert.equal(get(Characteristic.CurrentTemperature).value, 19);
      assert.equal(fake.outputs.get(4), 1);
    });

    it('toggles on and off with the button', async () => {
      const { ctx, fake, get, leds } = await setup(18);
      const tick = () => new Promise((r) => setTimeout(r, 25));
      fake.inputs.set(2, 1);
      await ctx.platform.controller.poll({ force: true });
      await tick();
      await ctx.platform.controller.poll({ force: true });
      await new Promise(setImmediate);
      assert.equal(get(H).value, H.HEAT);
      assert.equal(fake.outputs.get(4), 1);
      assert.deepEqual(leds(), [1, 0]);
      fake.inputs.set(2, 0);
      await ctx.platform.controller.poll({ force: true });
      await tick();
      await ctx.platform.controller.poll({ force: true });
      fake.inputs.set(2, 1);
      await ctx.platform.controller.poll({ force: true });
      await tick();
      await ctx.platform.controller.poll({ force: true });
      await new Promise(setImmediate);
      assert.equal(get(H).value, H.OFF);
      assert.equal(fake.outputs.get(4), 0);
      assert.deepEqual(leds(), [0, 1]);
    });

    it('stops heating when the sensor stops answering', async () => {
      const { ctx, fake, get } = await setup(18);
      await get(H).handleSetRequest(H.HEAT);
      assert.equal(fake.outputs.get(4), 1);
      fake.dht.delete(7);
      for (let i = 0; i < 3; i++) {
        await ctx.platform.controller.poll({ force: true });
      }
      await new Promise(setImmediate);
      assert.equal(fake.outputs.get(4), 0);
      assert.match(ctx.log.lines.join('\n'), /heating stopped for safety/);
    });

    it('remembers its mode and target across a restart', async () => {
      const first = await setup(18);
      await first.get(H).handleSetRequest(H.HEAT);
      await first.get(Characteristic.TargetTemperature).handleSetRequest(21.5);
      await first.ctx.platform.shutdown();
      const bus = FakeI2c.withGrovePi();
      bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
      const ctx = await start(config, { bus, cached: first.ctx.api.registered });
      platform = ctx.platform;
      const service = ctx.api.updated[0].getService(Service.Thermostat);
      assert.equal(service.getCharacteristic(H).value, H.HEAT);
      assert.equal(service.getCharacteristic(Characteristic.TargetTemperature).value, 21.5);
      assert.equal(bus.grovepi.outputs.get(4), 1);
    });
  });

  describe('thermostat with a push-button heater', () => {
    const config = {
      thermostats: [{
        name: 'Chauffage', sensorPort: 'D7', heaterPort: 'D4', heaterMode: 'push', pulse: 2, target: 20,
        minOnTime: 0, minOffTime: 0,
      }],
    };
    const H = Characteristic.TargetHeatingCoolingState;
    const C = Characteristic.CurrentHeatingCoolingState;

    async function setup({ temperature = 18, bus = FakeI2c.withGrovePi(), cached } = {}) {
      bus.grovepi.dht.set(7, { temperature, humidity: 50 });
      const slept = [];
      GrovePiPlatform.sleep = async (ms) => { slept.push(ms); };
      const ctx = await start(config, { bus, cached });
      platform = ctx.platform;
      const accessory = cached ? ctx.api.updated[0] : byName(ctx.api.registered, 'Chauffage');
      const thermostat = accessory.getService(Service.Thermostat);
      const resync = accessory.getServiceById(Service.Switch, 'resync');
      /** Writes to the relay pin, in order. */
      const relay = () => bus.grovepi.commands.filter(([cmd, pin]) => cmd === 2 && pin === 4).map(([, , v]) => v);
      return { ctx, bus, fake: bus.grovepi, thermostat, resync, relay, slept };
    }

    afterEach(() => {
      GrovePiPlatform.sleep = noSleep;
    });

    it('presses the heater button once to start and once to stop', async () => {
      const { ctx, fake, thermostat, relay, slept } = await setup();
      assert.deepEqual(relay(), [0], 'start-up only releases the relay');
      await thermostat.getCharacteristic(H).handleSetRequest(H.HEAT);
      assert.deepEqual(relay(), [0, 1, 0], 'one pulse');
      assert.ok(slept.includes(2000), 'the pulse lasts 2 s');
      assert.equal(thermostat.getCharacteristic(C).value, C.HEAT);
      assert.equal(fake.outputs.get(4), 0, 'relay released after the pulse');

      await thermostat.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(19);
      assert.deepEqual(relay(), [0, 1, 0], 'still heating (18 < 19 - 0.5): no pulse');
      fake.dht.set(7, { temperature: 21, humidity: 50 });
      await ctx.platform.controller.poll({ force: true });
      await new Promise(setImmediate);
      assert.deepEqual(relay(), [0, 1, 0, 1, 0], 'second pulse stops the heater');
      assert.equal(thermostat.getCharacteristic(C).value, C.OFF);
    });

    it('remembers the assumed heater state across a restart, without pressing', async () => {
      const first = await setup();
      await first.thermostat.getCharacteristic(H).handleSetRequest(H.HEAT);
      await first.ctx.platform.shutdown();
      assert.equal(first.ctx.api.registered[0].context.saved.heating, true);

      const second = await setup({ cached: first.ctx.api.registered });
      assert.deepEqual(second.relay(), [0], 'no pulse: the heater is already on');
      assert.equal(second.thermostat.getCharacteristic(C).value, C.HEAT);
    });

    it('resyncs when the heater was switched by hand', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const { thermostat, resync, relay } = await setup();
      assert.ok(resync, 'a resync switch exists in push mode');
      await thermostat.getCharacteristic(H).handleSetRequest(H.HEAT);
      assert.deepEqual(relay(), [0, 1, 0]);
      // Someone switched the heater off by hand: the plugin still thinks it heats.
      await resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
      await new Promise(setImmediate);
      // Assumed off now, but heating is wanted: it presses again.
      assert.deepEqual(relay(), [0, 1, 0, 1, 0]);
      assert.equal(thermostat.getCharacteristic(C).value, C.HEAT);
      mock.timers.tick(1000);
      assert.equal(resync.getCharacteristic(Characteristic.On).value, false);
    });

    it('goes to Heat after a resync while off, so that Off stops the heater', async () => {
      const { ctx, fake, thermostat, resync, relay } = await setup();
      await resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
      await new Promise(setImmediate);
      assert.equal(thermostat.getCharacteristic(H).value, H.HEAT);
      assert.equal(thermostat.getCharacteristic(C).value, C.HEAT, 'assumed on');
      // Too warm: still no press before a request.
      fake.dht.set(7, { temperature: 25, humidity: 50 });
      await ctx.platform.controller.poll({ force: true });
      await new Promise(setImmediate);
      assert.deepEqual(relay(), [0]);
      await thermostat.getCharacteristic(H).handleSetRequest(H.OFF);
      assert.deepEqual(relay(), [0, 1, 0]);
      assert.equal(thermostat.getCharacteristic(C).value, C.OFF);
    });

    it('undoes a resync with a second one, without pressing', async () => {
      const { thermostat, resync, relay } = await setup();
      for (let i = 0; i < 2; i++) {
        await resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
        await new Promise(setImmediate);
      }
      assert.equal(thermostat.getCharacteristic(H).value, H.OFF);
      assert.equal(thermostat.getCharacteristic(C).value, C.OFF);
      assert.deepEqual(relay(), [0]);
    });

    it('regulates normally once the target is changed after a resync', async () => {
      const { thermostat, resync, relay } = await setup();
      await resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
      await new Promise(setImmediate);
      await thermostat.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(16);
      assert.deepEqual(relay(), [0, 1, 0], '18 > 16.5: stopped');
      assert.equal(thermostat.getCharacteristic(H).value, H.HEAT);
    });

    it('forgets a resync without an answer: a later Off does not press', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const first = await setup();
      await first.resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
      await new Promise(setImmediate);
      mock.timers.tick(10 * 60_000);
      await new Promise(setImmediate);
      assert.equal(first.thermostat.getCharacteristic(H).value, H.OFF);
      await first.thermostat.getCharacteristic(H).handleSetRequest(H.OFF); // evening automation
      assert.deepEqual(first.relay(), [0]);
      await first.ctx.platform.shutdown();

      const second = await setup({ cached: first.ctx.api.registered });
      await second.thermostat.getCharacteristic(H).handleSetRequest(H.OFF);
      assert.deepEqual(second.relay(), [0]);
    });

    it('goes back to Off when restarted just after a resync', async () => {
      const first = await setup();
      await first.resync.getCharacteristic(Characteristic.On).handleSetRequest(true);
      await new Promise(setImmediate);
      await first.ctx.platform.shutdown();
      const second = await setup({ cached: first.ctx.api.registered });
      assert.equal(second.thermostat.getCharacteristic(H).value, H.OFF);
      assert.deepEqual(second.relay(), [0]);
    });

    it('shows as a thermostat, with a resync switch that keeps its own name', async () => {
      const first = await setup();
      assert.equal(first.thermostat.isPrimaryService, true);
      assert.equal(first.resync.isPrimaryService, false);
      assert.equal(first.resync.getCharacteristic(Characteristic.ConfiguredName).value, 'Chauffage resynchro');
      // Renamed in Apple Home: kept across a restart.
      first.resync.updateCharacteristic(Characteristic.ConfiguredName, 'Ne pas toucher');
      await first.ctx.platform.shutdown();

      const second = await setup({ cached: first.ctx.api.registered });
      assert.equal(second.thermostat.isPrimaryService, true);
      assert.equal(second.resync.getCharacteristic(Characteristic.ConfiguredName).value, 'Ne pas toucher');
    });

    it('has no resync switch in on/off mode', async () => {
      const bus = FakeI2c.withGrovePi();
      bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
      const ctx = await start({ thermostats: [{ name: 'Chauffage', sensorPort: 'D7', heaterPort: 'D4' }] }, { bus });
      platform = ctx.platform;
      assert.equal(byName(ctx.api.registered, 'Chauffage').getServiceById(Service.Switch, 'resync'), undefined);
    });
  });

  describe('thermostat minimum run and rest times', () => {
    const H = Characteristic.TargetHeatingCoolingState;
    const MIN = 60_000;

    async function setup(extra = {}) {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000 });
      const bus = FakeI2c.withGrovePi();
      bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
      const ctx = await start({
        thermostats: [{ name: 'Poêle', sensorPort: 'D7', heaterPort: 'D4', target: 20, hysteresis: 0.5, ...extra }],
      }, { bus });
      platform = ctx.platform;
      const service = byName(ctx.api.registered, 'Poêle').getService(Service.Thermostat);
      const read = async (t) => {
        bus.grovepi.dht.set(7, { temperature: t, humidity: 50 });
        await ctx.platform.controller.poll({ force: true });
        await new Promise(setImmediate);
      };
      const flush = async () => {
        for (let i = 0; i < 5; i++) {
          await new Promise(setImmediate);
        }
      };
      return { ctx, fake: bus.grovepi, service, read, flush };
    }

    it('uses 30 minutes by default', async () => {
      const { ctx } = await setup();
      const [entry] = ctx.platform.config.thermostats;
      assert.equal(entry.minOnTime, 30);
      assert.equal(entry.minOffTime, 30);
    });

    it('keeps heating for the minimum run time, then stops', async () => {
      const { ctx, fake, service, read, flush } = await setup();
      await service.getCharacteristic(H).handleSetRequest(H.HEAT);
      assert.equal(fake.outputs.get(4), 1);
      mock.timers.tick(10 * MIN);
      await read(23);
      assert.equal(fake.outputs.get(4), 1, 'too warm, but only 10 min of run time');
      assert.match(ctx.log.lines.join('\n'), /will stop in 20 min at the latest \(minimum run time\)/);
      mock.timers.tick(20 * MIN);
      await flush();
      assert.equal(fake.outputs.get(4), 0, 'stopped after 30 min');
    });

    it('waits for the minimum rest time before restarting', async () => {
      const { fake, service, read, flush } = await setup({ minOnTime: 0, minOffTime: 15 });
      await service.getCharacteristic(H).handleSetRequest(H.HEAT);
      await read(21);
      assert.equal(fake.outputs.get(4), 0);
      mock.timers.tick(5 * MIN);
      await read(18);
      assert.equal(fake.outputs.get(4), 0, 'cold again, but only 5 min of rest');
      mock.timers.tick(10 * MIN);
      await flush();
      assert.equal(fake.outputs.get(4), 1);
    });

    it('stops at once when the thermostat is switched off', async () => {
      const { fake, service } = await setup();
      await service.getCharacteristic(H).handleSetRequest(H.HEAT);
      mock.timers.tick(MIN);
      await service.getCharacteristic(H).handleSetRequest(H.OFF);
      assert.equal(fake.outputs.get(4), 0);
    });
  });

  describe('thermostat LEDs', () => {
    const H = Characteristic.TargetHeatingCoolingState;
    const flush = async () => {
      for (let i = 0; i < 20; i++) {
        await new Promise(setImmediate);
      }
    };

    async function setup(extra = {}, { bus = FakeI2c.withGrovePi(), cached } = {}) {
      mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000_000 });
      bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
      const ctx = await start({
        thermostats: [{
          name: 'Poêle', sensorPort: 'D7', heaterPort: 'D4', heaterMode: 'push', pulse: 2, ledOnPort: 'D5', ledOffPort: 'D6',
          target: 20, minOnTime: 2, minOffTime: 1, ...extra,
        }],
      }, { bus, cached });
      platform = ctx.platform;
      const accessory = cached ? ctx.api.updated[0] : byName(ctx.api.registered, 'Poêle');
      const mode = accessory.getService(Service.Thermostat).getCharacteristic(H);
      const leds = () => [bus.grovepi.outputs.get(5), bus.grovepi.outputs.get(6)];
      /** [ledOn, ledOff] after each of the next `n` seconds. */
      const seconds = async (n) => {
        const seen = [];
        for (let i = 0; i < n; i++) {
          mock.timers.tick(1000);
          await flush();
          seen.push(leds().join(''));
        }
        return seen;
      };
      return { ctx, bus, fake: bus.grovepi, mode, leds, seconds };
    }

    it('blinks ledOn during the minimum run time, then ledOff during the minimum rest time', async () => {
      const { fake, mode, leds, seconds } = await setup();
      assert.deepEqual(await seconds(2), ['01', '01'], 'no blinking before any command');
      await mode.handleSetRequest(H.HEAT);
      assert.deepEqual(leds(), [1, 0]);
      assert.deepEqual(await seconds(4), ['00', '10', '00', '10']);
      await seconds(116);
      assert.deepEqual(await seconds(3), ['10', '10', '10'], 'steady after minOnTime');
      const writes = fake.commands.length;
      await seconds(3);
      assert.equal(fake.commands.filter(([cmd], i) => i >= writes && cmd === 2).length, 0, 'no more LED writes');

      await mode.handleSetRequest(H.OFF);
      assert.deepEqual(leds(), [0, 1]);
      assert.deepEqual(await seconds(4), ['00', '01', '00', '01']);
      await seconds(56);
      assert.deepEqual(await seconds(2), ['01', '01'], 'steady after minOffTime');
    });

    it('keeps ledOn lit while ledOff blinks because the room is warm', async () => {
      const { ctx, fake, mode, seconds } = await setup();
      await mode.handleSetRequest(H.HEAT);
      fake.dht.set(7, { temperature: 21, humidity: 50 });
      await ctx.platform.controller.poll({ force: true });
      await flush();
      assert.deepEqual(await seconds(3), ['00', '10', '00'], 'too warm, but still in the minimum run time');
      await seconds(117); // the heater stops when the minimum run time ends
      assert.equal(fake.commands.filter(([cmd, pin, v]) => cmd === 2 && pin === 4 && v === 1).length, 2);
      const seen = await seconds(4);
      assert.ok(seen.includes('11') && seen.includes('10'), 'ledOn lit, ledOff blinking');
      await seconds(57);
      assert.deepEqual(await seconds(2), ['10', '10']);
    });

    it('does not blink without minimum times, and ignores the former duration options', async () => {
      const { mode, seconds } = await setup({ minOnTime: 0, minOffTime: 0, startDuration: 15, stopDuration: 15 });
      await mode.handleSetRequest(H.HEAT);
      assert.deepEqual(await seconds(3), ['10', '10', '10']);
    });

    it('writes no LED while the relay presses the button', async () => {
      const { fake, mode, seconds } = await setup();
      await mode.handleSetRequest(H.HEAT);
      await seconds(1);
      let release;
      GrovePiPlatform.sleep = (ms) => (ms === 2000 ? new Promise((r) => { release = r; }) : Promise.resolve());
      try {
        const done = mode.handleSetRequest(H.OFF);
        await flush();
        assert.equal(fake.outputs.get(4), 1, 'button pressed');
        const before = fake.commands.length;
        await seconds(3);
        assert.deepEqual(fake.commands.slice(before).filter(([cmd]) => cmd === 2), []);
        release();
        await done;
        assert.equal(fake.outputs.get(4), 0, 'button released');
      } finally {
        GrovePiPlatform.sleep = noSleep;
      }
    });

    it('still switches the relay when the LEDs cannot be written, and recovers', async () => {
      const { ctx, bus, fake, mode, leds, seconds } = await setup();
      const write = bus.write.bind(bus);
      let broken = true;
      bus.write = async (address, buffer) => {
        if (broken && buffer[0] === 2 && [5, 6].includes(buffer[1])) {
          throw new Error('EIO');
        }
        return write(address, buffer);
      };
      const lines = [];
      ctx.platform.controller.grovepi.journal = { write: (category, message) => lines.push(message) };
      await mode.handleSetRequest(H.HEAT);
      assert.deepEqual(fake.commands.filter(([cmd, pin]) => cmd === 2 && pin === 4).map(([, , v]) => v), [0, 1, 0]);
      const logged = lines.length;
      await seconds(10);
      assert.equal(lines.length, logged, 'the blinking does not fill the journal');
      assert.equal(ctx.log.lines.filter((l) => /unable to write the LEDs/.test(l)).length, 1);
      broken = false;
      await seconds(2);
      assert.equal(leds()[1], 0);
      const [a, b] = await seconds(2);
      assert.notEqual(a, b, 'blinking again');
    });

    it('resumes blinking after a restart of Homebridge', async () => {
      const first = await setup();
      await first.mode.handleSetRequest(H.HEAT);
      await first.ctx.platform.shutdown();
      mock.timers.reset();
      const second = await setup({}, { cached: first.ctx.api.registered });
      assert.deepEqual(await second.seconds(3), ['00', '10', '00']);
    });
  });

  describe('LCD', () => {
    /** Wait until everything queued for the LCD has been written. */
    const lcdIdle = (ctx) => ctx.platform.display.lcd.queue.run(() => {});

    it('shows the state of the accessories and follows changes', async () => {
      const bus = FakeI2c.withGrovePi().addLcd();
      const ctx = await start({
        outputs: [{ name: 'Lampe salon', port: 'D4' }],
        inputs: [{ name: 'Porte', port: 'D2', debounce: 0 }],
        lcd: { enabled: true, name: 'Écran', rotate: 0 },
      }, { bus });
      platform = ctx.platform;
      assert.ok(byName(ctx.api.registered, 'Écran').getService(Service.Lightbulb));
      assert.deepEqual(bus.lcdText.text, ['Lampe salon', 'Eteint']);

      await characteristic(ctx, 'Lampe salon', Service.Switch, Characteristic.On).handleSetRequest(true);
      await lcdIdle(ctx);
      assert.deepEqual(bus.lcdText.text, ['Lampe salon', 'Allume']);

      bus.grovepi.inputs.set(2, 1);
      await ctx.platform.controller.poll({ force: true });
      await lcdIdle(ctx);
      assert.deepEqual(bus.lcdText.text, ['Porte', 'Ferme']);
    });

    it('rotates pages', async () => {
      mock.timers.enable({ apis: ['setInterval'] });
      const bus = FakeI2c.withGrovePi().addLcd();
      const ctx = await start({
        outputs: [{ name: 'A', port: 'D4' }, { name: 'B', port: 'D5' }],
        lcd: { enabled: true, rotate: 5, language: 'en' },
      }, { bus });
      platform = ctx.platform;
      assert.deepEqual(bus.lcdText.text, ['A', 'Off']);
      mock.timers.tick(5000);
      await lcdIdle(ctx);
      assert.deepEqual(bus.lcdText.text, ['B', 'Off']);
    });

    it('controls the backlight colour from HomeKit', async () => {
      const bus = FakeI2c.withGrovePi().addLcd({ v5: true });
      const ctx = await start({ lcd: { enabled: true, name: 'Screen' } }, { bus });
      platform = ctx.platform;
      const regs = bus.lcdRgb.registers;
      const rgb = () => [regs[6], regs[7], regs[8]];
      assert.deepEqual(rgb(), [255, 255, 255]);
      assert.deepEqual(bus.lcdText.text, ['GrovePi', 'Aucun accessoire']);
      const service = byName(ctx.api.registered, 'Screen').getService(Service.Lightbulb);
      await service.getCharacteristic(Characteristic.Saturation).handleSetRequest(100);
      await service.getCharacteristic(Characteristic.Hue).handleSetRequest(240);
      assert.deepEqual(rgb(), [0, 0, 255]);
      await service.getCharacteristic(Characteristic.On).handleSetRequest(false);
      assert.deepEqual(rgb(), [0, 0, 0]);
      assert.equal(bus.lcdText.displayOn, false);
    });

    it('lights up when a hand comes close to the ultrasonic ranger', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const bus = FakeI2c.withGrovePi().addLcd();
      const ctx = await start({ lcd: { enabled: true, name: 'Écran', wakePort: 'D8', wakeDistance: 10, wakeDuration: 30 } }, { bus });
      platform = ctx.platform;
      const regs = bus.lcdRgb.registers;
      const lit = () => regs[4] + regs[3] + regs[2] > 0 && bus.lcdText.displayOn;
      const on = byName(ctx.api.registered, 'Écran').getService(Service.Lightbulb).getCharacteristic(Characteristic.On);
      await on.handleSetRequest(false);
      assert.equal(lit(), false);

      const hand = async (cm) => {
        bus.grovepi.distance.set(8, cm);
        await ctx.platform.controller.poll({ force: true });
        await lcdIdle(ctx);
      };
      await hand(40);
      assert.equal(lit(), false, '40 cm: too far');
      await hand(6);
      assert.equal(lit(), true);
      assert.equal(on.value, true);
      await hand(0); // hand gone (nothing in range)
      mock.timers.tick(20_000);
      await hand(8); // passes again: 30 s from now
      await hand(0);
      mock.timers.tick(20_000);
      await lcdIdle(ctx);
      assert.equal(lit(), true, 'timer restarted by the second pass');
      mock.timers.tick(10_000);
      await lcdIdle(ctx);
      assert.equal(lit(), false);
      assert.equal(on.value, false);
    });

    it('does not switch off a screen turned on from Apple Home', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      const bus = FakeI2c.withGrovePi().addLcd();
      const ctx = await start({ lcd: { enabled: true, name: 'Écran', wakePort: 'D8' } }, { bus });
      platform = ctx.platform;
      const on = byName(ctx.api.registered, 'Écran').getService(Service.Lightbulb).getCharacteristic(Characteristic.On);
      assert.equal(on.value, true);
      bus.grovepi.distance.set(8, 5);
      await ctx.platform.controller.poll({ force: true });
      mock.timers.tick(60_000);
      await lcdIdle(ctx);
      assert.equal(on.value, true);
      assert.equal(bus.lcdText.displayOn, true);
    });

    it('works without a GrovePi', async () => {
      const bus = new FakeI2c().addLcd();
      const ctx = await start({ lcd: { enabled: true } }, { bus });
      platform = ctx.platform;
      assert.deepEqual(ctx.api.registered.map((a) => a.displayName), ['Écran']);
    });
  });

  it('reuses cached accessories, changes their type and removes stale ones', async () => {
    const first = await start({
      outputs: [{ name: 'Lamp', port: 'D4' }],
      inputs: [{ name: 'Old', port: 'D5' }],
    });
    await first.platform.shutdown();
    const cached = first.api.registered;

    const ctx = await start({ outputs: [{ name: 'Renamed lamp', port: 'D4', type: 'outlet' }] }, { cached });
    platform = ctx.platform;
    assert.deepEqual(ctx.api.registered, []);
    assert.deepEqual(ctx.api.unregistered.map((a) => a.displayName), ['Old']);
    const lamp = ctx.api.updated[0];
    assert.equal(lamp.displayName, 'Renamed lamp');
    assert.equal(lamp.getService(Service.Switch), undefined);
    assert.ok(lamp.getService(Service.Outlet));
  });

  it('keeps cached accessories when I2C cannot be opened', async () => {
    const first = await start({ outputs: [{ name: 'Lamp', port: 'D4' }] });
    await first.platform.shutdown();

    const api = new FakeApi();
    const log = recordingLog();
    GrovePiPlatform.openTransport = async () => { throw new Error('no /dev/i2c-1'); };
    platform = new GrovePiPlatform(log, { outputs: [{ name: 'Lamp', port: 'D4' }] }, api);
    first.api.registered.forEach((acc) => platform.configureAccessory(acc));
    api.emit('didFinishLaunching');
    await platform.ready;
    assert.deepEqual(api.unregistered, []);
    assert.match(log.lines.join('\n'), /setup failed: no \/dev\/i2c-1/);
  });

  it('keeps cached accessories when the GrovePi does not answer', async () => {
    const ctx = await start({ outputs: [{ name: 'Lamp', port: 'D4' }] }, { bus: new FakeI2c() });
    platform = ctx.platform;
    assert.deepEqual(ctx.api.registered, []);
    assert.match(ctx.log.lines.join('\n'), /No GrovePi answering at I2C address 0x04/);
  });

  it('warns about an old firmware', async () => {
    const ctx = await start({ outputs: [{ name: 'Lamp', port: 'D4' }] }, { bus: FakeI2c.withGrovePi({ version: [1, 2, 2] }) });
    platform = ctx.platform;
    assert.match(ctx.log.lines.join('\n'), /firmware 1\.2\.2 is old/);
    await characteristic(ctx, 'Lamp', Service.Switch, Characteristic.On).handleSetRequest(true);
    assert.equal(ctx.fake.outputs.get(4), 1);
  });
});

describe('thermistorToCelsius', () => {
  it('converts the Grove temperature sensor reading', () => {
    assert.equal(thermistorToCelsius(512, 4250), 25);
    assert.ok(thermistorToCelsius(600, 4250) > 25);
    assert.throws(() => thermistorToCelsius(0, 4250), /out of range/);
  });
});
