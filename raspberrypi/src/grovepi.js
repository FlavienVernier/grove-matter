import { GROVEPI_ADDRESS } from './settings.js';
import { SerialQueue, sleep as realSleep } from './serial-queue.js';

/** GrovePi firmware commands (first byte of the 4-byte command block). */
export const CMD = Object.freeze({
  DIGITAL_READ: 1,
  DIGITAL_WRITE: 2,
  ANALOG_READ: 3,
  ANALOG_WRITE: 4,
  PIN_MODE: 5,
  ULTRASONIC_READ: 7,
  VERSION: 8,
  DHT_READ: 40,
});

const CMD_NAMES = Object.freeze(Object.fromEntries(Object.entries(CMD).map(([name, code]) => [code, name])));

/** "DIGITAL_WRITE D4 1" for the journal. */
function describe(cmd, pin, v1) {
  const name = CMD_NAMES[cmd] ?? `cmd ${cmd}`;
  if (cmd === CMD.VERSION) {
    return name;
  }
  if (cmd === CMD.ANALOG_READ) {
    return `${name} A${pin}`;
  }
  return cmd === CMD.DIGITAL_WRITE || cmd === CMD.ANALOG_WRITE || cmd === CMD.PIN_MODE
    ? `${name} D${pin} ${v1}` : `${name} D${pin}`;
}

/** A command slower than this is written to the journal (ms). */
const SLOW_COMMAND = 500;

const SILENT = Object.freeze({ write() {} });

/** Reply of firmware 1.4 while it has not processed the command yet. */
export const NOT_READY = 23;

export const DHT_TYPES = Object.freeze({ dht11: 0, dht22: 1, dht21: 2, am2301: 3 });

/** Wait before reading the answer, with firmware older than 1.4 (from the old grovepi.py). */
const LEGACY_DELAY = Object.freeze({ [CMD.DHT_READ]: 600, default: 100 });

export class GrovePiNotFoundError extends Error {
  constructor(address, cause) {
    super(
      `No GrovePi answering at I2C address 0x${address.toString(16).padStart(2, '0')}`
      + `${cause ? ` (${cause.message})` : ''}. `
      + 'Check that the board is seated correctly, that I2C is enabled, and run "i2cdetect -y 1": 04 must appear.',
      { cause },
    );
    this.name = 'GrovePiNotFoundError';
  }
}

/**
 * Driver for the GrovePi, GrovePi+ and GrovePi Zero (same firmware).
 *
 * A command is a 4-byte block [command, pin, value1, value2]. With firmware
 * 1.4 the board answers NOT_READY (23) until it has processed the command,
 * then [command, data...]. Older firmware has no such handshake: we wait a
 * fixed delay, as the official library did.
 */
export class GrovePi {
  /** @type {string|null} firmware version, set by init() */
  version = null;
  /** true for firmware older than 1.4 */
  legacy = false;

  /**
   * @param {{write(address: number, buf: Buffer): Promise<void>, read(address: number, length: number): Promise<Buffer>}} bus
   * @param {object} [options]
   * @param {number} [options.address]
   * @param {SerialQueue} [options.queue]
   * @param {(ms: number) => Promise<void>} [options.sleep]
   * @param {number} [options.timeout] ms to wait for an answer
   * @param {{write(category: string, message: string): void}} [options.journal] event journal
   */
  constructor(bus, {
    address = GROVEPI_ADDRESS, queue = new SerialQueue(), sleep = realSleep, timeout = 1500, journal = { write() {} },
  } = {}) {
    this.bus = bus;
    this.journal = journal;
    this.address = address;
    this.queue = queue;
    this.sleep = sleep;
    this.timeout = timeout;
  }

  /** Check the board is there and read its firmware version. */
  async init() {
    let reply;
    try {
      reply = await this.queue.run(async () => {
        await this.#write([CMD.VERSION, 0, 0, 0]);
        // Old firmware needs time; 1.4 answers NOT_READY until it is done.
        await this.sleep(100);
        return this.#poll(4, (rx) => rx[0] !== NOT_READY);
      });
    } catch (error) {
      throw new GrovePiNotFoundError(this.address, error);
    }
    const [, major, minor, patch] = reply;
    if (major === 0xff || major === undefined) {
      throw new GrovePiNotFoundError(this.address);
    }
    this.version = `${major}.${minor}.${patch}`;
    this.legacy = major < 1 || (major === 1 && minor < 4);
    return this.version;
  }

  async #write(block, journal = this.journal) {
    const buffer = Buffer.from(block.map((v) => v & 0xff));
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.bus.write(this.address, buffer);
        if (attempt > 1) {
          journal.write('i2c', `${describe(...block)} : envoyé à la tentative ${attempt}/3.`);
        }
        return;
      } catch (error) {
        lastError = error;
        journal.write('i2c', `${describe(...block)} : échec d'écriture I2C (tentative ${attempt}/3) : ${error.message}`);
        await this.sleep(3);
      }
    }
    throw lastError;
  }

  /** Read `length` bytes until `accept` is true or the timeout expires. */
  async #poll(length, accept) {
    const start = Date.now();
    let waited = 0;
    let lastError = null;
    for (;;) {
      try {
        const rx = await this.bus.read(this.address, length);
        if (accept(rx)) {
          return rx;
        }
        lastError = null;
      } catch (error) {
        lastError = error;
      }
      // Count both real time and the delays we asked for, so that a fake
      // sleep in tests still ends the loop.
      if (Date.now() - start > this.timeout || waited > this.timeout) {
        throw lastError ?? new Error('the GrovePi did not answer in time');
      }
      await this.sleep(5);
      waited += 5;
    }
  }

  /**
   * Send a command and return the `replyLength` data bytes of the answer
   * (without the command echo), or null for a command without answer.
   * `quiet` keeps it out of the journal, for a command repeated all the time.
   */
  command(cmd, pin = 0, v1 = 0, v2 = 0, replyLength = 0, { quiet = false } = {}) {
    const journal = quiet ? SILENT : this.journal;
    return this.queue.run(async () => {
      const start = Date.now();
      try {
        return await this.#command(cmd, pin, v1, v2, replyLength, journal);
      } catch (error) {
        journal.write('i2c', `${describe(cmd, pin, v1)} : commande en échec après ${Date.now() - start} ms : ${error.message}`);
        throw error;
      } finally {
        const elapsed = Date.now() - start;
        if (elapsed > SLOW_COMMAND && cmd !== CMD.DHT_READ) {
          journal.write('i2c', `${describe(cmd, pin, v1)} : réponse lente (${elapsed} ms).`);
        }
      }
    });
  }

  async #command(cmd, pin, v1, v2, replyLength, journal) {
    await this.#write([cmd, pin, v1, v2], journal);
    if (this.legacy) {
      await this.sleep(LEGACY_DELAY[cmd] ?? LEGACY_DELAY.default);
      if (replyLength === 0) {
        return null;
      }
      if (cmd === CMD.DIGITAL_READ) {
        // Old firmware answers the bare value.
        return this.bus.read(this.address, 1);
      }
      const rx = await this.bus.read(this.address, replyLength + 1);
      return rx.subarray(1);
    }
    await this.sleep(2);
    if (replyLength === 0) {
      // Wait until the command is processed: a command sent before that is dropped.
      await this.#poll(1, (rx) => rx[0] !== NOT_READY);
      return null;
    }
    const rx = await this.#poll(replyLength + 1, (r) => r[0] === cmd && r.length >= replyLength + 1);
    return rx.subarray(1);
  }

  /** @param {'input'|'output'} mode */
  async pinMode(pin, mode) {
    await this.command(CMD.PIN_MODE, pin, mode === 'output' ? 1 : 0);
  }

  async digitalRead(pin) {
    const [value] = await this.command(CMD.DIGITAL_READ, pin, 0, 0, 1);
    return value === 1;
  }

  async digitalWrite(pin, on, options) {
    await this.command(CMD.DIGITAL_WRITE, pin, on ? 1 : 0, 0, 0, options);
  }

  /** @returns {Promise<number>} 0..1023 */
  async analogRead(channel) {
    const [hi, lo] = await this.command(CMD.ANALOG_READ, channel, 0, 0, 2);
    const value = hi * 256 + lo;
    if (value > 1023) {
      throw new Error(`invalid analog reading ${value}`);
    }
    return value;
  }

  /** PWM on D3, D5 or D6. @param {number} value 0..255 */
  async analogWrite(pin, value) {
    await this.command(CMD.ANALOG_WRITE, pin, Math.max(0, Math.min(255, Math.round(value))));
  }

  /** Grove ultrasonic ranger. @returns {Promise<number>} distance in cm, 0 when nothing is in range */
  async ultrasonicRead(pin) {
    const [hi, lo] = await this.command(CMD.ULTRASONIC_READ, pin, 0, 0, 2);
    return hi * 256 + lo;
  }

  /**
   * DHT11/DHT22 temperature and humidity sensor.
   * @param {keyof DHT_TYPES} type
   * @returns {Promise<{temperature: number, humidity: number}>}
   */
  async dht(pin, type) {
    const data = await this.command(CMD.DHT_READ, pin, DHT_TYPES[type] ?? 0, 0, 8);
    const buffer = Buffer.from(data);
    const temperature = buffer.readFloatLE(0);
    const humidity = buffer.readFloatLE(4);
    if (!(temperature > -100 && temperature < 150 && humidity >= 0 && humidity <= 100)) {
      throw new Error('invalid DHT reading (sensor not connected, or read too often)');
    }
    return { temperature: Math.round(temperature * 10) / 10, humidity: Math.round(humidity * 10) / 10 };
  }
}
