import { PwmOutput } from './outputs.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/*
 * Matter side of the plugin (Homebridge 2).
 *
 * When Matter is enabled for the bridge (or child bridge) running the
 * plugin, every accessory is also published as a Matter device. The HomeKit
 * (HAP) accessories stay as they are: the same handler objects drive both,
 * so a change made from one side shows on the other.
 *
 * Matter has no "read" callback: the plugin pushes every change with
 * updateAccessoryState(). Commands from a Matter controller call the same
 * methods as HomeKit (set, setBrightness, setOn, setTarget...).
 */

const MANUFACTURER = 'Seeed / Dexter Industries';

/** °C -> Matter hundredths of a degree. */
export const toCentiDegrees = (celsius) => Math.round(celsius * 100);
/** % (0..100) -> Matter level (1..254). */
export const toLevel = (percent) => Math.min(254, Math.max(1, Math.round(percent * 254 / 100)));
/** Matter level (0..254) -> % (0..100). */
export const fromLevel = (level) => Math.min(100, Math.max(0, Math.round(level * 100 / 254)));
/** lux -> Matter illuminance (10 000 × log10(lux) + 1), 0 when too dark to measure. */
export const toIlluminance = (lux) => (lux >= 1 ? Math.min(0xfffe, Math.round(10_000 * Math.log10(lux) + 1)) : 0);

/** CIE xy (Matter 0..65535) -> hue 0..360 and saturation 0..100. */
export function xyToHueSaturation(x, y) {
  const cx = x / 65_535;
  const cy = Math.max(y / 65_535, 1e-6);
  const X = cx / cy;
  const Z = (1 - cx - cy) / cy;
  // sRGB, linear, then gamma.
  const linear = [
    X * 3.2406 - 1.5372 - Z * 0.4986,
    -X * 0.9689 + 1.8758 + Z * 0.0415,
    X * 0.0557 - 0.2040 + Z * 1.0570,
  ].map((v) => Math.max(0, v));
  const top = Math.max(...linear, 1e-6);
  const [r, g, b] = linear.map((v) => {
    const c = v / top;
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  });
  return rgbToHueSaturation(r, g, b);
}

/** Colour temperature (mireds) -> hue 0..360 and saturation 0..100 (approximation). */
export function miredsToHueSaturation(mireds) {
  const t = 1_000_000 / Math.max(mireds, 1) / 100;
  const clamp = (v) => Math.min(255, Math.max(0, v)) / 255;
  const r = t <= 66 ? 1 : clamp(329.698727446 * (t - 60) ** -0.1332047592);
  const g = t <= 66 ? clamp(99.4708025861 * Math.log(t) - 161.1195681661) : clamp(288.1221695283 * (t - 60) ** -0.0755148492);
  const b = t >= 66 ? 1 : t <= 19 ? 0 : clamp(138.5177312231 * Math.log(t - 10) - 305.0447927307);
  return rgbToHueSaturation(r, g, b);
}

/** RGB 0..1 -> hue 0..360 and saturation 0..100. */
function rgbToHueSaturation(r, g, b) {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hue = 0;
  if (delta > 0) {
    if (max === r) {
      hue = 60 * (((g - b) / delta) % 6);
    } else if (max === g) {
      hue = 60 * ((b - r) / delta + 2);
    } else {
      hue = 60 * ((r - g) / delta + 4);
    }
  }
  return { hue: Math.round((hue + 360) % 360), saturation: max > 0 ? Math.round(delta / max * 100) : 0 };
}

/**
 * Publishes the plugin's accessories over Matter and keeps them in step.
 */
export class MatterBridge {
  /** @type {Map<string, object>} uuid -> cached Matter accessory */
  cached = new Map();
  /** @type {Map<object, {uuid: string, state: () => object[]}>} handler -> Matter accessory */
  #devices = new Map();
  #registered = false;
  #timers = new Set();
  /** @type {Set<string>|null} UUIDs of the accessories still in the config */
  #wanted = null;

  /**
   * @param {object} platform the GrovePiPlatform (log, api)
   */
  constructor(platform) {
    this.log = platform.log;
    this.api = platform.api;
    this.matter = platform.api.matter;
  }

  /** Called by Homebridge for each Matter accessory restored from its cache. */
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  /**
   * Ids ("output:D4", "lcd:I2C"...) of the accessories in the config. The
   * others are removed from Matter at the next publish(). An accessory still
   * in the config but not working (GrovePi not answering...) is kept.
   */
  keepOnly(ids) {
    this.#wanted = new Set(ids.map((id) => this.uuidFor(id)));
  }

  uuidFor(id) {
    return this.matter.uuid.generate(`${PLATFORM_NAME}:matter:${id}`);
  }

  /**
   * Publish the handlers (accessories already set up for HomeKit).
   * @param {object[]} handlers OutputAccessory, InputAccessory, SensorAccessory, ThermostatAccessory, LcdAccessory
   */
  async publish(handlers) {
    const accessories = [];
    for (const handler of handlers) {
      const device = this.#describe(handler);
      if (!device) {
        continue;
      }
      const uuid = this.uuidFor(handler.id);
      const cached = this.cached.get(uuid);
      accessories.push({
        UUID: uuid,
        displayName: handler.entry.name,
        manufacturer: device.manufacturer ?? MANUFACTURER,
        serialNumber: device.serialNumber,
        model: device.model,
        context: { ...cached?.context, id: handler.id },
        deviceType: device.deviceType,
        clusters: device.clusters,
        handlers: device.handlers,
        ...(device.parts ? { parts: device.parts } : {}),
      });
      this.#devices.set(handler, { uuid, state: device.state, running: Promise.resolve(), pending: null });
    }

    const wanted = this.#wanted ?? new Set(accessories.map((a) => a.UUID));
    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length > 0) {
      this.log.info(`Matter: removing ${stale.length} accessory(ies) no longer in the config.`);
      await this.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale.map((a) => ({ UUID: a.UUID })));
      stale.forEach((a) => this.cached.delete(a.UUID));
    }

    if (accessories.length === 0) {
      return;
    }
    await this.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
    this.#registered = true;
    this.log.info(`Matter: ${accessories.length} accessory(ies) published.`);
    // A device restored from the cache keeps its old state: send the current one.
    for (const handler of this.#devices.keys()) {
      await this.sync(handler);
    }
  }

  /**
   * Send the current state of a handler to Matter. Updates of one accessory
   * are sent one after the other, each with the state at the time it is
   * sent, so an older state never overwrites a newer one.
   */
  sync(handler) {
    const device = this.#registered && this.#devices.get(handler);
    if (!device) {
      return Promise.resolve();
    }
    if (device.pending) {
      // A sync is waiting: it will read the latest state anyway.
      return device.pending;
    }
    const run = async () => {
      device.pending = null;
      for (const [cluster, attributes, partId] of device.state()) {
        try {
          await this.matter.updateAccessoryState(device.uuid, cluster, attributes, partId);
        } catch (error) {
          this.log.debug(`Matter: ${handler.entry.name}: ${error.message}`);
        }
      }
    };
    device.pending = device.running.then(run);
    device.running = device.pending;
    return device.pending;
  }

  /** A button was pressed (true) or released (false). */
  async edge(handler, pressed) {
    const device = this.#registered && this.#devices.get(handler);
    if (!device) {
      return;
    }
    try {
      await this.matter.switch.emit(device.uuid, pressed ? 'press' : 'release');
    } catch (error) {
      this.log.debug(`Matter: ${handler.entry.name}: ${error.message}`);
    }
  }

  #later(task, ms) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      task();
    }, ms);
    timer.unref?.();
    this.#timers.add(timer);
  }

  dispose() {
    this.#timers.forEach((timer) => clearTimeout(timer));
    this.#timers.clear();
  }

  /** Matter description of one handler, or null when it has no Matter equivalent. */
  #describe(handler) {
    const kind = handler.id?.split(':')[0];
    switch (kind) {
      case 'output':
        return this.#output(handler);
      case 'input':
        return this.#input(handler);
      case 'sensor':
        return this.#sensor(handler);
      case 'thermostat':
        return this.#thermostat(handler);
      case 'lcd':
        return this.#lcd(handler);
      default:
        return null;
    }
  }

  #output(handler) {
    const { deviceTypes, types } = this.matter;
    const { entry, output } = handler;
    const base = { serialNumber: `${entry.port}-out`, model: `GrovePi output (${entry.type})` };

    if (entry.type === 'fan') {
      const { FanMode, FanModeSequence } = types.FanControl;
      const fan = () => ({
        fanMode: output.on ? FanMode.High : FanMode.Off,
        percentSetting: output.on ? 100 : 0,
        percentCurrent: output.on ? 100 : 0,
      });
      return {
        ...base,
        deviceType: deviceTypes.Fan,
        clusters: { fanControl: { ...fan(), fanModeSequence: FanModeSequence.OffHigh } },
        handlers: {
          fanControl: {
            fanModeChange: ({ fanMode }) => handler.set(fanMode !== FanMode.Off, 'Matter'),
            percentSettingChange: ({ percentSetting }) => handler.set((percentSetting ?? 0) > 0, 'Matter'),
          },
        },
        state: () => [['fanControl', fan()]],
      };
    }

    const onOff = {
      on: () => handler.set(true, 'Matter'),
      off: () => handler.set(false, 'Matter'),
      toggle: () => handler.set(!output.on, 'Matter'),
    };

    if (output instanceof PwmOutput) {
      const level = async ({ level: value }, withOnOff) => {
        const percent = fromLevel(value);
        if (percent <= 0) {
          await handler.set(false, 'Matter');
          return;
        }
        await handler.setBrightness(percent, 'Matter');
        if (withOnOff && !output.on) {
          await handler.set(true, 'Matter');
        }
      };
      const state = () => [
        ['onOff', { onOff: output.on }],
        ['levelControl', { currentLevel: toLevel(output.brightness) }],
      ];
      return {
        ...base,
        deviceType: deviceTypes.DimmableLight,
        clusters: {
          onOff: { onOff: output.on },
          levelControl: { currentLevel: toLevel(output.brightness), minLevel: 1, maxLevel: 254 },
        },
        handlers: {
          onOff,
          levelControl: {
            moveToLevel: (args) => level(args, false),
            moveToLevelWithOnOff: (args) => level(args, true),
          },
        },
        state,
      };
    }

    const deviceType = entry.type === 'lightbulb' ? deviceTypes.OnOffLight : deviceTypes.OnOffOutlet;
    return {
      ...base,
      deviceType,
      clusters: { onOff: { onOff: output.on } },
      handlers: { onOff },
      state: () => [['onOff', { onOff: output.on }]],
    };
  }

  #input(handler) {
    const { deviceTypes } = this.matter;
    const { entry } = handler;
    const base = { serialNumber: `${entry.port}-in`, model: `GrovePi ${entry.source} input (${entry.type})` };

    if (entry.type === 'button') {
      // Matter itself tells single, double and long presses apart.
      handler.onEdge = (pressed) => this.edge(handler, pressed);
      return { ...base, deviceType: deviceTypes.GenericSwitch, clusters: {}, state: () => [] };
    }
    if (entry.type === 'motion' || entry.type === 'occupancy') {
      const occupancy = () => ({ occupancy: { occupied: handler.readActive() } });
      return {
        ...base,
        deviceType: deviceTypes.MotionSensor,
        clusters: { occupancySensing: occupancy() },
        state: () => [['occupancySensing', occupancy()]],
      };
    }
    // Contact: true = closed (contact detected). Leak: true = leak.
    const booleanState = () => ({ stateValue: handler.readActive() });
    return {
      ...base,
      deviceType: entry.type === 'leak' ? deviceTypes.LeakSensor : deviceTypes.ContactSensor,
      clusters: { booleanState: booleanState() },
      state: () => [['booleanState', booleanState()]],
    };
  }

  #sensor(handler) {
    const { deviceTypes } = this.matter;
    const { entry } = handler;
    const base = { serialNumber: `${entry.port}-sensor`, model: `GrovePi sensor (${entry.type})` };
    const value = () => handler.readValue() ?? null;

    if (entry.type === 'light') {
      const illuminance = () => ({ measuredValue: value() === null ? null : toIlluminance(value()) });
      return {
        ...base,
        deviceType: deviceTypes.LightSensor,
        clusters: { illuminanceMeasurement: { ...illuminance(), minMeasuredValue: 1, maxMeasuredValue: 0xfffe } },
        state: () => [['illuminanceMeasurement', illuminance()]],
      };
    }

    const isDht = entry.type !== 'temperature';
    const temperature = () => {
      const v = value();
      const celsius = isDht ? v?.temperature : v;
      return { measuredValue: Number.isFinite(celsius) ? toCentiDegrees(celsius) : null };
    };
    const device = {
      ...base,
      deviceType: deviceTypes.TemperatureSensor,
      clusters: { temperatureMeasurement: { ...temperature(), minMeasuredValue: -4000, maxMeasuredValue: 10_000 } },
      state: () => [['temperatureMeasurement', temperature()]],
    };
    if (isDht) {
      const humidity = () => {
        const h = value()?.humidity;
        return { measuredValue: Number.isFinite(h) ? Math.round(h * 100) : null };
      };
      device.parts = [{
        id: 'humidity',
        displayName: `${entry.name} humidité`,
        deviceType: deviceTypes.HumiditySensor,
        clusters: { relativeHumidityMeasurement: { ...humidity(), minMeasuredValue: 0, maxMeasuredValue: 10_000 } },
      }];
      device.state = () => [
        ['temperatureMeasurement', temperature()],
        ['relativeHumidityMeasurement', humidity(), 'humidity'],
      ];
    }
    return device;
  }

  #thermostat(handler) {
    const { deviceTypes, types } = this.matter;
    const { entry } = handler;
    const { SystemMode, ControlSequenceOfOperation } = types.Thermostat;
    const thermostat = () => ({
      localTemperature: handler.reading ? toCentiDegrees(handler.reading.temperature) : null,
      occupiedHeatingSetpoint: toCentiDegrees(handler.target),
      systemMode: handler.on ? SystemMode.Heat : SystemMode.Off,
    });
    const limits = {
      absMinHeatSetpointLimit: toCentiDegrees(entry.minTemperature),
      absMaxHeatSetpointLimit: toCentiDegrees(entry.maxTemperature),
      minHeatSetpointLimit: toCentiDegrees(entry.minTemperature),
      maxHeatSetpointLimit: toCentiDegrees(entry.maxTemperature),
      controlSequenceOfOperation: ControlSequenceOfOperation.HeatingOnly,
    };
    const clamp = (celsius) => Math.min(entry.maxTemperature, Math.max(entry.minTemperature, celsius));

    const parts = [];
    const state = [() => ['thermostat', thermostat()]];
    if (entry.sensorType !== 'temperature') {
      const humidity = () => {
        const h = handler.reading?.humidity;
        return { measuredValue: Number.isFinite(h) ? Math.round(h * 100) : null };
      };
      parts.push({
        id: 'humidity',
        displayName: `${entry.name} humidité`,
        deviceType: deviceTypes.HumiditySensor,
        clusters: { relativeHumidityMeasurement: { ...humidity(), minMeasuredValue: 0, maxMeasuredValue: 10_000 } },
      });
      state.push(() => ['relativeHumidityMeasurement', humidity(), 'humidity']);
    }
    if (handler.push) {
      // Like the HomeKit switch: inverts the assumed heater state, then turns itself off.
      const resync = async () => {
        await handler.resync('Matter');
        this.#later(() => {
          this.matter.updateAccessoryState(this.uuidFor(handler.id), 'onOff', { onOff: false }, 'resync')
            .catch(() => {});
        }, 1000);
      };
      parts.push({
        id: 'resync',
        displayName: `${entry.name} resynchro`,
        deviceType: deviceTypes.OnOffOutlet,
        clusters: { onOff: { onOff: false } },
        handlers: { onOff: { on: resync, toggle: resync, off: () => {} } },
      });
    }

    return {
      serialNumber: `${entry.ports.heater}-thermostat`,
      model: `GrovePi thermostat (${entry.sensorType})`,
      deviceType: deviceTypes.Thermostat,
      clusters: { thermostat: { ...thermostat(), ...limits } },
      handlers: {
        thermostat: {
          systemModeChange: ({ systemMode }) => handler.setOn(systemMode !== SystemMode.Off, 'Matter'),
          // Also called for the setpointRaiseLower command, which Homebridge handles.
          occupiedHeatingSetpointChange: ({ occupiedHeatingSetpoint }) => handler.setTarget(clamp(occupiedHeatingSetpoint / 100), 'Matter'),
        },
      },
      ...(parts.length > 0 ? { parts } : {}),
      state: () => state.map((f) => f()),
    };
  }

  #lcd(handler) {
    const { deviceTypes } = this.matter;
    const { state } = handler;
    const hue = () => Math.round(state.hue * 254 / 360);
    const saturation = () => Math.round(state.saturation * 254 / 100);
    const set = (changes) => handler.setFromMatter(changes);
    return {
      manufacturer: 'Seeed',
      serialNumber: 'I2C-0x3E',
      model: 'Grove LCD RGB Backlight',
      deviceType: deviceTypes.ExtendedColorLight,
      clusters: {
        onOff: { onOff: state.on },
        levelControl: { currentLevel: toLevel(state.brightness), minLevel: 1, maxLevel: 254 },
        colorControl: {
          currentHue: hue(),
          currentSaturation: saturation(),
          colorMode: 0, // hue and saturation
          enhancedColorMode: 0,
          colorTempPhysicalMinMireds: 153,
          colorTempPhysicalMaxMireds: 500,
          colorTemperatureMireds: 250,
          coupleColorTempToLevelMinMireds: 153,
          startUpColorTemperatureMireds: null,
          currentX: 0x616b,
          currentY: 0x607d,
        },
      },
      handlers: {
        onOff: {
          on: () => set({ on: true }),
          off: () => set({ on: false }),
          toggle: () => set({ on: !state.on }),
        },
        levelControl: {
          moveToLevel: ({ level }) => set({ brightness: fromLevel(level) }),
          moveToLevelWithOnOff: ({ level }) => set(level > 0 ? { brightness: fromLevel(level), on: true } : { on: false }),
        },
        colorControl: {
          moveToHueAndSaturationLogic: ({ hue: h, saturation: s }) => set({
            hue: Math.round(h * 360 / 254), saturation: Math.round(s * 100 / 254),
          }),
          moveToHueLogic: ({ targetHue }) => set({ hue: Math.round(targetHue * 360 / 254) }),
          moveToSaturationLogic: ({ targetSaturation }) => set({ saturation: Math.round(targetSaturation * 100 / 254) }),
          moveToColorLogic: ({ targetX, targetY }) => set(xyToHueSaturation(targetX, targetY)),
          moveToColorTemperatureLogic: ({ colorTemperatureMireds }) => set(miredsToHueSaturation(colorTemperatureMireds)),
        },
      },
      state: () => [
        ['onOff', { onOff: state.on }],
        ['levelControl', { currentLevel: toLevel(state.brightness) }],
        ['colorControl', { currentHue: hue(), currentSaturation: saturation() }],
      ],
    };
  }
}
