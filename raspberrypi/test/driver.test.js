import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GrovePi, GrovePiNotFoundError } from '../src/grovepi.js';
import { GrovePiController, thresholdMap } from '../src/grovepi-controller.js';
import { RgbLcd, encodeText } from '../src/lcd.js';
import { SerialQueue } from '../src/serial-queue.js';
import { FakeI2c, noSleep, recordingLog, silentLog } from './fake-i2c.js';

async function board(options) {
  const bus = FakeI2c.withGrovePi(options);
  const grovepi = new GrovePi(bus, { sleep: noSleep });
  await grovepi.init();
  return { bus, fake: bus.grovepi, grovepi };
}

describe('GrovePi (firmware 1.4)', () => {
  it('reads the firmware version', async () => {
    const { grovepi } = await board();
    assert.equal(grovepi.version, '1.4.0');
    assert.equal(grovepi.legacy, false);
  });

  it('sends 4-byte commands and waits while the board is busy', async () => {
    const { fake, grovepi } = await board({ busyReads: 3 });
    await grovepi.pinMode(4, 'output');
    await grovepi.digitalWrite(4, true);
    assert.deepEqual(fake.commands.slice(1), [[5, 4, 1, 0], [2, 4, 1, 0]]);
    assert.equal(fake.outputs.get(4), 1);
    assert.equal(await grovepi.digitalRead(4), true, 'an output reads back its level');
  });

  it('reads digital, analog, ultrasonic and DHT values', async () => {
    const { fake, grovepi } = await board();
    fake.inputs.set(2, 1);
    fake.analog.set(1, 700);
    fake.distance.set(7, 123);
    fake.dht.set(8, { temperature: 21.46, humidity: 48.04 });
    assert.equal(await grovepi.digitalRead(2), true);
    assert.equal(await grovepi.digitalRead(3), false);
    assert.equal(await grovepi.analogRead(1), 700);
    assert.equal(await grovepi.ultrasonicRead(7), 123);
    assert.deepEqual(await grovepi.dht(8, 'dht22'), { temperature: 21.5, humidity: 48 });
    assert.deepEqual(fake.commands.at(-1), [40, 8, 1, 0]);
  });

  it('rejects an invalid DHT reading', async () => {
    const { grovepi } = await board();
    await assert.rejects(grovepi.dht(4, 'dht11'), /invalid DHT reading/);
  });

  it('writes PWM values clamped to 0..255', async () => {
    const { fake, grovepi } = await board();
    await grovepi.analogWrite(5, 300);
    assert.equal(fake.pwm.get(5), 255);
    await grovepi.analogWrite(5, 127.6);
    assert.equal(fake.pwm.get(5), 128);
  });

  it('retries a write that fails once', async () => {
    const { bus, fake, grovepi } = await board();
    bus.failNext = 1;
    await grovepi.digitalWrite(3, true);
    assert.equal(fake.outputs.get(3), 1);
  });

  it('gives up when the board never answers', async () => {
    const { fake, grovepi } = await board();
    fake.busyReads = Number.POSITIVE_INFINITY;
    await assert.rejects(grovepi.analogRead(0), /did not answer/);
  });
});

describe('GrovePi (firmware 1.2)', () => {
  it('detects the old firmware and still reads values', async () => {
    const { fake, grovepi } = await board({ version: [1, 2, 7] });
    assert.equal(grovepi.version, '1.2.7');
    assert.equal(grovepi.legacy, true);
    fake.inputs.set(4, 1);
    fake.analog.set(0, 1023);
    fake.dht.set(2, { temperature: -5, humidity: 90 });
    assert.equal(await grovepi.digitalRead(4), true);
    assert.equal(await grovepi.analogRead(0), 1023);
    assert.deepEqual(await grovepi.dht(2, 'dht11'), { temperature: -5, humidity: 90 });
  });
});

describe('GrovePi detection', () => {
  it('reports a missing board', async () => {
    const grovepi = new GrovePi(new FakeI2c(), { sleep: noSleep });
    await assert.rejects(grovepi.init(), GrovePiNotFoundError);
  });
});

describe('SerialQueue', () => {
  it('runs queued tasks one after the other, even after a failure', async () => {
    const queue = new SerialQueue();
    const order = [];
    const slow = queue.run(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('slow');
      throw new Error('boom');
    });
    const fast = queue.run(async () => order.push('fast'));
    await assert.rejects(slow, /boom/);
    await fast;
    assert.deepEqual(order, ['slow', 'fast']);
  });
});

describe('GrovePiController', () => {
  function setup({ log = silentLog } = {}) {
    let now = 0;
    const values = new Map();
    const controller = new GrovePiController({ grovepi: null, pollInterval: 10, log, now: () => now });
    const events = [];
    controller.on('change', (...args) => events.push(args));
    return { controller, values, events, tick: (ms) => { now += ms; } };
  }

  it('reads the initial state without emitting, then emits changes', async () => {
    const { controller, values, events } = setup();
    values.set('a', true);
    controller.add('a', { label: 'A', read: async () => values.get('a') });
    await controller.init();
    assert.equal(controller.get('a'), true);
    values.set('a', false);
    await controller.poll();
    await controller.poll();
    assert.deepEqual(events, [['a', false]]);
  });

  it('ignores bounces shorter than the debounce delay', async () => {
    const { controller, values, events, tick } = setup();
    values.set('b', false);
    controller.add('b', { label: 'B', read: async () => values.get('b'), debounce: 30 });
    await controller.init();
    values.set('b', true);
    await controller.poll(); // change seen at t=0
    tick(10);
    values.set('b', false);
    await controller.poll(); // bounced back: forgotten
    tick(10);
    values.set('b', true);
    await controller.poll(); // seen again at t=20
    tick(20);
    await controller.poll(); // only 20 ms stable
    assert.deepEqual(events, []);
    tick(10);
    await controller.poll(); // 30 ms stable
    assert.deepEqual(events, [['b', true]]);
  });

  it('reads slow readers at their own interval', async () => {
    const { controller, tick } = setup();
    let reads = 0;
    controller.add('slow', { label: 'Slow', read: async () => ++reads, interval: 1000 });
    await controller.init();
    await controller.poll();
    assert.equal(reads, 1);
    tick(1000);
    await controller.poll();
    assert.equal(reads, 2);
    assert.equal(controller.get('slow'), 2);
  });

  it('logs read failures once and recovers', async () => {
    const log = recordingLog();
    const { controller, events } = setup({ log });
    let fail = 3;
    controller.add('c', {
      label: 'C',
      read: async () => {
        if (fail-- > 0) {
          throw new Error('I/O error');
        }
        return 42;
      },
    });
    await controller.init();
    await controller.poll();
    await controller.poll();
    await controller.poll();
    assert.equal(log.lines.filter((l) => l.startsWith('error')).length, 1);
    assert.ok(log.lines.some((l) => /reading again/.test(l)));
    assert.deepEqual(events, [['c', 42]]);
  });

  it('polls on a timer', async () => {
    const { controller, values, events } = setup();
    values.set('d', false);
    controller.add('d', { label: 'D', read: async () => values.get('d') });
    await controller.init();
    controller.start();
    values.set('d', true);
    await new Promise((r) => setTimeout(r, 50));
    controller.stop();
    assert.deepEqual(events, [['d', true]]);
  });
});

describe('thresholdMap', () => {
  it('uses hysteresis above a threshold', () => {
    const map = thresholdMap({ threshold: 500, hysteresis: 20 });
    assert.equal(map(501, false), true);
    assert.equal(map(490, true), true);
    assert.equal(map(479, true), false);
    assert.equal(map(500, false), false);
  });

  it('uses hysteresis below a threshold and treats 0 as out of range', () => {
    const map = thresholdMap({ threshold: 50, hysteresis: 5, below: true });
    assert.equal(map(49, false), true);
    assert.equal(map(54, true), true);
    assert.equal(map(55, true), false);
    assert.equal(map(0, true), false);
  });
});

describe('RgbLcd', () => {
  it('encodes text for the LCD character set', () => {
    const text = (s) => String.fromCharCode(...encodeText(s)).trimEnd();
    assert.equal(text('Éteint'), 'Eteint');
    assert.equal(text('Cœur à 21°C'), 'Coeur a 21\xdfC');
    assert.equal(text('a very long text that is cut'), 'a very long text');
    assert.equal(text('emoji 😀'), 'emoji ?');
  });

  for (const v5 of [false, true]) {
    it(`writes text and colour (backlight ${v5 ? 'v5' : 'v4'})`, async () => {
      const bus = new FakeI2c().addLcd({ v5 });
      const lcd = new RgbLcd(bus, { sleep: noSleep });
      await lcd.init();
      assert.equal(lcd.rgbAddress, v5 ? 0x30 : 0x62);
      assert.equal(bus.lcdText.displayOn, true);
      await lcd.setText('Salon', 'Allumé');
      assert.deepEqual(bus.lcdText.text, ['Salon', 'Allume']);
      await lcd.setColor(255, 128, 0);
      const regs = bus.lcdRgb.registers;
      assert.deepEqual(v5 ? [regs[6], regs[7], regs[8]] : [regs[4], regs[3], regs[2]], [255, 128, 0]);
      await lcd.setDisplay(false);
      assert.equal(bus.lcdText.displayOn, false);
    });
  }

  it('reports a missing LCD', async () => {
    const lcd = new RgbLcd(new FakeI2c(), { sleep: noSleep });
    await assert.rejects(lcd.init(), /No Grove LCD/);
  });
});
