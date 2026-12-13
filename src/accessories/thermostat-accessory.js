/**
 * A heating thermostat built from Grove modules:
 *  - a temperature sensor (DHT or analog) gives the current temperature;
 *  - a relay heats while the temperature is too low;
 *  - an optional button switches the thermostat on and off;
 *  - two optional LEDs show whether it is on (ledOn) or off (ledOff).
 *
 * In Apple Home it is a thermostat with two modes, Off and Heat, and a
 * target temperature. Heating starts below `target - hysteresis` and stops
 * above `target + hysteresis`. Without a valid temperature the relay is
 * switched off, for safety.
 *
 * heaterMode "onoff": the relay stays closed while heating.
 * heaterMode "push": the relay presses the on/off push button of the
 * heater for `pulse` seconds. The heater state cannot be read back, so the
 * plugin remembers the state it assumes (kept across restarts), and a
 * "resync" switch in Apple Home inverts that assumed state when it no
 * longer matches the heater (someone pressed its button by hand...).
 */
export class ThermostatAccessory {
  /** Called after each change, set by the platform (LCD). */
  onStatusChange = () => {};
  heating = false;
  /** @type {{temperature: number, humidity?: number}|null} */
  reading = null;
  #busy = Promise.resolve();
  #resyncTimer = null;

  /**
   * @param {object} platform  the GrovePiPlatform (log, api)
   * @param {object} accessory PlatformAccessory
   * @param {object} entry     normalised thermostat config
   * @param {object} io
   * @param {(on: boolean) => Promise<void>} io.setHeater  closes (true) or opens the relay
   * @param {() => Promise<void>} io.pulse    push mode: closes the relay for `pulse` seconds
   * @param {(on: boolean) => Promise<void>} io.setLeds   true = thermostat on
   */
  constructor(platform, accessory, entry, io) {
    const { Service, Characteristic } = platform.api.hap;
    const C = Characteristic;
    this.platform = platform;
    this.log = platform.log;
    this.accessory = accessory;
    this.entry = entry;
    this.io = io;
    this.Characteristic = C;

    const saved = accessory.context.saved ?? {};
    this.on = saved.on === true;
    this.push = entry.heaterMode === 'push';
    // Push mode: the state the heater is assumed to be in.
    this.heating = this.push && saved.heating === true;
    this.target = Number.isFinite(saved.target)
      ? Math.min(entry.maxTemperature, Math.max(entry.minTemperature, saved.target))
      : entry.target;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Seeed / Dexter Industries')
      .setCharacteristic(C.Model, `GrovePi thermostat (${entry.sensorType})`)
      .setCharacteristic(C.SerialNumber, `${entry.ports.heater}-thermostat`);

    this.service = accessory.getService(Service.Thermostat) ?? accessory.addService(Service.Thermostat, entry.name);
    this.service.setCharacteristic(C.Name, entry.name);

    const { OFF, HEAT } = C.TargetHeatingCoolingState;
    this.service.getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({ validValues: [OFF, HEAT] })
      .onGet(() => (this.on ? HEAT : OFF))
      .onSet((value) => this.setOn(value === HEAT));
    this.service.getCharacteristic(C.CurrentHeatingCoolingState)
      .setProps({ validValues: [C.CurrentHeatingCoolingState.OFF, C.CurrentHeatingCoolingState.HEAT] })
      .onGet(() => this.#currentState());
    this.service.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: entry.minTemperature, maxValue: entry.maxTemperature, minStep: 0.5 })
      .onGet(() => this.target)
      .onSet((value) => this.setTarget(Number(value)));
    this.service.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 100 })
      .onGet(() => {
        if (!this.reading) {
          const { HapStatusError, HAPStatus } = platform.api.hap;
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return this.reading.temperature;
      });
    this.service.getCharacteristic(C.TemperatureDisplayUnits)
      .setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] })
      .onGet(() => C.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => {});
    if (entry.sensorType !== 'temperature') {
      this.service.getCharacteristic(C.CurrentRelativeHumidity)
        .onGet(() => this.reading?.humidity ?? 0);
    }

    const resync = accessory.getServiceById(Service.Switch, 'resync');
    if (this.push) {
      const resyncName = `${entry.name} resynchro`;
      this.resyncService = resync ?? accessory.addService(Service.Switch, resyncName, 'resync');
      this.resyncService.setCharacteristic(C.Name, resyncName);
      this.resyncService.getCharacteristic(C.On)
        .onGet(() => false)
        .onSet((value) => {
          if (value) {
            this.resync();
          }
        });
    } else if (resync) {
      accessory.removeService(resync);
    }
  }

  #currentState() {
    const S = this.Characteristic.CurrentHeatingCoolingState;
    return this.heating ? S.HEAT : S.OFF;
  }

  /** Run one change at a time, so the relay and the LEDs stay consistent. */
  #serial(task) {
    const result = this.#busy.then(task);
    this.#busy = result.catch(() => {});
    return result;
  }

  #save() {
    this.accessory.context.saved = { on: this.on, target: this.target, ...(this.push ? { heating: this.heating } : {}) };
  }

  async init(reading) {
    this.reading = reading ?? null;
    await this.#serial(async () => {
      await this.io.setLeds(this.on);
      if (this.push) {
        // Release the push button, without changing the assumed heater state.
        await this.io.setHeater(false);
        await this.#regulate();
      } else {
        await this.#regulate(true);
      }
    });
    this.#push();
  }

  #push() {
    const C = this.Characteristic;
    this.service.updateCharacteristic(C.TargetHeatingCoolingState,
      this.on ? C.TargetHeatingCoolingState.HEAT : C.TargetHeatingCoolingState.OFF);
    this.service.updateCharacteristic(C.CurrentHeatingCoolingState, this.#currentState());
    this.service.updateCharacteristic(C.TargetTemperature, this.target);
    if (this.reading) {
      this.service.updateCharacteristic(C.CurrentTemperature, this.reading.temperature);
      if (this.entry.sensorType !== 'temperature' && Number.isFinite(this.reading.humidity)) {
        this.service.updateCharacteristic(C.CurrentRelativeHumidity, this.reading.humidity);
      }
    }
    this.onStatusChange();
  }

  /** Decide whether to heat, and switch the relay if needed. */
  async #regulate(force = false) {
    let heating = this.heating;
    const temperature = this.reading?.temperature;
    if (!this.on || !Number.isFinite(temperature)) {
      heating = false;
    } else if (temperature < this.target - this.entry.hysteresis) {
      heating = true;
    } else if (temperature > this.target + this.entry.hysteresis) {
      heating = false;
    }
    if (heating === this.heating && (!force || this.push)) {
      return;
    }
    if (this.push) {
      await this.io.pulse();
    } else {
      await this.io.setHeater(heating);
    }
    if (heating !== this.heating) {
      this.log.info(`${this.entry.name}: heating ${heating ? 'on' : 'off'}`
        + `${Number.isFinite(temperature) ? ` (${temperature} °C, target ${this.target} °C)` : ''}`);
    }
    this.heating = heating;
    this.#save();
  }

  /**
   * Push mode: the heater is not in the state we assume. Invert the
   * assumed state without pressing its button, then regulate again
   * (which presses it if the heater must change).
   */
  resync() {
    clearTimeout(this.#resyncTimer);
    // The switch only acts as a button: it turns itself off.
    this.#resyncTimer = setTimeout(() => {
      this.resyncService?.updateCharacteristic(this.Characteristic.On, false);
    }, 1000);
    return this.#serial(async () => {
      this.heating = !this.heating;
      this.#save();
      this.log.warn(`${this.entry.name}: heater now assumed ${this.heating ? 'on' : 'off'} (resync).`);
      await this.#regulate();
    })
      .catch((error) => this.log.error(`${this.entry.name}: ${error.message}`))
      .finally(() => this.#push());
  }

  #failure(error) {
    this.log.error(`${this.entry.name}: ${error.message}`);
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Thermostat on (Heat mode) or off. */
  async setOn(on) {
    try {
      await this.#serial(async () => {
        this.on = on;
        this.#save();
        this.log.info(`${this.entry.name}: thermostat ${on ? 'on' : 'off'}`);
        await this.io.setLeds(on);
        await this.#regulate();
      });
    } catch (error) {
      throw this.#failure(error);
    } finally {
      this.#push();
    }
  }

  toggle() {
    return this.setOn(!this.on).catch(() => {});
  }

  async setTarget(target) {
    try {
      await this.#serial(async () => {
        this.target = target;
        this.#save();
        await this.#regulate();
      });
    } catch (error) {
      throw this.#failure(error);
    } finally {
      this.#push();
    }
  }

  /** New temperature reading, or null when the sensor stopped answering. */
  async onReading(reading) {
    this.reading = reading;
    if (!reading) {
      this.log.warn(`${this.entry.name}: no temperature, heating stopped for safety.`);
    }
    await this.#serial(() => this.#regulate()).catch((error) => this.log.error(`${this.entry.name}: ${error.message}`));
    this.#push();
  }

  /** Text for the LCD. */
  statusText(t) {
    const temperature = this.reading ? ` ${this.reading.temperature.toFixed(1)}°C` : '';
    const state = this.heating ? t.heating : this.on ? t.idle : t.stopped;
    return `${state}${temperature}`;
  }

  dispose() {
    clearTimeout(this.#resyncTimer);
  }
}
