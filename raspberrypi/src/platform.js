import { InputAccessory } from './accessories/input-accessory.js';
import { LcdAccessory } from './accessories/lcd-accessory.js';
import { OutputAccessory } from './accessories/output-accessory.js';
import { SensorAccessory } from './accessories/sensor-accessory.js';
import { ThermostatAccessory } from './accessories/thermostat-accessory.js';
import { normalizeConfig } from './config.js';
import { GrovePi } from './grovepi.js';
import { GrovePiController, thresholdMap } from './grovepi-controller.js';
import { openI2c } from './i2c.js';
import { createJournal } from './journal.js';
import { MatterBridge } from './matter.js';
import { RgbLcd } from './lcd.js';
import { DigitalOutput, PwmOutput, writeChecked } from './outputs.js';
import { sleep } from './serial-queue.js';
import { MODELS, PLATFORM_NAME, PLUGIN_NAME, analogChannel, digitalPin } from './settings.js';

/** Grove temperature sensor (thermistor) reading -> °C. */
export function thermistorToCelsius(raw, bValue) {
  if (raw <= 0 || raw >= 1023) {
    throw new Error(`temperature sensor out of range (raw ${raw})`);
  }
  const resistance = (1023 - raw) * 10_000 / raw;
  const celsius = 1 / (Math.log(resistance / 10_000) / bValue + 1 / 298.15) - 273.15;
  return Math.round(celsius * 10) / 10;
}

/**
 * Dynamic platform: one HomeKit accessory per configured output, input and
 * sensor, plus one for the LCD. Accessories are keyed by Grove port, so
 * renaming one in the config keeps its HomeKit room and automations.
 */
export class GrovePiPlatform {
  /** Replaced in tests by a fake I²C bus. */
  static openTransport = openI2c;
  /** Replaced in tests to skip the protocol delays. */
  static sleep = sleep;

  /** @type {Map<string, object>} uuid -> cached PlatformAccessory */
  cached = new Map();
  /** @type {object[]} accessory handlers */
  handlers = [];
  controller = null;
  display = null;
  transport = null;
  /** @type {MatterBridge|null} set when the bridge runs Matter */
  matter = null;

  constructor(log, rawConfig, api) {
    this.log = log;
    this.api = api;

    const { config, problems } = normalizeConfig(rawConfig ?? {});
    this.config = config;
    this.journal = createJournal(config.journal, api, log);
    this.journal.start(`homebridge-grovepi, ${MODELS[config.model].label}, bus I2C ${config.i2cBus}`);
    if (this.journal.enabled) {
      this.log.info(`Event journal: ${this.journal.file}`);
    }
    for (const problem of problems) {
      this.log.warn(problem);
      this.journal.write('config', problem);
    }
    for (const t of config.thermostats) {
      this.journal.write('config', `thermostat "${t.name}" : capteur ${t.sensorType} sur ${t.ports.sensor}, relais ${t.ports.heater} `
        + `en mode ${t.heaterMode}${t.heaterMode === 'push' ? ` (appui ${t.pulse} s)` : ''}, hystérésis ${t.hysteresis} °C, `
        + `marche min ${t.minOnTime} min, repos min ${t.minOffTime} min, contrôle du poêle `
        + `${t.stoveCheck > 0 ? `après ${t.stoveCheck} min (+${t.stoveRise} °C)` : 'désactivé'}, lecture toutes les ${t.interval} s.`);
    }

    // Homebridge 2 defines api.matter when Matter is enabled for this bridge.
    if (api.matter && config.matter) {
      this.matter = new MatterBridge(this);
      if (api.isHapEnabled?.() && !api.isHapExternalsOnly?.()) {
        this.log.info('GrovePi accessories are published both in HomeKit and in Matter: '
          + 'add only one of the two bridges to Apple Home, or each accessory shows twice.');
      }
    } else if (api.matter) {
      this.log.info('Matter is enabled for this bridge but switched off for GrovePi ("matter": false).');
    }

    // Resolved once setup is finished; lets tests wait for it.
    this.ready = new Promise((resolve) => {
      api.on('didFinishLaunching', () => {
        this.setup()
          .catch((error) => {
            this.log.error(`GrovePi setup failed: ${error.message}`);
            this.journal.write('error', `échec de l'initialisation : ${error.message}`);
          })
          .finally(resolve);
      });
    });
    api.on('shutdown', () => this.shutdown());
  }

  /** Called by Homebridge for each accessory restored from its cache. */
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  /** Called by Homebridge 2 for each Matter accessory restored from its cache. */
  configureMatterAccessory(accessory) {
    this.matter?.configureAccessory(accessory);
  }

  /** A handler changed: show it on the LCD and send it to Matter. */
  #statusChanged(handler) {
    this.display?.show(handler);
    this.matter?.sync(handler);
  }

  uuidFor(kind, port) {
    return this.api.hap.uuid.generate(`${PLATFORM_NAME}:${kind}:${port}`);
  }

  #accessoryFor(entry, kind, port, created, updated) {
    const uuid = this.uuidFor(kind, port);
    let accessory = this.cached.get(uuid);
    if (accessory) {
      accessory.displayName = entry.name;
      updated.push(accessory);
    } else {
      accessory = new this.api.platformAccessory(entry.name, uuid);
      created.push(accessory);
      this.cached.set(uuid, accessory);
    }
    accessory.context = { ...accessory.context, kind, port };
    return accessory;
  }

  async setup() {
    const { outputs, inputs, sensors, thermostats, lcd } = this.config;
    const entries = [
      ...outputs.map((entry) => ({ ...entry, kind: 'output' })),
      ...inputs.map((entry) => ({ ...entry, kind: 'input' })),
      ...sensors.map((entry) => ({ ...entry, kind: 'sensor' })),
      ...thermostats.map((entry) => ({ ...entry, kind: 'thermostat' })),
    ];
    const wanted = new Set(entries.map((e) => this.uuidFor(e.kind, e.port)));
    if (lcd) {
      wanted.add(this.uuidFor('lcd', 'I2C'));
    }

    // Accessories removed from the config.
    const stale = [...this.cached.values()].filter((acc) => !wanted.has(acc.UUID));
    if (stale.length > 0) {
      this.log.info(`Removing ${stale.length} accessory(ies) no longer in the config.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach((acc) => this.cached.delete(acc.UUID));
    }

    const ids = entries.map((e) => `${e.kind}:${e.port}`);
    if (lcd) {
      ids.push('lcd:I2C');
    }
    this.matter?.keepOnly(ids);

    if (entries.length === 0 && !lcd) {
      this.log.warn('Nothing configured: add outputs, inputs, sensors, thermostats or the LCD.');
      await this.#publishMatter();
      return;
    }

    // If I²C or the GrovePi is unavailable we stop here and keep the cached
    // accessories, so HomeKit rooms and automations survive until it is fixed.
    this.transport = await GrovePiPlatform.openTransport(this.config.i2cBus);
    const created = [];
    const updated = [];
    const pages = [];

    if (entries.length > 0 || lcd?.wake) {
      await this.#setupGrovePi(entries, created, updated, pages);
    }
    if (lcd) {
      await this.#setupLcd(lcd, created, updated, pages);
    }

    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created);
    }
    if (updated.length > 0) {
      this.api.updatePlatformAccessories(updated);
    }
    this.controller?.start();
    await this.#publishMatter();
  }

  async #publishMatter() {
    if (!this.matter) {
      return;
    }
    try {
      await this.matter.publish(this.handlers);
    } catch (error) {
      this.log.error(`Matter: unable to publish the accessories: ${error.message}`);
    }
  }

  async #setupGrovePi(entries, created, updated, pages) {
    const { model, pollInterval, analogInterval } = this.config;
    const grovepi = new GrovePi(this.transport, { sleep: GrovePiPlatform.sleep, journal: this.journal });
    try {
      const version = await grovepi.init();
      this.log.info(`${MODELS[model].label} found, firmware ${version}.`);
      this.journal.write('board', `${MODELS[model].label} trouvée, firmware ${version}.`);
    } catch (error) {
      this.log.error(error.message);
      this.journal.write('error', `carte GrovePi absente : ${error.message}`);
      this.log.warn('The GrovePi accessories are kept but will not work until the board answers.');
      return;
    }
    if (grovepi.legacy) {
      this.log.warn(
        `GrovePi firmware ${grovepi.version} is old: it works, but slowly. `
        + 'Updating it to 1.4 is recommended (see the README).',
      );
    }

    const controller = new GrovePiController({ grovepi, pollInterval, log: this.log, journal: this.journal });
    this.controller = controller;
    const later = [];

    for (const entry of entries) {
      const accessory = this.#accessoryFor(entry, entry.kind, entry.port, created, updated);
      const id = `${entry.kind}:${entry.port}`;
      const pin = digitalPin(entry.port);
      let handler;
      try {
        if (entry.kind === 'output') {
          const output = entry.type === 'dimmer'
            ? new PwmOutput(grovepi, entry.port, accessory.context.saved)
            : new DigitalOutput(grovepi, entry.port, { journal: this.journal, label: entry.name });
          await output.init();
          handler = new OutputAccessory(this, accessory, entry, output);
          await handler.init();
        } else if (entry.kind === 'input') {
          handler = new InputAccessory(this, accessory, entry, () => controller.get(id));
          if (entry.source === 'digital') {
            await grovepi.pinMode(pin, 'input');
            controller.add(id, {
              label: entry.name,
              read: () => grovepi.digitalRead(pin),
              debounce: entry.debounce,
              initial: false,
            });
          } else if (entry.source === 'analog') {
            const channel = analogChannel(entry.port);
            controller.add(id, {
              label: entry.name,
              read: () => grovepi.analogRead(channel),
              map: thresholdMap(entry),
              interval: analogInterval,
              debounce: entry.debounce,
              initial: false,
            });
          } else {
            controller.add(id, {
              label: entry.name,
              read: () => grovepi.ultrasonicRead(pin),
              map: thresholdMap({ ...entry, below: true }),
              interval: analogInterval,
              debounce: entry.debounce,
              initial: false,
            });
          }
          later.push(handler);
        } else if (entry.kind === 'thermostat') {
          handler = await this.#setupThermostat(grovepi, controller, accessory, entry, id);
          later.push(handler);
        } else {
          handler = new SensorAccessory(this, accessory, entry, () => controller.get(id));
          controller.add(id, { label: entry.name, interval: entry.interval * 1000, ...this.#sensorReader(grovepi, entry) });
          later.push(handler);
        }
      } catch (error) {
        this.log.error(`${entry.name}: unable to set up port ${entry.port}: ${error.message}`);
        this.journal.write('error', `${entry.name} : impossible de préparer le port ${entry.port} : ${error.message}`);
        // Do not publish a new accessory without services; a cached one is kept as it is.
        if (created.includes(accessory)) {
          created.splice(created.indexOf(accessory), 1);
          this.cached.delete(accessory.UUID);
        }
        continue;
      }
      handler.id = id;
      handler.name = entry.name;
      handler.onStatusChange = () => this.#statusChanged(handler);
      this.handlers.push(handler);
      pages.push(handler);
    }

    await controller.init();
    for (const handler of later) {
      await (handler instanceof ThermostatAccessory ? handler.init(controller.get(`${handler.id}:temperature`)) : handler.init());
    }

    const byId = new Map(this.handlers.map((h) => [h.id, h]));
    controller.on('change', (id, value) => {
      const [kind, port, part] = id.split(':');
      const handler = byId.get(`${kind}:${port}`);
      if (part === 'temperature') {
        handler?.onReading(value);
      } else if (part === 'button') {
        this.journal.write('input', `${handler?.name} : bouton ${value ? 'appuyé' : 'relâché'}.`);
        if (value === true) {
          handler?.toggle();
        }
      } else {
        if (kind === 'input') {
          this.journal.write('input', `${handler?.name} : ${value ? 'actif' : 'inactif'}.`);
        }
        handler?.onChange(value);
      }
    });

    const counts = ['output', 'input', 'sensor', 'thermostat'].map((kind) => this.handlers.filter((h) => h.id?.startsWith(kind)).length);
    this.log.info(`GrovePi: ${counts[0]} output(s), ${counts[1]} input(s), ${counts[2]} sensor(s), ${counts[3]} thermostat(s).`);
  }

  async #setupThermostat(grovepi, controller, accessory, entry, id) {
    const { ports } = entry;
    const heater = digitalPin(ports.heater);
    await grovepi.pinMode(heater, 'output');
    const leds = [ports.ledOn, ports.ledOff].map((port) => (port ? digitalPin(port) : null));
    for (const pin of leds) {
      if (pin !== null) {
        await grovepi.pinMode(pin, 'output');
      }
    }
    const checked = { journal: this.journal, label: `${entry.name} (relais)` };
    const handler = new ThermostatAccessory(this, accessory, entry, {
      setHeater: (on) => writeChecked(grovepi, heater, on, checked),
      pulse: async () => {
        await writeChecked(grovepi, heater, true, checked);
        try {
          await GrovePiPlatform.sleep(entry.pulse * 1000);
        } finally {
          await writeChecked(grovepi, heater, false, checked);
        }
      },
      setLeds: async (on) => {
        if (leds[0] !== null) {
          await grovepi.digitalWrite(leds[0], on);
        }
        if (leds[1] !== null) {
          await grovepi.digitalWrite(leds[1], !on);
        }
      },
    });

    // After 3 failed readings in a row the temperature becomes unknown and the
    // thermostat stops heating, instead of trusting an old value.
    const { read } = this.#sensorReader(grovepi, { ...entry, type: entry.sensorType, port: ports.sensor });
    let failures = 0;
    controller.add(`${id}:temperature`, {
      label: `${entry.name} (temperature)`,
      interval: entry.interval * 1000,
      read: async () => {
        try {
          const value = await read();
          failures = 0;
          const reading = typeof value === 'number' ? { temperature: value } : value;
          return { ...reading, temperature: Math.round((reading.temperature + entry.temperatureOffset) * 10) / 10 };
        } catch (error) {
          if (++failures >= 3) {
            return null;
          }
          throw error;
        }
      },
    });

    if (ports.button) {
      const button = digitalPin(ports.button);
      await grovepi.pinMode(button, 'input');
      controller.add(`${id}:button`, {
        label: `${entry.name} (button)`,
        read: () => grovepi.digitalRead(button),
        debounce: 20,
        initial: false,
      });
    }
    return handler;
  }

  #sensorReader(grovepi, entry) {
    if (entry.type === 'light') {
      const channel = analogChannel(entry.port);
      return { read: async () => Math.round((await grovepi.analogRead(channel)) * entry.maxLux / 1023 * 10) / 10 };
    }
    if (entry.type === 'temperature') {
      const channel = analogChannel(entry.port);
      return { read: async () => thermistorToCelsius(await grovepi.analogRead(channel), entry.bValue) };
    }
    const pin = digitalPin(entry.port);
    return { read: () => grovepi.dht(pin, entry.type) };
  }

  async #setupLcd(entry, created, updated, pages) {
    const lcd = new RgbLcd(this.transport, { sleep: GrovePiPlatform.sleep });
    try {
      await lcd.init();
    } catch (error) {
      this.log.error(error.message);
      return;
    }
    const accessory = this.#accessoryFor(entry, 'lcd', 'I2C', created, updated);
    const display = new LcdAccessory(this, accessory, entry, lcd);
    display.setPages(pages);
    display.id = 'lcd:I2C';
    display.onStatusChange = () => this.matter?.sync(display);
    await display.init();
    this.display = display;
    if (entry.wake && this.controller) {
      const pin = digitalPin(entry.wake.port);
      const { grovepi } = this.controller;
      this.controller.add('lcd:wake', {
        label: `${entry.name} (ultrasonic ranger)`,
        read: () => grovepi.ultrasonicRead(pin),
        map: thresholdMap({ threshold: entry.wake.distance, hysteresis: 2, below: true }),
        // Often enough to catch a hand passing by.
        interval: 200,
        initial: false,
      });
      this.controller.on('change', (id, near) => {
        if (id === 'lcd:wake' && near) {
          display.wake();
        }
      });
      this.log.info(`LCD: lights up for ${entry.wake.duration} s when something comes closer than ${entry.wake.distance} cm to ${entry.wake.port}.`);
    }
    this.handlers.push(display);
    this.log.info(`LCD ready (backlight controller at 0x${lcd.rgbAddress.toString(16)}).`);
  }

  async shutdown() {
    this.journal.stop();
    this.handlers.forEach((handler) => handler.dispose());
    this.matter?.dispose();
    this.controller?.stop();
    await this.transport?.close?.();
    this.transport = null;
  }
}
