import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import { normalizeConfig } from '../src/config.js';
import { GrovePi } from '../src/grovepi.js';
import { EventJournal, createJournal, formatTime } from '../src/journal.js';
import { writeChecked } from '../src/outputs.js';
import { GrovePiPlatform } from '../src/platform.js';
import { PLATFORM_NAME } from '../src/settings.js';
import { FakeI2c, noSleep, recordingLog, silentLog } from './fake-i2c.js';
import { FakeApi } from './fake-homebridge.js';

const { Service, Characteristic } = hap;
const H = Characteristic.TargetHeatingCoolingState;

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grovepi-journal-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (file) => fs.readFileSync(file, 'utf8');

describe('EventJournal', () => {
  it('writes time-stamped lines with the UTC offset', () => {
    const file = path.join(dir, 'events.log');
    const journal = new EventJournal({ file, now: () => new Date(2026, 11, 20, 13, 45, 12, 345) });
    journal.write('relay', 'Poêle : D4 <- 1, relu 1 (ok)');
    assert.match(read(file), /^2026-12-20 13:45:12\.345 [+-]\d\d:\d\d RELAIS {4}Poêle : D4 <- 1, relu 1 \(ok\)\n$/);
    assert.match(formatTime(new Date()), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} [+-]\d\d:\d\d$/);
  });

  it('rotates the file and keeps the requested number of old files', () => {
    const file = path.join(dir, 'events.log');
    const journal = new EventJournal({ file, maxSize: 200, files: 2 });
    for (let i = 0; i < 20; i++) {
      journal.write('temperature', `ligne ${i} ${'x'.repeat(40)}`);
    }
    assert.ok(fs.existsSync(`${file}.1`));
    assert.ok(fs.existsSync(`${file}.2`));
    assert.ok(!fs.existsSync(`${file}.3`));
    assert.ok(fs.statSync(file).size <= 200);
    assert.match(read(file), /ligne 19/);
  });

  it('tells when the previous run did not stop cleanly', () => {
    const file = path.join(dir, 'events.log');
    new EventJournal({ file }).start('test');
    // No stop(): crash or power cut.
    const second = new EventJournal({ file });
    second.start('test');
    second.stop();
    const third = new EventJournal({ file });
    third.start('test');
    const lines = read(file).trim().split('\n');
    assert.equal(lines.filter((l) => l.includes('ne s\'est pas arrêtée proprement')).length, 1);
    assert.match(lines[2], /ALERTE/);
    assert.match(lines.at(-2), /ARRET/);
  });

  it('is disabled when asked, or when no path is known', () => {
    const log = recordingLog();
    const { config } = normalizeConfig({ journal: { enabled: false } });
    assert.equal(createJournal(config.journal, new FakeApi(), log).enabled, false);
    assert.equal(createJournal(normalizeConfig({}).config.journal, new FakeApi(), log).enabled, false);
    assert.match(log.lines.join('\n'), /journal\.path/);
    const api = Object.assign(new FakeApi(), { user: { storagePath: () => dir } });
    const journal = createJournal(normalizeConfig({}).config.journal, api, log);
    assert.equal(journal.file, path.join(dir, 'grovepi-events.log'));
  });

  it('never throws when the file cannot be written', () => {
    const log = recordingLog();
    fs.writeFileSync(path.join(dir, 'file'), '');
    const journal = new EventJournal({ file: path.join(dir, 'file', 'events.log'), log });
    journal.write('relay', 'x');
    journal.write('relay', 'y');
    assert.equal(log.lines.filter((l) => l.includes('journal disabled')).length, 1);
  });
});

describe('relay read-back and I²C errors', () => {
  it('reads every relay write back, and writes again when the board did not follow', async () => {
    const file = path.join(dir, 'events.log');
    const journal = new EventJournal({ file });
    const bus = FakeI2c.withGrovePi();
    const grovepi = new GrovePi(bus, { sleep: noSleep, journal });
    await grovepi.init();
    await grovepi.pinMode(4, 'output');

    await writeChecked(grovepi, 4, true, { journal, label: 'Poêle (relais)' });
    assert.match(read(file), /RELAIS +Poêle \(relais\) : D4 <- 1, relu 1 \(ok\)/);

    // The board drops the first write.
    const write = bus.grovepi.write.bind(bus.grovepi);
    let drop = 1;
    bus.grovepi.write = (bytes) => (bytes[0] === 2 && drop-- > 0 ? undefined : write(bytes));
    await writeChecked(grovepi, 4, false, { journal, label: 'Poêle (relais)' });
    assert.match(read(file), /ERREUR +Poêle \(relais\) : D4 <- 0, relu 1 \(DIFFÉRENT/);
    assert.match(read(file), /D4 <- 0, relu 0 \(ok\), 2e essai/);

    // It never follows: error.
    bus.grovepi.write = (bytes) => (bytes[0] === 2 ? undefined : write(bytes));
    await assert.rejects(writeChecked(grovepi, 4, true, { journal }), /still reads 0/);
  });

  it('writes I²C retries and failures to the journal', async () => {
    const file = path.join(dir, 'events.log');
    const journal = new EventJournal({ file });
    const bus = FakeI2c.withGrovePi();
    const grovepi = new GrovePi(bus, { sleep: noSleep, journal, timeout: 50 });
    await grovepi.init();
    bus.failNext = 1;
    await grovepi.digitalWrite(4, true);
    assert.match(read(file), /I2C +DIGITAL_WRITE D4 1 : échec d'écriture I2C \(tentative 1\/3\) : Remote I\/O error/);
    assert.match(read(file), /DIGITAL_WRITE D4 1 : envoyé à la tentative 2\/3/);
    bus.failNext = 3;
    await assert.rejects(grovepi.digitalWrite(4, false));
    assert.match(read(file), /DIGITAL_WRITE D4 0 : commande en échec/);
  });
});

describe('thermostat journal', () => {
  let platform;
  const MIN = 60_000;

  afterEach(async () => {
    await platform?.shutdown();
    platform = undefined;
    mock.timers.reset();
  });

  async function setup(thermostat = {}) {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 20, 8, 0).getTime() });
    const file = path.join(dir, 'events.log');
    const bus = FakeI2c.withGrovePi();
    bus.grovepi.dht.set(7, { temperature: 18, humidity: 50 });
    GrovePiPlatform.openTransport = async () => bus;
    GrovePiPlatform.sleep = noSleep;
    const api = new FakeApi();
    platform = new GrovePiPlatform(silentLog, {
      platform: PLATFORM_NAME,
      journal: { path: file },
      thermostats: [{
        name: 'Poêle', sensorPort: 'D7', heaterPort: 'D4', buttonPort: 'D2', heaterMode: 'push', target: 20,
        minOnTime: 0, minOffTime: 0, ...thermostat,
      }],
    }, api);
    api.emit('didFinishLaunching');
    await platform.ready;
    const service = api.registered[0].getService(Service.Thermostat);
    const temperature = async (t) => {
      bus.grovepi.dht.set(7, { temperature: t, humidity: 50 });
      await platform.controller.poll({ force: true });
      for (let i = 0; i < 5; i++) {
        await new Promise(setImmediate);
      }
    };
    return { file, bus, service, temperature, lines: () => read(file) };
  }

  it('records the request, the decision, the press and its read-back', async () => {
    const { service, lines } = await setup();
    await service.getCharacteristic(H).handleSetRequest(H.HEAT);
    const text = lines();
    assert.match(text, /DEMARRAGE Plugin démarré/);
    assert.match(text, /CONFIG +thermostat "Poêle" : capteur dht11 sur D7, relais D4 en mode push/);
    assert.match(text, /CARTE +GrovePi\+ trouvée, firmware 1\.4\.0/);
    assert.match(text, /DEMANDE +Poêle : thermostat MARCHE demandé \(HomeKit\)/);
    assert.match(text, /DECISION +Poêle : DÉMARRER le chauffage : 18 °C < 19\.5 °C/);
    assert.match(text, /RELAIS +Poêle : appui de 1 s sur le bouton du chauffage pour le démarrer/);
    assert.match(text, /D4 <- 1, relu 1 \(ok\)[^]*D4 <- 0, relu 0 \(ok\)/);
    assert.match(text, /TEMP +Poêle : 18 °C, consigne 20 °C ±0\.5, thermostat arrêt, chauffe non \(supposé\), humidité 50 %/);
  });

  it('records button presses and the source of the change', async () => {
    const { bus, lines } = await setup();
    bus.grovepi.inputs.set(2, 1);
    await platform.controller.poll({ force: true });
    mock.timers.tick(30);
    await platform.controller.poll({ force: true });
    await new Promise(setImmediate);
    assert.match(lines(), /ENTREE +Poêle : bouton appuyé/);
    assert.match(lines(), /thermostat MARCHE demandé \(bouton\)/);
  });

  it('warns when the temperature did not rise after a start', async () => {
    const { service, lines } = await setup();
    await service.getCharacteristic(H).handleSetRequest(H.HEAT);
    mock.timers.tick(30 * MIN);
    assert.match(lines(), /ALERTE +Poêle : seulement \+0 °C en 30 min depuis le démarrage \(18 -> 18 °C\)/);
  });

  it('confirms the start when the temperature rose', async () => {
    const { service, temperature, lines } = await setup();
    await service.getCharacteristic(H).handleSetRequest(H.HEAT);
    mock.timers.tick(20 * MIN);
    await temperature(18.8);
    mock.timers.tick(10 * MIN);
    assert.match(lines(), /CONTROLE +Poêle : \+0\.8 °C en 30 min depuis le démarrage : le chauffage a bien démarré/);
  });

  it('warns when the temperature still rises after a stop', async () => {
    const { service, temperature, lines } = await setup();
    await service.getCharacteristic(H).handleSetRequest(H.HEAT);
    await temperature(21);
    assert.match(lines(), /ARRÊTER le chauffage : 21 °C > 20\.5 °C/);
    mock.timers.tick(10 * MIN);
    await temperature(22);
    mock.timers.tick(20 * MIN);
    assert.match(lines(), /ALERTE +Poêle : \+1 °C en 30 min depuis l'arrêt[^]*contact collé/);
  });

  it('records a deferred decision (minimum run time)', async () => {
    const { service, temperature, lines } = await setup({ minOnTime: 30 });
    await service.getCharacteristic(H).handleSetRequest(H.HEAT);
    await temperature(21);
    assert.match(lines(), /arrêt voulu \(21 °C > 20\.5 °C \(consigne \+ hystérésis\)\) mais différé de 30 min : durée minimale de marche/);
  });

  it('marks a clean stop', async () => {
    const { lines } = await setup();
    await platform.shutdown();
    platform = undefined;
    assert.match(lines(), /ARRET +Plugin arrêté proprement/);
  });
});
