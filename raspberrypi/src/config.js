import { DHT_TYPES } from './grovepi.js';
import { MODELS } from './settings.js';

export const OUTPUT_TYPES = Object.freeze(['switch', 'outlet', 'lightbulb', 'fan', 'dimmer']);
export const INPUT_TYPES = Object.freeze(['contact', 'motion', 'occupancy', 'leak', 'button']);
export const INPUT_SOURCES = Object.freeze(['digital', 'analog', 'ultrasonic']);
export const SENSOR_TYPES = Object.freeze([...Object.keys(DHT_TYPES), 'temperature', 'light']);
export const LANGUAGES = Object.freeze(['fr', 'en']);
export const HEATER_MODES = Object.freeze(['onoff', 'push']);
export const THERMOSTAT_SENSORS = Object.freeze([...Object.keys(DHT_TYPES), 'temperature']);

export const DEFAULTS = Object.freeze({
  model: 'grovepi+',
  i2cBus: 1,
  pollInterval: 100,
  analogInterval: 1000,
  debounce: 20,
  analogThreshold: 512,
  analogHysteresis: 20,
  ultrasonicThreshold: 50,
  ultrasonicHysteresis: 5,
  sensorInterval: 30,
  thermistorB: 4250,
  maxLux: 1000,
  lcdRotate: 5,
  thermostatHysteresis: 0.5,
  temperatureOffset: 0,
  startDuration: 15, // minutes
  stopDuration: 15, // minutes
  thermostatMin: 10,
  thermostatMax: 30,
  thermostatTarget: 20,
  pulse: 1,
  minOnTime: 30,
  minOffTime: 30,
  wakeDistance: 10,
  wakeDuration: 30,
  stoveCheck: 30,
  stoveRise: 0.3,
  journalMaxSize: 5,
  journalFiles: 5,
  journalTemperature: 5,
});

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isEmpty = (v) => v === undefined || v === null || v === '';

function intOr(value, fallback, min, max, label, problems) {
  if (isEmpty(value)) {
    return fallback;
  }
  const n = Number(value);
  if (!isInt(n, min, max)) {
    problems.push(`${label}: ${JSON.stringify(value)} is not an integer between ${min} and ${max}, using ${fallback}.`);
    return fallback;
  }
  return n;
}

function numberOr(value, fallback, min, max, label, problems) {
  if (isEmpty(value)) {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    problems.push(`${label}: ${JSON.stringify(value)} is not a number between ${min} and ${max}, using ${fallback}.`);
    return fallback;
  }
  return n;
}

function normalizePort(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : typeof value === 'number' ? `D${value}` : '';
}

/**
 * Common checks: name, port (exists on the board, not used twice), type.
 * Returns null when the entry must be ignored.
 */
function checkEntry(raw, kind, index, types, defaultType, ctx) {
  const { model, used, problems } = ctx;
  const label = `${kind} #${index + 1}${raw?.name ? ` "${raw.name}"` : ''}`;
  if (typeof raw !== 'object' || raw === null) {
    problems.push(`${label}: ignored, not an object.`);
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    problems.push(`${label}: ignored, "name" is missing.`);
    return null;
  }
  const type = isEmpty(raw.type) ? defaultType : String(raw.type).toLowerCase();
  if (!types.includes(type)) {
    problems.push(`${label}: ignored, "type" must be one of ${types.join(', ')}.`);
    return null;
  }
  const port = normalizePort(raw.port);
  if (!model.digital.includes(port)) {
    problems.push(`${label}: ignored, "port" must be one of ${model.digital.join(', ')} on a ${model.label}.`);
    return null;
  }
  if (used.has(port)) {
    problems.push(`${label}: ignored, port ${port} is already used by "${used.get(port)}".`);
    return null;
  }
  return { label, name, port, type };
}

function normalizeOutput(raw, index, ctx) {
  const base = checkEntry(raw, 'Output', index, OUTPUT_TYPES, 'switch', ctx);
  if (!base) {
    return null;
  }
  if (base.type === 'dimmer' && !ctx.model.pwm.includes(base.port)) {
    ctx.problems.push(`${base.label}: ignored, a dimmer needs a PWM port (${ctx.model.pwm.join(', ')}).`);
    return null;
  }
  let autoOff = 0;
  if (!isEmpty(raw.autoOff)) {
    autoOff = Number(raw.autoOff);
    if (!Number.isFinite(autoOff) || autoOff < 0 || autoOff > 86_400) {
      ctx.problems.push(`${base.label}: "autoOff" must be 0..86400 seconds, auto-off disabled.`);
      autoOff = 0;
    }
  }
  return { name: base.name, port: base.port, type: base.type, autoOff };
}

function normalizeInput(raw, index, ctx) {
  const base = checkEntry(raw, 'Input', index, INPUT_TYPES, 'contact', ctx);
  if (!base) {
    return null;
  }
  const { model, problems } = ctx;
  const defaultSource = base.port.startsWith('A') ? 'analog' : 'digital';
  const source = isEmpty(raw.source) ? defaultSource : String(raw.source).toLowerCase();
  if (!INPUT_SOURCES.includes(source)) {
    problems.push(`${base.label}: ignored, "source" must be one of ${INPUT_SOURCES.join(', ')}.`);
    return null;
  }
  if (source === 'analog' && !model.analog.includes(base.port)) {
    problems.push(`${base.label}: ignored, an analog input needs an analog port (${model.analog.join(', ')}).`);
    return null;
  }
  if (base.type === 'button' && source !== 'digital') {
    problems.push(`${base.label}: ignored, a button must be a digital input.`);
    return null;
  }
  const entry = {
    name: base.name,
    port: base.port,
    type: base.type,
    source,
    invert: raw.invert === true,
    debounce: intOr(raw.debounce, source === 'digital' ? DEFAULTS.debounce : 0, 0, 5000, `${base.label} debounce`, problems),
  };
  if (source === 'analog') {
    entry.threshold = intOr(raw.threshold, DEFAULTS.analogThreshold, 0, 1023, `${base.label} threshold`, problems);
    entry.hysteresis = intOr(raw.hysteresis, DEFAULTS.analogHysteresis, 0, 1023, `${base.label} hysteresis`, problems);
  } else if (source === 'ultrasonic') {
    entry.threshold = intOr(raw.threshold, DEFAULTS.ultrasonicThreshold, 2, 500, `${base.label} threshold`, problems);
    entry.hysteresis = intOr(raw.hysteresis, DEFAULTS.ultrasonicHysteresis, 0, 500, `${base.label} hysteresis`, problems);
  }
  return entry;
}

function normalizeSensor(raw, index, ctx) {
  const base = checkEntry(raw, 'Sensor', index, SENSOR_TYPES, 'dht11', ctx);
  if (!base) {
    return null;
  }
  const { model, problems } = ctx;
  if ((base.type === 'temperature' || base.type === 'light') && !model.analog.includes(base.port)) {
    problems.push(`${base.label}: ignored, this sensor needs an analog port (${model.analog.join(', ')}).`);
    return null;
  }
  const isDht = base.type in DHT_TYPES;
  const entry = {
    name: base.name,
    port: base.port,
    type: base.type,
    // A DHT cannot be read more often than every 2 s; analog sensors are cheap.
    interval: numberOr(raw.interval, isDht ? DEFAULTS.sensorInterval : 5, isDht ? 3 : 1, 3600, `${base.label} interval`, problems),
  };
  if (base.type === 'temperature') {
    entry.bValue = intOr(raw.bValue, DEFAULTS.thermistorB, 1000, 10_000, `${base.label} bValue`, problems);
  }
  if (base.type === 'light') {
    entry.maxLux = numberOr(raw.maxLux, DEFAULTS.maxLux, 1, 100_000, `${base.label} maxLux`, problems);
  }
  return entry;
}

/**
 * A thermostat owns several ports: its temperature sensor, the relay that
 * heats, and optionally an on/off button and two LEDs showing on/off.
 */
function normalizeThermostat(raw, index, ctx) {
  const { model, used, problems } = ctx;
  const label = `Thermostat #${index + 1}${raw?.name ? ` "${raw.name}"` : ''}`;
  if (typeof raw !== 'object' || raw === null) {
    problems.push(`${label}: ignored, not an object.`);
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    problems.push(`${label}: ignored, "name" is missing.`);
    return null;
  }
  const sensorType = isEmpty(raw.sensorType) ? 'dht11' : String(raw.sensorType).toLowerCase();
  if (!THERMOSTAT_SENSORS.includes(sensorType)) {
    problems.push(`${label}: ignored, "sensorType" must be one of ${THERMOSTAT_SENSORS.join(', ')}.`);
    return null;
  }
  const roles = [
    ['sensorPort', true],
    ['heaterPort', true],
    ['buttonPort', false],
    ['ledOnPort', false],
    ['ledOffPort', false],
  ];
  const ports = {};
  const mine = new Set();
  for (const [field, required] of roles) {
    if (isEmpty(raw[field])) {
      if (required) {
        problems.push(`${label}: ignored, "${field}" is missing.`);
        return null;
      }
      continue;
    }
    const port = normalizePort(raw[field]);
    if (!model.digital.includes(port)) {
      problems.push(`${label}: ignored, "${field}" must be one of ${model.digital.join(', ')} on a ${model.label}.`);
      return null;
    }
    if (used.has(port) || mine.has(port)) {
      problems.push(`${label}: ignored, port ${port} is already used${used.has(port) ? ` by "${used.get(port)}"` : ''}.`);
      return null;
    }
    mine.add(port);
    ports[field.replace(/Port$/, '')] = port;
  }
  if (sensorType === 'temperature' && !model.analog.includes(ports.sensor)) {
    problems.push(`${label}: ignored, an analog temperature sensor needs an analog port (${model.analog.join(', ')}).`);
    return null;
  }
  const heaterMode = isEmpty(raw.heaterMode) ? 'onoff' : String(raw.heaterMode).toLowerCase();
  if (!HEATER_MODES.includes(heaterMode)) {
    problems.push(`${label}: ignored, "heaterMode" must be one of ${HEATER_MODES.join(', ')}.`);
    return null;
  }
  const isDht = sensorType in DHT_TYPES;
  const minTemperature = numberOr(raw.minTemperature, DEFAULTS.thermostatMin, -20, 50, `${label} minTemperature`, problems);
  let maxTemperature = numberOr(raw.maxTemperature, DEFAULTS.thermostatMax, -10, 60, `${label} maxTemperature`, problems);
  if (maxTemperature <= minTemperature) {
    problems.push(`${label}: "maxTemperature" must be above "minTemperature", using ${minTemperature + 10}.`);
    maxTemperature = minTemperature + 10;
  }
  const entry = {
    name,
    port: ports.heater,
    ports,
    sensorType,
    heaterMode,
    pulse: numberOr(raw.pulse, DEFAULTS.pulse, 0.1, 60, `${label} pulse`, problems),
    minOnTime: numberOr(raw.minOnTime, DEFAULTS.minOnTime, 0, 1440, `${label} minOnTime`, problems),
    minOffTime: numberOr(raw.minOffTime, DEFAULTS.minOffTime, 0, 1440, `${label} minOffTime`, problems),
    // Minutes the heater is assumed to take to start (or shut down): the LED blinks; 0 = no blinking.
    startDuration: numberOr(raw.startDuration, DEFAULTS.startDuration, 0, 1440, `${label} startDuration`, problems),
    stopDuration: numberOr(raw.stopDuration, DEFAULTS.stopDuration, 0, 1440, `${label} stopDuration`, problems),
    // Minutes after a start (or stop) when the temperature must have risen (or stopped rising); 0 = no check.
    stoveCheck: numberOr(raw.stoveCheck, DEFAULTS.stoveCheck, 0, 1440, `${label} stoveCheck`, problems),
    stoveRise: numberOr(raw.stoveRise, DEFAULTS.stoveRise, 0.1, 10, `${label} stoveRise`, problems),
    interval: numberOr(raw.interval, isDht ? DEFAULTS.sensorInterval : 5, isDht ? 3 : 1, 3600, `${label} interval`, problems),
    hysteresis: numberOr(raw.hysteresis, DEFAULTS.thermostatHysteresis, 0, 5, `${label} hysteresis`, problems),
    // Added to every reading, to correct a sensor that reads too low (> 0) or too high (< 0).
    temperatureOffset: numberOr(raw.temperatureOffset, DEFAULTS.temperatureOffset, -10, 10, `${label} temperatureOffset`, problems),
    minTemperature,
    maxTemperature,
    bValue: intOr(raw.bValue, DEFAULTS.thermistorB, 1000, 10_000, `${label} bValue`, problems),
  };
  entry.target = Math.min(maxTemperature, Math.max(minTemperature,
    numberOr(raw.target, DEFAULTS.thermostatTarget, -20, 60, `${label} target`, problems)));
  for (const port of mine) {
    used.set(port, name);
  }
  return entry;
}

/** Event journal (see journal.js). Enabled unless "enabled": false. */
function normalizeJournal(raw, { problems }) {
  raw = typeof raw === 'object' && raw !== null ? raw : {};
  return {
    enabled: raw.enabled !== false,
    path: typeof raw.path === 'string' ? raw.path.trim() : '',
    maxSize: numberOr(raw.maxSize, DEFAULTS.journalMaxSize, 0.1, 1000, 'journal maxSize', problems),
    files: intOr(raw.files, DEFAULTS.journalFiles, 0, 100, 'journal files', problems),
    temperatureInterval: numberOr(raw.temperatureInterval, DEFAULTS.journalTemperature, 0, 1440,
      'journal temperatureInterval', problems),
  };
}

function normalizeLcd(raw, { model, used, problems }) {
  if (typeof raw !== 'object' || raw === null || raw.enabled !== true) {
    return null;
  }
  // Optional ultrasonic ranger that lights the screen when a hand comes close.
  let wake = null;
  if (!isEmpty(raw.wakePort)) {
    const port = normalizePort(raw.wakePort);
    if (!model.digital.includes(port)) {
      problems.push(`LCD: "wakePort" must be one of ${model.digital.join(', ')} on a ${model.label}, wake-up disabled.`);
    } else if (used.has(port)) {
      problems.push(`LCD: port ${port} is already used by "${used.get(port)}", wake-up disabled.`);
    } else {
      wake = {
        port,
        distance: intOr(raw.wakeDistance, DEFAULTS.wakeDistance, 2, 400, 'LCD wakeDistance', problems),
        duration: numberOr(raw.wakeDuration, DEFAULTS.wakeDuration, 1, 3600, 'LCD wakeDuration', problems),
      };
      used.set(port, 'LCD');
    }
  }
  const language = isEmpty(raw.language) ? 'fr' : String(raw.language).toLowerCase();
  if (!LANGUAGES.includes(language)) {
    problems.push(`LCD: "language" must be one of ${LANGUAGES.join(', ')}, using fr.`);
  }
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Écran',
    rotate: intOr(raw.rotate, DEFAULTS.lcdRotate, 0, 3600, 'LCD rotate', problems),
    language: LANGUAGES.includes(language) ? language : 'fr',
    title: typeof raw.title === 'string' ? raw.title : 'GrovePi',
    wake,
  };
}

/**
 * Validate the platform config from config.json.
 * Never throws: invalid entries are dropped and described in `problems`.
 */
export function normalizeConfig(raw = {}) {
  raw ??= {};
  const problems = [];

  let modelKey = isEmpty(raw.model) ? DEFAULTS.model : String(raw.model).toLowerCase().replace(/\s+/g, '');
  if (modelKey === 'grovepizero') {
    modelKey = 'grovepi0';
  }
  if (!(modelKey in MODELS)) {
    problems.push(`model: ${JSON.stringify(raw.model)} is not one of ${Object.keys(MODELS).join(', ')}, using ${DEFAULTS.model}.`);
    modelKey = DEFAULTS.model;
  }
  const model = MODELS[modelKey];

  /** port -> name of the entry using it */
  const used = new Map();
  const ctx = { model, used, problems };

  const collect = (list, normalize) => (Array.isArray(list) ? list : [])
    .map((entry, index) => {
      const result = normalize(entry, index, ctx);
      if (result) {
        used.set(result.port, result.name);
      }
      return result;
    })
    .filter(Boolean);

  const outputs = collect(raw.outputs, normalizeOutput);
  const inputs = collect(raw.inputs, normalizeInput);
  const sensors = collect(raw.sensors, normalizeSensor);
  const thermostats = collect(raw.thermostats, normalizeThermostat);

  return {
    config: {
      name: typeof raw.name === 'string' && raw.name ? raw.name : 'GrovePi',
      model: modelKey,
      i2cBus: intOr(raw.i2cBus, DEFAULTS.i2cBus, 0, 20, 'i2cBus', problems),
      pollInterval: intOr(raw.pollInterval, DEFAULTS.pollInterval, 20, 1000, 'pollInterval', problems),
      analogInterval: intOr(raw.analogInterval, DEFAULTS.analogInterval, 100, 60_000, 'analogInterval', problems),
      // Matter is used when the bridge has it enabled, unless switched off here.
      matter: raw.matter !== false,
      outputs,
      inputs,
      sensors,
      thermostats,
      lcd: normalizeLcd(raw.lcd, ctx),
      journal: normalizeJournal(raw.journal, ctx),
    },
    problems,
  };
}
