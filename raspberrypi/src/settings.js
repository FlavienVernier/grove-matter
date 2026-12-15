/** Name of the npm package (must match package.json). */
export const PLUGIN_NAME = 'homebridge-grovepi';

/** Name of the platform, used as "platform" in the Homebridge config. */
export const PLATFORM_NAME = 'GrovePi';

/** I²C address of the GrovePi microcontroller (ATmega328P). */
export const GROVEPI_ADDRESS = 0x04;

/** I²C addresses of the Grove LCD RGB Backlight. */
export const LCD_TEXT_ADDRESS = 0x3e;
/** Backlight controller up to v4 (PCA9633). */
export const LCD_RGB_ADDRESS = 0x62;
/** Backlight controller from v5 on. */
export const LCD_RGB_ADDRESS_V5 = 0x30;

const PLUS_PORTS = Object.freeze({
  label: 'GrovePi+',
  digital: Object.freeze(['D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'A0', 'A1', 'A2']),
  analog: Object.freeze(['A0', 'A1', 'A2']),
  pwm: Object.freeze(['D3', 'D5', 'D6']),
});

/**
 * Grove ports of each board. A0..A2 can also be used as digital ports
 * (Arduino pins 14..16). PWM is only available on D3, D5 and D6.
 */
export const MODELS = Object.freeze({
  'grovepi+': PLUS_PORTS,
  grovepi: Object.freeze({ ...PLUS_PORTS, label: 'GrovePi' }),
  grovepi0: Object.freeze({
    label: 'GrovePi Zero',
    digital: Object.freeze(['D3', 'A0', 'A1', 'A2']),
    analog: Object.freeze(['A0', 'A1', 'A2']),
    pwm: Object.freeze(['D3']),
  }),
});

/** Arduino pin number of a Grove port, for digital and PWM commands. */
export function digitalPin(port) {
  const n = Number(port.slice(1));
  return port[0] === 'A' ? 14 + n : n;
}

/** Analog channel of an A port, for analogRead. */
export function analogChannel(port) {
  return Number(port.slice(1));
}
