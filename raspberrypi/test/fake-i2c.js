/**
 * Emulated I²C bus with a GrovePi (firmware 1.4 or older) and a Grove LCD
 * RGB Backlight. Only what the plugin uses is modelled.
 */
const NOT_READY = 23;

export class FakeGrovePi {
  /**
   * @param {object} [options]
   * @param {number[]} [options.version]  firmware version
   * @param {number}   [options.busyReads] NOT_READY answers after each command (firmware 1.4 only)
   */
  constructor({ version = [1, 4, 0], busyReads = 1 } = {}) {
    this.version = version;
    this.legacy = version[0] === 1 && version[1] < 4;
    this.busyReads = busyReads;
    /** pin -> 'input' | 'output' */
    this.modes = new Map();
    /** pin -> level driven by the board */
    this.outputs = new Map();
    /** pin -> level seen on the input */
    this.inputs = new Map();
    /** pin -> PWM duty 0..255 */
    this.pwm = new Map();
    /** channel -> 0..1023 */
    this.analog = new Map();
    /** pin -> cm */
    this.distance = new Map();
    /** pin -> {temperature, humidity} */
    this.dht = new Map();
    this.commands = [];
    this.reply = null;
    this.busy = 0;
  }

  level(pin) {
    return this.modes.get(pin) === 'output' ? this.outputs.get(pin) ?? 0 : this.inputs.get(pin) ?? 0;
  }

  write(bytes) {
    if (bytes.length !== 4) {
      throw new Error(`GrovePi expects 4-byte commands, got ${bytes.length}`);
    }
    const [cmd, pin, v1] = bytes;
    this.commands.push([...bytes]);
    this.busy = this.legacy ? 0 : this.busyReads;
    this.cmd = cmd;
    const word = (n) => [n >> 8 & 0xff, n & 0xff];
    switch (cmd) {
      case 1: this.reply = [cmd, this.level(pin)]; break;
      case 2: this.outputs.set(pin, v1); this.reply = null; break;
      case 3: this.reply = [cmd, ...word(this.analog.get(pin) ?? 0)]; break;
      case 4: this.pwm.set(pin, v1); this.reply = null; break;
      case 5: this.modes.set(pin, v1 === 1 ? 'output' : 'input'); this.reply = null; break;
      case 7: this.reply = [cmd, ...word(this.distance.get(pin) ?? 0)]; break;
      case 8: this.reply = [cmd, ...this.version]; break;
      case 40: {
        const value = this.dht.get(pin) ?? { temperature: Number.NaN, humidity: Number.NaN };
        const buf = Buffer.alloc(8);
        buf.writeFloatLE(value.temperature, 0);
        buf.writeFloatLE(value.humidity, 4);
        this.reply = [cmd, ...buf];
        break;
      }
      default: this.reply = null;
    }
    if (this.legacy && this.reply) {
      // Old firmware: no command echo in the first byte, bare value for digitalRead.
      this.reply = cmd === 1 ? [this.reply[1]] : [0, ...this.reply.slice(1)];
    }
  }

  read(length) {
    if (this.busy > 0) {
      this.busy--;
      return Buffer.from([NOT_READY, ...Array(length - 1).fill(0xff)]);
    }
    const out = Buffer.alloc(length, 0xff);
    (this.reply ?? []).slice(0, length).forEach((v, i) => { out[i] = v; });
    return out;
  }
}

/** HD44780-style text controller at 0x3E. */
export class FakeLcdText {
  ddram = 0;
  rows = [Array(16).fill(' '), Array(16).fill(' ')];
  displayOn = false;

  write(bytes) {
    const [control, value] = bytes;
    if (control === 0x80) {
      if (value & 0x80) {
        this.ddram = value & 0x7f;
      } else if (value === 0x01) {
        this.rows = [Array(16).fill(' '), Array(16).fill(' ')];
        this.ddram = 0;
      } else if ((value & 0xf8) === 0x08) {
        this.displayOn = (value & 0x04) !== 0;
      }
    } else if (control === 0x40) {
      const row = this.ddram >= 0x40 ? 1 : 0;
      const col = this.ddram & 0x3f;
      if (col < 16) {
        this.rows[row][col] = value === 0xdf ? '°' : String.fromCharCode(value);
      }
      this.ddram++;
    }
  }

  get text() {
    return this.rows.map((r) => r.join('').trimEnd());
  }
}

/** Backlight controller: registers only. */
export class FakeRegisters {
  registers = new Uint8Array(32);

  write([register, value]) {
    this.registers[register] = value;
  }
}

export class FakeI2c {
  /** @param {Record<number, {write(bytes: number[]): void, read?(length: number): Buffer}>} devices */
  constructor(devices = {}) {
    this.devices = new Map(Object.entries(devices).map(([a, d]) => [Number(a), d]));
    this.failNext = 0;
    this.closed = false;
  }

  static withGrovePi(options) {
    const grovepi = new FakeGrovePi(options);
    const bus = new FakeI2c({ 0x04: grovepi });
    bus.grovepi = grovepi;
    return bus;
  }

  addLcd({ v5 = false } = {}) {
    this.lcdText = new FakeLcdText();
    this.lcdRgb = new FakeRegisters();
    this.devices.set(0x3e, this.lcdText);
    this.devices.set(v5 ? 0x30 : 0x62, this.lcdRgb);
    return this;
  }

  #device(address) {
    if (this.failNext > 0) {
      this.failNext--;
      throw Object.assign(new Error('Remote I/O error'), { code: 'EREMOTEIO' });
    }
    const device = this.devices.get(address);
    if (!device) {
      throw Object.assign(new Error('No such device or address'), { code: 'ENXIO' });
    }
    return device;
  }

  async write(address, buffer) {
    this.#device(address).write([...buffer]);
  }

  async read(address, length) {
    const device = this.#device(address);
    return device.read ? device.read(length) : Buffer.alloc(length, 0xff);
  }

  async close() {
    this.closed = true;
  }
}

export const noSleep = () => Promise.resolve();

export const silentLog = Object.assign(() => {}, {
  info() {},
  warn() {},
  error() {},
  debug() {},
  success() {},
});

/** Logger that records messages, for assertions. */
export function recordingLog() {
  const lines = [];
  const make = (level) => (message) => lines.push(`${level}: ${message}`);
  return Object.assign(make('log'), {
    lines,
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    debug: make('debug'),
    success: make('success'),
  });
}
