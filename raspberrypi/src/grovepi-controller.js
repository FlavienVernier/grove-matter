import { EventEmitter } from 'node:events';

/**
 * Polls everything that has to be read on the GrovePi and emits changes:
 *
 *   'change' (id, value)
 *
 * Each "reader" has its own interval: digital inputs are read often, analog
 * inputs and sensors less often. Readers run one after the other, because
 * the GrovePi handles one command at a time anyway.
 */
export class GrovePiController extends EventEmitter {
  #timer = null;
  #running = false;
  /** @type {Map<string, Reader>} */
  #readers = new Map();

  /**
   * @param {object} options
   * @param {import('./grovepi.js').GrovePi} options.grovepi
   * @param {number} options.pollInterval   ms between two reads of the digital inputs (the tick)
   * @param {{info: Function, warn: Function, error: Function, debug: Function}} options.log
   * @param {() => number} [options.now]    clock, for tests
   * @param {{write: Function}} [options.journal] event journal
   */
  constructor({ grovepi, pollInterval, log, now = () => Date.now(), journal = { write() {} } }) {
    super();
    this.journal = journal;
    this.grovepi = grovepi;
    this.pollInterval = pollInterval;
    this.log = log;
    this.now = now;
  }

  /**
   * Register a value to poll.
   *
   * @param {string} id
   * @param {object} options
   * @param {string} options.label          for log messages
   * @param {() => Promise<any>} options.read  reads the raw value
   * @param {(raw: any, previous: any) => any} [options.map]  raw value -> state (e.g. threshold)
   * @param {number} [options.interval]     ms, defaults to every tick
   * @param {number} [options.debounce]     ms a new state must last before it is reported
   * @param {any}    [options.initial]      state before the first successful read
   */
  add(id, { label, read, map = (raw) => raw, interval = 0, debounce = 0, initial = null }) {
    this.#readers.set(id, {
      id, label, read, map, interval, debounce,
      state: initial, pending: null, due: 0, failing: false,
    });
  }

  /** Current (debounced) state. */
  get(id) {
    return this.#readers.get(id)?.state ?? null;
  }

  /** Read everything once, without emitting. */
  async init() {
    for (const reader of this.#readers.values()) {
      try {
        reader.state = reader.map(await reader.read(), reader.state);
      } catch (error) {
        this.#fail(reader, error);
      }
      reader.due = this.now() + reader.interval;
    }
  }

  start() {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#schedule();
  }

  stop() {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  #schedule() {
    if (!this.#running) {
      return;
    }
    this.#timer = setTimeout(async () => {
      await this.poll();
      this.#schedule();
    }, this.pollInterval);
    this.#timer.unref?.();
  }

  #fail(reader, error) {
    if (!reader.failing) {
      this.log.error(`${reader.label}: unable to read: ${error.message}`);
      this.journal.write('sensor', `${reader.label} : lecture impossible : ${error.message}`);
      reader.failing = true;
    } else {
      this.log.debug(`${reader.label}: ${error.message}`);
    }
  }

  /** Read every reader that is due. Public for tests. */
  async poll({ force = false } = {}) {
    for (const reader of this.#readers.values()) {
      const now = this.now();
      if (!force && now < reader.due) {
        continue;
      }
      reader.due = now + reader.interval;
      let value;
      try {
        value = reader.map(await reader.read(), reader.state);
      } catch (error) {
        this.#fail(reader, error);
        continue;
      }
      if (reader.failing) {
        this.log.info(`${reader.label}: reading again.`);
        this.journal.write('sensor', `${reader.label} : lecture de nouveau possible.`);
        reader.failing = false;
      }
      this.#update(reader, value);
    }
  }

  #update(reader, value) {
    if (Object.is(value, reader.state) || JSON.stringify(value) === JSON.stringify(reader.state)) {
      reader.pending = null;
      return;
    }
    if (reader.debounce > 0) {
      const now = this.now();
      if (!reader.pending || JSON.stringify(reader.pending.value) !== JSON.stringify(value)) {
        reader.pending = { value, since: now };
        return;
      }
      if (now - reader.pending.since < reader.debounce) {
        return;
      }
    }
    reader.pending = null;
    reader.state = value;
    this.emit('change', reader.id, value);
  }
}

/**
 * Threshold with hysteresis: active above `threshold`, inactive again
 * below `threshold - hysteresis` (or the reverse when `below` is true).
 */
export function thresholdMap({ threshold, hysteresis, below = false }) {
  return (raw, previous) => {
    const active = previous === true;
    if (below) {
      // Ultrasonic ranger: 0 means nothing in range.
      if (raw === 0) {
        return false;
      }
      return active ? raw < threshold + hysteresis : raw < threshold;
    }
    return active ? raw > threshold - hysteresis : raw > threshold;
  };
}
