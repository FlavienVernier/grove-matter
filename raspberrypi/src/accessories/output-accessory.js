import { PwmOutput } from '../outputs.js';

/**
 * A GrovePi output (relay, LED, buzzer...) exposed as a switch, outlet,
 * light bulb or fan, or a PWM output exposed as a dimmable light.
 * Optional auto-off turns it into a pulse (gate opener, door strike, bell...).
 */
export class OutputAccessory {
  #timer = null;
  /** Called after each change, set by the platform (LCD). */
  onStatusChange = () => {};

  /**
   * @param {object} platform  the GrovePiPlatform (log, api)
   * @param {object} accessory PlatformAccessory
   * @param {object} entry     normalised output config
   * @param {import('../outputs.js').DigitalOutput|PwmOutput} output
   */
  constructor(platform, accessory, entry, output) {
    const { Service, Characteristic } = platform.api.hap;
    this.platform = platform;
    this.log = platform.log;
    this.journal = platform.journal;
    this.accessory = accessory;
    this.entry = entry;
    this.output = output;
    this.Characteristic = Characteristic;

    const types = {
      switch: Service.Switch,
      outlet: Service.Outlet,
      lightbulb: Service.Lightbulb,
      fan: Service.Fan,
      dimmer: Service.Lightbulb,
    };
    const ServiceType = types[entry.type];

    // The type may have changed since the accessory was cached.
    for (const OtherService of new Set(Object.values(types))) {
      const stale = OtherService !== ServiceType && accessory.getService(OtherService);
      if (stale) {
        accessory.removeService(stale);
      }
    }

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Seeed / Dexter Industries')
      .setCharacteristic(Characteristic.Model, `GrovePi output (${entry.type})`)
      .setCharacteristic(Characteristic.SerialNumber, `${entry.port}-out`);

    this.service = accessory.getService(ServiceType) ?? accessory.addService(ServiceType, entry.name);
    this.service.setCharacteristic(Characteristic.Name, entry.name);
    this.service.getCharacteristic(Characteristic.On)
      .onGet(() => this.output.on)
      .onSet((value) => this.set(Boolean(value), 'HomeKit'));

    if (output instanceof PwmOutput) {
      this.service.getCharacteristic(Characteristic.Brightness)
        .onGet(() => this.output.brightness)
        .onSet((value) => this.setBrightness(Number(value), 'HomeKit'));
    } else if (this.service.testCharacteristic(Characteristic.Brightness)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(Characteristic.Brightness));
    }
  }

  /** Called once the output is ready. */
  async init() {
    // An auto-off timer does not survive a restart: switch the output off.
    if (this.entry.autoOff > 0 && this.output.on) {
      this.log.info(`${this.entry.name}: was left on, switching it off (auto-off).`);
      await this.set(false, 'auto-off au démarrage').catch(() => {});
    }
    this.service.updateCharacteristic(this.Characteristic.On, this.output.on);
    if (this.output instanceof PwmOutput) {
      this.service.updateCharacteristic(this.Characteristic.Brightness, this.output.brightness);
    }
  }

  #failure(action, error) {
    this.log.error(`${this.entry.name}: unable to ${action}: ${error.message}`);
    this.journal.write('error', `${this.entry.name} : échec (${action}) : ${error.message}`);
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  #save() {
    if (this.output instanceof PwmOutput) {
      this.accessory.context.saved = { on: this.output.on, brightness: this.output.brightness };
    }
  }

  /** @param {string} [source] who asked, for the journal */
  async set(on, source = 'programme') {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.journal.write('request', `${this.entry.name} : ${on ? 'marche' : 'arrêt'} demandé (${source}).`);
    try {
      await this.output.set(on);
    } catch (error) {
      throw this.#failure(`switch ${on ? 'on' : 'off'}`, error);
    }
    this.log.info(`${this.entry.name}: ${on ? 'on' : 'off'}`);
    // Also needed when the change came from Matter.
    this.service.updateCharacteristic(this.Characteristic.On, on);
    this.#save();
    this.onStatusChange();

    if (on && this.entry.autoOff > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.set(false, `auto-off après ${this.entry.autoOff} s`)
          .then(() => this.service.updateCharacteristic(this.Characteristic.On, false))
          .catch(() => {});
      }, this.entry.autoOff * 1000);
    }
  }

  async setBrightness(brightness, source = 'programme') {
    this.journal.write('request', `${this.entry.name} : luminosité ${brightness} % demandée (${source}).`);
    try {
      await this.output.setBrightness(brightness);
    } catch (error) {
      throw this.#failure('set the brightness', error);
    }
    this.log.info(`${this.entry.name}: brightness ${brightness} %`);
    if (brightness <= 0) {
      this.service.updateCharacteristic(this.Characteristic.On, false);
    } else {
      this.service.updateCharacteristic(this.Characteristic.Brightness, brightness);
    }
    this.#save();
    this.onStatusChange();
  }

  /** Text for the LCD. */
  statusText(t) {
    if (!this.output.on) {
      return t.off;
    }
    return this.output instanceof PwmOutput ? `${t.on} ${Math.round(this.output.brightness)}%` : t.on;
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }
}
