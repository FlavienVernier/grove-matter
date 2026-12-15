import { digitalPin } from './settings.js';

/**
 * A digital output (relay, LED, buzzer...). The state is read back from the
 * board at start-up, so restarting Homebridge does not switch anything.
 */
export class DigitalOutput {
  on = false;

  constructor(grovepi, port) {
    this.grovepi = grovepi;
    this.pin = digitalPin(port);
  }

  async init() {
    await this.grovepi.pinMode(this.pin, 'output');
    // On the ATmega, reading an output pin returns its current level.
    this.on = await this.grovepi.digitalRead(this.pin);
  }

  async set(on) {
    await this.grovepi.digitalWrite(this.pin, on);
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
