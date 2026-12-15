/**
 * Thin wrapper around the `i2c-bus` native module.
 *
 * Every transport exposes the same interface, so the rest of the plugin can be
 * tested with a fake one:
 *   write(address, Buffer) -> Promise<void>
 *   read(address, length)  -> Promise<Buffer>
 *   close()                -> Promise<void>
 */

import { access, constants } from 'node:fs/promises';

/**
 * Open /dev/i2c-<bus>.
 *
 * @param {number} busNumber 1 on every Raspberry Pi since the model B rev 2
 */
export async function openI2c(busNumber) {
  let i2c;
  try {
    // i2c-bus is CommonJS: the module object is on `default`.
    i2c = (await import('i2c-bus')).default;
  } catch (error) {
    throw new Error(
      `Unable to load the "i2c-bus" module (${error.message}). `
      + 'Reinstall the plugin on the Raspberry Pi so that it is compiled for this system.',
      { cause: error },
    );
  }

  let bus;
  try {
    // i2c-bus only opens the device on first use: check it now for a clear message.
    await access(`/dev/i2c-${busNumber}`, constants.R_OK | constants.W_OK);
    bus = await i2c.openPromisified(busNumber);
  } catch (error) {
    throw new Error(
      `Unable to open /dev/i2c-${busNumber} (${error.message}). `
      + 'Check that I2C is enabled (sudo raspi-config nonint do_i2c 0) '
      + 'and that the homebridge user is in the "i2c" group.',
      { cause: error },
    );
  }

  return {
    path: `/dev/i2c-${busNumber}`,

    async write(address, buffer) {
      await bus.i2cWrite(address, buffer.length, buffer);
    },

    async read(address, length) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await bus.i2cRead(address, length, buffer);
      return buffer.subarray(0, bytesRead);
    },

    close() {
      return bus.close();
    },
  };
}
