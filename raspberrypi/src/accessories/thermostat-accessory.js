/**
 * A heating thermostat built from Grove modules:
 *  - a temperature sensor (DHT or analog) gives the current temperature;
 *  - a relay heats while the temperature is too low;
 *  - an optional button switches the thermostat on and off;
 *  - two optional LEDs show whether it is on (ledOn) or off (ledOff), and
 *    blink during the minimum run time (ledOn) or rest time (ledOff).
 *
 * In Apple Home it is a thermostat with two modes, Off and Heat, and a
 * target temperature. Heating starts below `target - hysteresis` and stops
 * above `target + hysteresis`. Without a valid temperature the relay is
 * switched off, for safety.
 *
 * `temperatureOffset` corrects the sensor: it is already added to the
 * readings received here, so HomeKit, Matter, the LCD, the journal and the
 * regulation all use the corrected temperature.
 *
 * Minimum run and rest times (minOnTime / minOffTime, in minutes) protect
 * heaters with long start and stop cycles, such as pellet stoves: once
 * started, the heater is not stopped because of the temperature before
 * minOnTime, and once stopped it is not restarted before minOffTime.
 * Switching the thermostat off, or losing the temperature, still stops it
 * at once.
 *
 * heaterMode "onoff": the relay stays closed while heating.
 * heaterMode "push": the relay presses the on/off push button of the
 * heater for `pulse` seconds. The heater state cannot be read back, so the
 * plugin remembers the state it assumes (kept across restarts), and a
 * "resync" switch in Apple Home inverts that assumed state when it no
 * longer matches the heater (someone pressed its button by hand...). It
 * corrects the plugin, not the heater. When a heater believed off turns out
 * to be on while the thermostat is off, the thermostat goes to Heat, so that
 * switching it off stops the heater. Until then nothing is pressed, and
 * without an answer within RESYNC_WAIT_MS it goes back to Off: a resync made
 * by mistake must not let a later "off" light a heater that is really off.
 *
 * Blinking: ledOn blinks for minOnTime after a start, ledOff for minOffTime
 * after a stop, so a blinking LED means that the temperature cannot switch
 * the heater yet. The other LED keeps showing on/off meanwhile. The LEDs
 * never hold back or fail the relay.
 *
 * Everything is written to the event journal (requests, decisions and their
 * reasons, relay writes, temperatures). The "stove check" compares the
 * temperature `stoveCheck` minutes after a start (it must have risen by
 * `stoveRise`) or after a stop (it must no longer be rising), to tell a
 * heater that did not react from a program that did not ask.
 */

/** The LEDs blink 1 s on, 1 s off. */
export const BLINK_MS = 1000;
/** Heat mode set by a resync: back to Off after this time without any request. */
export const RESYNC_WAIT_MS = 10 * 60_000;

export class ThermostatAccessory {
  /** Called after each change, set by the platform (LCD). */
  onStatusChange = () => {};
  heating = false;
  /** @type {{temperature: number, humidity?: number}|null} */
  reading = null;
  #busy = Promise.resolve();
  #resyncTimer = null;
  #resyncWaitTimer = null;
  #waitTimer = null;
  #waitUntil = 0;
  #temperatureTimer = null;
  #checkTimer = null;
  /** Temperature check after a start or a stop: {heating, since, temperature, done} */
  #check = null;
  #ledTimer = null;
  /** Levels last sent to [ledOn, ledOff], null = unknown (to be written). */
  #ledLevels = [null, null];
  #blinkLit = true;
  #ledWriting = false;
  #ledFailed = false;
  #relayBusy = false;

  /**
   * @param {object} platform  the GrovePiPlatform (log, api)
   * @param {object} accessory PlatformAccessory
   * @param {object} entry     normalised thermostat config
   * @param {object} io
   * @param {(on: boolean) => Promise<void>} io.setHeater  closes (true) or opens the relay
   * @param {() => Promise<void>} io.pulse    push mode: closes the relay for `pulse` seconds
   * @param {Array<((lit: boolean, options: {quiet: boolean}) => Promise<void>)|null>} io.leds
   *   writes ledOn and ledOff, null when there is no such LED
   */
  constructor(platform, accessory, entry, io) {
    const { Service, Characteristic } = platform.api.hap;
    const C = Characteristic;
    this.platform = platform;
    this.log = platform.log;
    this.journal = platform.journal;
    this.temperatureInterval = (platform.config?.journal?.temperatureInterval ?? 5) * 60_000;
    this.accessory = accessory;
    this.entry = entry;
    this.io = io;
    this.Characteristic = C;

    const saved = accessory.context.saved ?? {};
    this.on = saved.on === true;
    this.push = entry.heaterMode === 'push';
    // Push mode: the state the heater is assumed to be in.
    this.heating = this.push && saved.heating === true;
    // Resynced while the thermostat was off: no press until the next request.
    this.resynced = this.push && saved.resynced === true;
    if (this.resynced) {
      this.on = false; // restarted while waiting for that request
    }
    // When the heater last started or stopped (ms since epoch, 0 = unknown).
    this.since = Number.isFinite(saved.since) && saved.since <= Date.now() ? saved.since : 0;
    this.target = Number.isFinite(saved.target)
      ? Math.min(entry.maxTemperature, Math.max(entry.minTemperature, saved.target))
      : entry.target;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Seeed / Dexter Industries')
      .setCharacteristic(C.Model, `GrovePi thermostat (${entry.sensorType})`)
      .setCharacteristic(C.SerialNumber, `${entry.ports.heater}-thermostat`);

    this.service = accessory.getService(Service.Thermostat) ?? accessory.addService(Service.Thermostat, entry.name);
    this.service.setCharacteristic(C.Name, entry.name);
    // Without a primary service, Apple Home chooses by itself which service
    // the tile shows, and may show the resync switch instead.
    this.service.setPrimaryService(true);

    const { OFF, HEAT } = C.TargetHeatingCoolingState;
    this.service.getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({ validValues: [OFF, HEAT] })
      .onGet(() => (this.on ? HEAT : OFF))
      .onSet((value) => this.setOn(value === HEAT, 'HomeKit'));
    this.service.getCharacteristic(C.CurrentHeatingCoolingState)
      .setProps({ validValues: [C.CurrentHeatingCoolingState.OFF, C.CurrentHeatingCoolingState.HEAT] })
      .onGet(() => this.#currentState());
    this.service.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: entry.minTemperature, maxValue: entry.maxTemperature, minStep: 0.5 })
      .onGet(() => this.target)
      .onSet((value) => this.setTarget(Number(value), 'HomeKit'));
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
      // Apple Home ignores Name and shows the name of the accessory, so the
      // switch looks like the heater's own. Only set once: it can be renamed there.
      if (!this.resyncService.testCharacteristic(C.ConfiguredName)) {
        this.resyncService.addOptionalCharacteristic(C.ConfiguredName);
        this.resyncService.setCharacteristic(C.ConfiguredName, resyncName);
      }
      this.resyncService.getCharacteristic(C.On)
        .onGet(() => false)
        .onSet((value) => {
          if (value) {
            this.resync('HomeKit');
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
    this.accessory.context.saved = { on: this.on, target: this.target, since: this.since, ...(this.push ? { heating: this.heating, resynced: this.resynced } : {}) };
  }

  /** "Poêle : 19.5 °C, consigne 20 °C ±0.5, thermostat marche, chauffe oui" */
  #state() {
    const temperature = Number.isFinite(this.reading?.temperature) ? `${this.reading.temperature} °C` : 'température inconnue';
    return `${temperature}, consigne ${this.target} °C ±${this.entry.hysteresis}, thermostat ${this.on ? 'marche' : 'arrêt'}, `
      + `chauffe ${this.heating ? 'oui' : 'non'}${this.push ? ' (supposé)' : ''}`;
  }

  #journal(category, message) {
    this.journal.write(category, `${this.entry.name} : ${message}`);
  }

  async init(reading) {
    this.reading = reading ?? null;
    const offset = this.entry.temperatureOffset;
    this.#journal('start', `état restauré : ${this.#state()}, mode ${this.push ? `bouton poussoir (appui ${this.entry.pulse} s)` : 'marche/arrêt'}, `
      + `${offset ? `correction du capteur ${offset > 0 ? '+' : ''}${offset} °C, ` : ''}`
      + `dernier changement ${this.since ? new Date(this.since).toLocaleString('fr-FR') : 'inconnu'}.`);
    await this.#serial(async () => {
      await this.#showLeds({ force: true });
      if (this.push) {
        // Release the push button, without changing the assumed heater state.
        await this.io.setHeater(false);
        await this.#regulate();
      } else {
        await this.#regulate(true);
      }
    });
    this.#push();
    if (this.journal.enabled && this.temperatureInterval > 0) {
      this.#logTemperature();
      this.#temperatureTimer = setInterval(() => this.#logTemperature(), this.temperatureInterval);
      this.#temperatureTimer.unref?.();
    }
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
    if (this.resynced) {
      return;
    }
    let heating = this.heating;
    let reason;
    const temperature = this.reading?.temperature;
    const { hysteresis } = this.entry;
    const mustStop = !this.on || !Number.isFinite(temperature);
    if (!this.on) {
      heating = false;
      reason = 'thermostat à l\'arrêt';
    } else if (!Number.isFinite(temperature)) {
      heating = false;
      reason = 'température inconnue (sécurité)';
    } else if (temperature < this.target - hysteresis) {
      heating = true;
      reason = `${temperature} °C < ${this.target - hysteresis} °C (consigne - hystérésis)`;
    } else if (temperature > this.target + hysteresis) {
      heating = false;
      reason = `${temperature} °C > ${this.target + hysteresis} °C (consigne + hystérésis)`;
    } else {
      reason = `${temperature} °C dans la plage ${this.target - hysteresis}..${this.target + hysteresis} °C`;
    }
    if (heating !== this.heating && !mustStop) {
      const minutes = this.heating ? this.entry.minOnTime : this.entry.minOffTime;
      const until = this.since + minutes * 60_000;
      if (Date.now() < until) {
        this.#waitFor(until, heating, reason);
        heating = this.heating;
      }
    }
    if (heating === this.heating && (!force || this.push)) {
      return;
    }
    const change = heating !== this.heating;
    if (change) {
      this.#journal('decision', `${heating ? 'DÉMARRER' : 'ARRÊTER'} le chauffage : ${reason}.`);
    } else {
      this.#journal('decision', `relais remis à ${heating ? 'marche' : 'arrêt'} au démarrage : ${reason}.`);
    }
    this.#relayBusy = true;
    try {
      if (this.push) {
        this.#journal('relay', `appui de ${this.entry.pulse} s sur le bouton du chauffage ${heating ? 'pour le démarrer' : 'pour l\'arrêter'}.`);
        await this.io.pulse();
      } else {
        await this.io.setHeater(heating);
      }
    } finally {
      this.#relayBusy = false;
    }
    if (change) {
      this.log.info(`${this.entry.name}: heating ${heating ? 'on' : 'off'}`
        + `${Number.isFinite(temperature) ? ` (${temperature} °C, target ${this.target} °C)` : ''}`);
      this.since = Date.now();
      this.#startCheck(heating, temperature);
    }
    this.heating = heating;
    this.#save();
    if (change) {
      this.#blinkLit = true;
      await this.#showLeds();
    }
  }

  /** Index of the LED that must blink now (0 = ledOn: minimum run time, 1 = ledOff: minimum rest time), or -1. */
  #blinkingLed() {
    const minutes = this.heating ? this.entry.minOnTime : this.entry.minOffTime;
    const active = this.since > 0 && Date.now() < this.since + minutes * 60_000;
    const index = this.heating ? 0 : 1;
    return active && this.io.leds[index] ? index : -1;
  }

  /**
   * Write the LEDs whose level must change. Never throws: a failed write is
   * tried again at the next tick, and must not prevent the relay from working.
   * `force` writes both, even when they should already be right.
   */
  async #showLeds({ force = false, quiet = false } = {}) {
    const blinking = this.#blinkingLed();
    const levels = [this.on, !this.on];
    if (blinking >= 0) {
      levels[blinking] = this.#blinkLit;
    }
    let failure = null;
    this.#ledWriting = true;
    for (const [i, write] of this.io.leds.entries()) {
      if (write && (force || this.#ledLevels[i] !== levels[i])) {
        this.#ledLevels[i] = levels[i];
        try {
          await write(levels[i], { quiet });
        } catch (error) {
          this.#ledLevels[i] = null;
          failure = error;
        }
      }
    }
    this.#ledWriting = false;
    if (failure && !this.#ledFailed) {
      this.log.warn(`${this.entry.name}: unable to write the LEDs (${failure.message}), trying again every second.`);
    }
    this.#ledFailed = failure !== null;
    if (blinking >= 0 || failure) {
      this.#ledTimer ??= setInterval(() => this.#ledTick(), BLINK_MS);
      this.#ledTimer.unref?.();
    } else {
      clearInterval(this.#ledTimer);
      this.#ledTimer = null;
    }
  }

  /** Every second while a LED blinks. Leaves the I²C bus to the relay while it is being switched. */
  #ledTick() {
    if (this.#relayBusy || this.#ledWriting) {
      return;
    }
    this.#blinkLit = !this.#blinkLit;
    this.#showLeds({ quiet: true });
  }

  #startCheck(heating, temperature) {
    clearTimeout(this.#checkTimer);
    this.#check = null;
    if (!Number.isFinite(temperature) || this.entry.stoveCheck <= 0) {
      return;
    }
    this.#check = { heating, since: this.since, temperature, done: false };
    // A timer, not the readings: a temperature that does not move sends no reading.
    this.#checkTimer = setTimeout(() => this.#stoveCheck(), this.entry.stoveCheck * 60_000);
    this.#checkTimer.unref?.();
  }

  /**
   * After a start the temperature must rise; after a stop it must stop
   * rising. Otherwise the heater did not follow the command (relay contact,
   * button press not taken, heater fault...), which goes to the journal.
   */
  #stoveCheck() {
    const check = this.#check;
    const temperature = this.reading?.temperature;
    if (!check || check.done || check.heating !== this.heating) {
      return;
    }
    check.done = true;
    const minutes = (Date.now() - check.since) / 60_000;
    if (!Number.isFinite(temperature)) {
      this.#journal('check', `contrôle impossible ${Math.round(minutes)} min après le ${check.heating ? 'démarrage' : 'arrêt'} : température inconnue.`);
      return;
    }
    const delta = Math.round((temperature - check.temperature) * 10) / 10;
    const elapsed = Math.round(minutes);
    const signed = `${delta >= 0 ? '+' : ''}${delta} °C`;
    if (check.heating) {
      if (delta >= this.entry.stoveRise) {
        this.#journal('check', `${signed} en ${elapsed} min depuis le démarrage : le chauffage a bien démarré.`);
      } else {
        const message = `seulement ${signed} en ${elapsed} min depuis le démarrage (${check.temperature} -> ${temperature} °C) : `
          + 'le chauffage ne semble pas avoir démarré. Le programme a bien envoyé la commande (voir les lignes RELAIS) : '
          + 'vérifier le relais (contact) et le poêle (allumage, granulés, erreur affichée).';
        this.#journal('warning', message);
        this.log.warn(`${this.entry.name}: temperature did not rise ${elapsed} min after starting the heater (${signed}).`);
      }
    } else if (delta >= this.entry.stoveRise) {
      const message = `${signed} en ${elapsed} min depuis l'arrêt (${check.temperature} -> ${temperature} °C) : `
        + 'la température monte encore, le chauffage tourne peut-être toujours. Le programme a bien envoyé la commande '
        + '(voir les lignes RELAIS) : vérifier le relais (contact collé ?) et le poêle.';
      this.#journal('warning', message);
      this.log.warn(`${this.entry.name}: temperature still rising ${elapsed} min after stopping the heater (${signed}).`);
    } else {
      this.#journal('check', `${signed} en ${elapsed} min depuis l'arrêt : le chauffage s'est bien arrêté.`);
    }
  }

  /** Regulate again once the minimum run or rest time is over. */
  #waitFor(until, wanted, reason) {
    if (this.#waitTimer && this.#waitUntil === until) {
      return;
    }
    clearTimeout(this.#waitTimer);
    this.#waitUntil = until;
    const minutes = Math.ceil((until - Date.now()) / 60_000);
    this.log.info(`${this.entry.name}: heater will ${wanted ? 'start' : 'stop'} in ${minutes} min at the latest `
      + `(minimum ${this.heating ? 'run' : 'rest'} time).`);
    this.#journal('decision', `${wanted ? 'démarrage' : 'arrêt'} voulu (${reason}) mais différé de ${minutes} min : `
      + `durée minimale de ${this.heating ? 'marche' : 'repos'} (${this.heating ? this.entry.minOnTime : this.entry.minOffTime} min).`);
    this.#waitTimer = setTimeout(() => {
      this.#waitTimer = null;
      this.#journal('decision', 'fin de la durée minimale, nouvelle décision.');
      this.#serial(() => this.#regulate())
        .catch((error) => this.#error(error))
        .finally(() => this.#push());
    }, until - Date.now());
    this.#waitTimer.unref?.();
  }

  /**
   * Push mode: the heater is not in the state we assume. Invert the
   * assumed state without pressing its button. If the thermostat is off and
   * the heater now assumed on, the thermostat goes to Heat and waits for a
   * request (see the top of this file). If the thermostat was already on, it
   * goes on regulating from the corrected state.
   */
  resync(source = 'programme') {
    clearTimeout(this.#resyncTimer);
    // The switch only acts as a button: it turns itself off.
    this.#resyncTimer = setTimeout(() => {
      this.resyncService?.updateCharacteristic(this.Characteristic.On, false);
    }, 1000);
    return this.#serial(async () => {
      this.heating = !this.heating;
      const wasOff = !this.on || this.resynced;
      // Also undoes a previous resync: assumed off again, thermostat off.
      this.resynced = wasOff && this.heating;
      this.on = !wasOff || this.heating;
      clearTimeout(this.#resyncWaitTimer);
      if (this.resynced) {
        this.#resyncWaitTimer = setTimeout(() => this.#resyncExpired(), RESYNC_WAIT_MS);
        this.#resyncWaitTimer.unref?.();
      }
      // We do not know when the heater really changed: no minimum time applies.
      this.since = 0;
      this.#check = null;
      clearTimeout(this.#checkTimer);
      this.#save();
      this.#journal('request', `resynchro (${source}) : le chauffage ne correspondait pas à l'état supposé, `
        + `il est maintenant supposé ${this.heating ? 'en marche' : 'à l\'arrêt'}.`
        + `${this.resynced ? ' Thermostat passé sur MARCHE, sans appui : le mettre sur ARRÊT dans les '
          + `${RESYNC_WAIT_MS / 60_000} min arrête le chauffage.` : ''}`);
      this.log.warn(`${this.entry.name}: heater now assumed ${this.heating ? 'on' : 'off'} (resync).`);
      await this.#showLeds();
      await this.#regulate();
    })
      .catch((error) => this.#error(error))
      .finally(() => this.#push());
  }

  /** No request since the resync: the thermostat goes back to Off, without a press. */
  #resyncExpired() {
    this.#serial(async () => {
      if (!this.resynced || !this.on) {
        return;
      }
      this.on = false;
      this.#save();
      this.#journal('decision', `resynchro sans suite depuis ${RESYNC_WAIT_MS / 60_000} min : thermostat remis à l'arrêt, sans appui.`);
      await this.#showLeds();
    })
      .catch((error) => this.#error(error))
      .finally(() => this.#push());
  }

  #error(error) {
    this.log.error(`${this.entry.name}: ${error.message}`);
    this.#journal('error', `${error.message} (état : ${this.#state()}).`);
  }

  #failure(error) {
    this.#error(error);
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Thermostat on (Heat mode) or off. */
  async setOn(on, source = 'programme') {
    try {
      await this.#serial(async () => {
        this.#journal('request', `thermostat ${on ? 'MARCHE' : 'ARRÊT'} demandé (${source}).`);
        if (on || this.on) {
          this.resynced = false; // "off" again while already off presses nothing
        }
        this.on = on;
        this.#save();
        this.log.info(`${this.entry.name}: thermostat ${on ? 'on' : 'off'}`);
        await this.#showLeds({ force: true });
        await this.#regulate();
      });
    } catch (error) {
      throw this.#failure(error);
    } finally {
      this.#push();
    }
  }

  toggle() {
    return this.setOn(!this.on, 'bouton').catch(() => {});
  }

  async setTarget(target, source = 'programme') {
    try {
      await this.#serial(async () => {
        this.#journal('request', `consigne ${this.target} -> ${target} °C (${source}).`);
        this.target = target;
        if (this.on) {
          this.resynced = false;
        }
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
    const lost = !reading && this.reading;
    const back = reading && !this.reading;
    this.reading = reading;
    if (!reading) {
      this.log.warn(`${this.entry.name}: no temperature, heating stopped for safety.`);
      if (lost) {
        this.#journal('sensor', 'plus de température (3 lectures en échec) : chauffage arrêté par sécurité.');
      }
    } else if (back) {
      this.#journal('sensor', `température de nouveau disponible : ${reading.temperature} °C.`);
    }
    await this.#serial(() => this.#regulate()).catch((error) => this.#error(error));
    this.#push();
  }

  /** The temperature and state, every `journal.temperatureInterval` minutes. */
  #logTemperature() {
    const humidity = Number.isFinite(this.reading?.humidity) ? `, humidité ${this.reading.humidity} %` : '';
    this.#journal('temperature', `${this.#state()}${humidity}.`);
  }

  /** Text for the LCD. */
  statusText(t) {
    const temperature = this.reading ? ` ${this.reading.temperature.toFixed(1)}°C` : '';
    const state = this.heating ? t.heating : this.on ? t.idle : t.stopped;
    return `${state}${temperature}`;
  }

  dispose() {
    clearTimeout(this.#resyncTimer);
    clearTimeout(this.#resyncWaitTimer);
    clearTimeout(this.#waitTimer);
    clearTimeout(this.#checkTimer);
    clearInterval(this.#temperatureTimer);
    clearInterval(this.#ledTimer);
  }
}
