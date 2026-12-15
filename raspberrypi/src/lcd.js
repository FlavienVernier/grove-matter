import { LCD_RGB_ADDRESS, LCD_RGB_ADDRESS_V5, LCD_TEXT_ADDRESS } from './settings.js';
import { SerialQueue, sleep as realSleep } from './serial-queue.js';

export const COLUMNS = 16;
export const ROWS = 2;

/** Control bytes of the text controller (AiP31068 / JHD1313, HD44780 commands). */
const COMMAND = 0x80;
const DATA = 0x40;

const FUNCTION_SET_2_LINES = 0x28;
const DISPLAY_CONTROL = 0x08;
const DISPLAY_ON = 0x04;
const CLEAR = 0x01;
const ENTRY_LEFT = 0x06;
const SET_DDRAM = 0x80;

/** Degree sign in the HD44780 A00 character ROM. */
const DEGREE = 0xdf;

/**
 * Turn any string into bytes the LCD can show: accents removed
 * (é -> e), ° kept, anything else outside ASCII becomes "?".
 */
export function encodeText(text, width = COLUMNS) {
  const plain = String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[œŒ]/g, (c) => (c === 'œ' ? 'oe' : 'OE'))
    .replace(/[æÆ]/g, (c) => (c === 'æ' ? 'ae' : 'AE'))
    .replace(/ß/g, 'ss');
  const bytes = [];
  for (const char of plain) {
    if (bytes.length >= width) {
      break;
    }
    if (char === '°') {
      bytes.push(DEGREE);
    } else {
      const code = char.codePointAt(0);
      bytes.push(code >= 0x20 && code < 0x7f ? code : 0x3f);
    }
  }
  while (bytes.length < width) {
    bytes.push(0x20);
  }
  return bytes;
}

export class LcdNotFoundError extends Error {
  constructor(cause) {
    super(
      `No Grove LCD RGB Backlight answering at I2C address 0x${LCD_TEXT_ADDRESS.toString(16)}`
      + `${cause ? ` (${cause.message})` : ''}. Plug it into an I2C port of the GrovePi.`,
      { cause },
    );
    this.name = 'LcdNotFoundError';
  }
}

/**
 * Grove LCD RGB Backlight, 16x2 characters. Talks directly to the Raspberry
 * Pi's I2C bus (the GrovePi's I2C ports are wired straight to it).
 * Supports backlight controllers v1-v4 (0x62) and v5 (0x30).
 */
export class RgbLcd {
  /** I2C address of the backlight controller, set by init() */
  rgbAddress = null;
  #lines = [null, null];
  #displayOn = true;

  constructor(bus, { queue = new SerialQueue(), sleep = realSleep } = {}) {
    this.bus = bus;
    this.queue = queue;
    this.sleep = sleep;
  }

  #send(address, ...bytes) {
    return this.bus.write(address, Buffer.from(bytes));
  }

  #command(value) {
    return this.#send(LCD_TEXT_ADDRESS, COMMAND, value);
  }

  #setReg(register, value) {
    return this.#send(this.rgbAddress, register, value);
  }

  async init() {
    await this.queue.run(async () => {
      try {
        await this.#command(FUNCTION_SET_2_LINES);
      } catch (error) {
        throw new LcdNotFoundError(error);
      }
      // HD44780 initialisation sequence.
      await this.sleep(5);
      await this.#command(FUNCTION_SET_2_LINES);
      await this.sleep(1);
      await this.#command(FUNCTION_SET_2_LINES);
      await this.#command(DISPLAY_CONTROL | DISPLAY_ON);
      await this.#command(CLEAR);
      await this.sleep(2);
      await this.#command(ENTRY_LEFT);

      // Which backlight controller: v5 answers at 0x30.
      try {
        await this.#send(LCD_RGB_ADDRESS_V5, 0x00, 0x07); // reset
        this.rgbAddress = LCD_RGB_ADDRESS_V5;
        await this.sleep(1);
        await this.#setReg(0x04, 0x15); // all LEDs always on
      } catch {
        this.rgbAddress = LCD_RGB_ADDRESS;
        await this.#setReg(0x00, 0x00); // MODE1: normal mode
        await this.#setReg(0x08, 0xff); // LEDOUT: PWM controlled
        await this.#setReg(0x01, 0x20); // MODE2
      }
    });
    this.#lines = ['', ''].map(() => null);
    this.#displayOn = true;
  }

  /** Backlight colour, 0..255 each. */
  setColor(r, g, b) {
    const [R, G, B] = [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))));
    return this.queue.run(async () => {
      if (this.rgbAddress === LCD_RGB_ADDRESS_V5) {
        await this.#setReg(0x06, R);
        await this.#setReg(0x07, G);
        await this.#setReg(0x08, B);
      } else {
        await this.#setReg(0x04, R);
        await this.#setReg(0x03, G);
        await this.#setReg(0x02, B);
      }
    });
  }

  /** Turn the characters on or off (the backlight is separate). */
  setDisplay(on) {
    if (on === this.#displayOn) {
      return Promise.resolve();
    }
    this.#displayOn = on;
    return this.queue.run(() => this.#command(DISPLAY_CONTROL | (on ? DISPLAY_ON : 0)));
  }

  /** Show two lines of text. Only lines that changed are sent. */
  setText(line1, line2 = '') {
    return this.queue.run(async () => {
      const lines = [line1, line2];
      for (let row = 0; row < ROWS; row++) {
        const bytes = encodeText(lines[row]);
        const key = bytes.join(',');
        if (this.#lines[row] === key) {
          continue;
        }
        this.#lines[row] = null; // unknown until fully written
        await this.#command(SET_DDRAM | (row === 0 ? 0x00 : 0x40));
        for (const byte of bytes) {
          await this.#send(LCD_TEXT_ADDRESS, DATA, byte);
        }
        this.#lines[row] = key;
      }
    });
  }
}
