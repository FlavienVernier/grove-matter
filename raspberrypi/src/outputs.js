import { digitalPin } from './settings.js';

/**
 * Write a digital output, then read it back from the GrovePi and write it
 * to the event journal. If the board does not report the level just
 * written, write it once more; throw if it still differs.
 *
 * The read-back proves that the GrovePi received the command and drives its
 * pin (so the relay coil is powered or not). It cannot see the relay
 * contact itself: a contact stuck closed or open reads back fine.
 *
 * @param {import('./grovepi.js').GrovePi} grovepi
 * @param {number} pin
 * @param {boolean} on
 * @param {object} [options]
 * @param {{write: Function}} [options.journal]
 * @param {string} [options.label] for the journal
 */
export async function writeChecked(grovepi, pin, on, { journal = { write() {} }, label = `D${pin}` } = {}) {
  const wanted = on ? 1 : 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await grovepi.digitalWrite(pin, on);
    const level = (await grovepi.digitalRead(pin)) ? 1 : 0;
    const ok = level === wanted;
    journal.write(ok ? 'relay' : 'error', `${label} : D${pin} <- ${wanted}, relu ${level}`
      + `${ok ? ' (ok)' : ' (DIFFÉRENT : la carte ne suit pas la commande)'}${attempt > 1 ? ', 2e essai' : ''}`);
    if (ok) {
      return;
    }
  }
  throw new Error(`D${pin} still reads ${on ? 0 : 1} after writing ${wanted} twice`);
}

/**
 * A digital output (relay, LED, buzzer...). The state is read back from the
 * board at start-up, so restarting Homebridge does not switch anything.
 */
export class DigitalOutput {
  on = false;

  /**
   * @param {object} grovepi
   * @param {string} port
   * @param {{journal?: {write: Function}, label?: string}} [options]
   */
  constructor(grovepi, port, { journal, label } = {}) {
    this.grovepi = grovepi;
    this.pin = digitalPin(port);
    this.journal = journal;
    this.label = label ?? port;
  }

  async init() {
    await this.grovepi.pinMode(this.pin, 'output');
    // On the ATmega, reading an output pin returns its current level.
    this.on = await this.grovepi.digitalRead(this.pin);
    this.journal?.write('relay', `${this.label} : D${this.pin} lu à ${this.on ? 1 : 0} au démarrage (laissé tel quel).`);
  }

  async set(on) {
    await writeChecked(this.grovepi, this.pin, on, { journal: this.journal, label: this.label });
    this.on = on;
  }
}

/**
 * A PWM output (dimmable LED) on D3, D5 or D6. The board cannot report the
 * duty cycle, so the last state is kept in the accessory cache instead.
 */
export class PwmOutput {
  /**
   * @param {object} grovepi
   * @param {string} port
   * @param {{on?: boolean, brightness?: number}} [saved] state saved before the restart
   */
  constructor(grovepi, port, saved = {}) {
    this.grovepi = grovepi;
    this.pin = digitalPin(port);
    this.on = saved.on === true;
    this.brightness = Number.isFinite(saved.brightness) && saved.brightness > 0 ? saved.brightness : 100;
  }

  async init() {
    await this.grovepi.pinMode(this.pin, 'output');
    await this.#apply(this.on, this.brightness);
  }

  #apply(on, brightness) {
    return this.grovepi.analogWrite(this.pin, on ? brightness * 255 / 100 : 0);
  }

  async set(on) {
    await this.#apply(on, this.brightness);
    this.on = on;
  }

  /** @param {number} brightness 0..100; 0 switches off but keeps the previous level for next time */
  async setBrightness(brightness) {
    if (brightness <= 0) {
      return this.set(false);
    }
    await this.#apply(this.on, brightness);
    this.brightness = brightness;
  }
}
