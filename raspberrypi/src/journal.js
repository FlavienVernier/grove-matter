import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Event journal: one line per event, in a plain text file kept beside the
 * Homebridge config (grovepi-events.log by default).
 *
 * It records what is needed to find out, after the fact, why the heater did
 * not start or stop: the requests (Apple Home, Matter, button, timers), the
 * thermostat decisions and their reasons, every relay write with its
 * read-back, I²C errors and retries, the temperature readings, and the
 * start-ups and shutdowns of the plugin.
 *
 * Lines are written synchronously, so that the last events are on disk even
 * after a crash or a power cut. The file is rotated when it grows past
 * `maxSize` bytes; `files` old files are kept (.1 is the most recent).
 *
 * Line format:
 *   2026-12-20 13:45:12.345 +01:00 RELAIS    Poêle: D4 -> 1, relu 1 (ok)
 */

export const CATEGORIES = Object.freeze({
  start: 'DEMARRAGE',
  stop: 'ARRET',
  config: 'CONFIG',
  board: 'CARTE',
  i2c: 'I2C',
  request: 'DEMANDE',
  decision: 'DECISION',
  relay: 'RELAIS',
  temperature: 'TEMP',
  sensor: 'CAPTEUR',
  input: 'ENTREE',
  check: 'CONTROLE',
  warning: 'ALERTE',
  error: 'ERREUR',
});

const pad = (n, size = 2) => String(n).padStart(size, '0');

/** Local time with its UTC offset, so that summer/winter time is never ambiguous. */
export function formatTime(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)} `
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Does nothing: used when the journal is disabled. */
export class NullJournal {
  enabled = false;
  file = null;
  write() {}
  start() {}
  stop() {}
}

export class EventJournal {
  enabled = true;
  #size = 0;
  #broken = false;

  /**
   * @param {object} options
   * @param {string} options.file      path of the journal
   * @param {number} [options.maxSize] bytes before rotation
   * @param {number} [options.files]   rotated files kept
   * @param {{warn: Function}} [options.log] Homebridge log, for write errors
   * @param {() => Date} [options.now]
   */
  constructor({ file, maxSize = 5 * 1024 * 1024, files = 5, log, now = () => new Date() }) {
    this.file = file;
    this.maxSize = maxSize;
    this.files = files;
    this.log = log;
    this.now = now;
    this.marker = `${file}.running`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.#size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    } catch (error) {
      this.#fail(error);
    }
  }

  #fail(error) {
    if (!this.#broken) {
      this.#broken = true;
      this.log?.warn(`Event journal: unable to write ${this.file} (${error.message}); journal disabled.`);
    }
  }

  #rotate() {
    for (let i = this.files - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`;
      if (fs.existsSync(from)) {
        fs.renameSync(from, `${this.file}.${i + 1}`);
      }
    }
    if (this.files > 0) {
      fs.renameSync(this.file, `${this.file}.1`);
    } else {
      fs.unlinkSync(this.file);
    }
    this.#size = 0;
  }

  /**
   * @param {keyof CATEGORIES} category
   * @param {string} message
   */
  write(category, message) {
    if (this.#broken) {
      return;
    }
    const label = (CATEGORIES[category] ?? String(category).toUpperCase()).padEnd(9);
    const line = `${formatTime(this.now())} ${label} ${message}\n`;
    try {
      if (this.#size > 0 && this.#size + line.length > this.maxSize) {
        this.#rotate();
      }
      fs.appendFileSync(this.file, line);
      this.#size += Buffer.byteLength(line);
    } catch (error) {
      this.#fail(error);
    }
  }

  /**
   * First line of a run. Says whether the previous run ended cleanly, and
   * how long the system has been up (a short uptime after an abrupt end
   * points to a power cut or a reboot of the Raspberry Pi).
   */
  start(details) {
    let previous = null;
    try {
      previous = fs.existsSync(this.marker) ? fs.readFileSync(this.marker, 'utf8').trim() : null;
      fs.writeFileSync(this.marker, `${process.pid} ${formatTime(this.now())}\n`);
    } catch (error) {
      this.#fail(error);
    }
    const uptime = Math.round(os.uptime() / 60);
    this.write('start', `Plugin démarré (${details}), pid ${process.pid}, système démarré depuis ${uptime} min.`);
    if (previous) {
      this.write('warning', `L'exécution précédente (pid/début : ${previous}) ne s'est pas arrêtée proprement `
        + '(plantage, coupure de courant, redémarrage brutal ou arrêt forcé). '
        + 'Les dernières lignes avant ce démarrage sont les derniers événements enregistrés.');
    }
  }

  /** Last line of a clean run. */
  stop(reason = 'arrêt de Homebridge') {
    this.write('stop', `Plugin arrêté proprement (${reason}).`);
    try {
      fs.rmSync(this.marker, { force: true });
    } catch (error) {
      this.#fail(error);
    }
  }
}

/**
 * Build the journal described by the normalised config.
 * @param {object} config  normalised `journal` section
 * @param {object} api     Homebridge API (for the storage path)
 * @param {object} log
 */
export function createJournal(config, api, log) {
  if (!config.enabled) {
    return new NullJournal();
  }
  let file = config.path;
  if (!file) {
    const storage = api.user?.storagePath?.();
    if (!storage) {
      log.warn('Event journal: no storage path known, set "journal.path" to enable it.');
      return new NullJournal();
    }
    file = path.join(storage, 'grovepi-events.log');
  }
  return new EventJournal({ file, maxSize: config.maxSize * 1024 * 1024, files: config.files, log });
}
