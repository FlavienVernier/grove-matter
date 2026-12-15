/**
 * A measuring sensor:
 *  - DHT11 / DHT22 / DHT21 / AM2301: temperature and humidity
 *  - temperature: Grove analog temperature sensor (thermistor)
 *  - light: Grove light sensor, shown as an ambient light sensor
 *
 * The value comes from the controller as:
 *   DHT          {temperature, humidity}
 *   temperature  number (°C)
 *   light        number (lux)
 */
export class SensorAccessory {
  /** Called after each change, set by the platform (LCD). */
  onStatusChange = () => {};

  /**
   * @param {object} platform  the GrovePiPlatform (log, api)
   * @param {object} accessory PlatformAccessory
   * @param {object} entry     normalised sensor config
   * @param {() => any} readValue  current value, null when not read yet
   */
  constructor(platform, accessory, entry, readValue) {
    const { Service, Characteristic } = platform.api.hap;
    const C = Characteristic;
    this.log = platform.log;
    this.entry = entry;
    this.readValue = readValue;
    this.Characteristic = C;
    this.HapStatusError = platform.api.hap.HapStatusError;
    this.HAPStatus = platform.api.hap.HAPStatus;

    const isDht = !['temperature', 'light'].includes(entry.type);
    const wanted = new Set();
    if (isDht || entry.type === 'temperature') {
      wanted.add(Service.TemperatureSensor);
    }
    if (isDht) {
      wanted.add(Service.HumiditySensor);
    }
    if (entry.type === 'light') {
      wanted.add(Service.LightSensor);
    }
    for (const Type of [Service.TemperatureSensor, Service.HumiditySensor, Service.LightSensor]) {
      const stale = !wanted.has(Type) && accessory.getService(Type);
      if (stale) {
        accessory.removeService(stale);
      }
    }

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Seeed / Dexter Industries')
      .setCharacteristic(C.Model, `GrovePi sensor (${entry.type})`)
      .setCharacteristic(C.SerialNumber, `${entry.port}-sensor`);

    const service = (Type) => {
      const s = accessory.getService(Type) ?? accessory.addService(Type, entry.name);
      s.setCharacteristic(C.Name, entry.name);
      return s;
    };

    /** [service, characteristic, value -> characteristic value] */
    this.bindings = [];
    if (wanted.has(Service.TemperatureSensor)) {
      this.bindings.push([service(Service.TemperatureSensor), C.CurrentTemperature, (v) => (isDht ? v.temperature : v)]);
    }
    if (wanted.has(Service.HumiditySensor)) {
      this.bindings.push([service(Service.HumiditySensor), C.CurrentRelativeHumidity, (v) => v.humidity]);
    }
    if (wanted.has(Service.LightSensor)) {
      // HomeKit refuses 0 lux.
      this.bindings.push([service(Service.LightSensor), C.CurrentAmbientLightLevel, (v) => Math.max(0.0001, v)]);
    }

    for (const [s, characteristic, pick] of this.bindings) {
      const ch = s.getCharacteristic(characteristic);
      if (characteristic === C.CurrentTemperature) {
        ch.setProps({ minValue: -40, maxValue: 100 });
      }
      ch.onGet(() => {
        const value = this.readValue();
        if (value === null || value === undefined) {
          throw new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return pick(value);
      });
    }
  }

  init() {
    const value = this.readValue();
    if (value !== null && value !== undefined) {
      this.onChange(value);
    }
  }

  onChange(value) {
    for (const [s, characteristic, pick] of this.bindings) {
      s.updateCharacteristic(characteristic, pick(value));
    }
    this.log.debug(`${this.entry.name}: ${JSON.stringify(value)}`);
    this.onStatusChange();
  }

  /** Text for the LCD. */
  statusText(t) {
    const value = this.readValue();
    if (value === null || value === undefined) {
      return t.unknown;
    }
    if (this.entry.type === 'light') {
      return `${Math.round(value)} lx`;
    }
    if (this.entry.type === 'temperature') {
      return `${value.toFixed(1)}°C`;
    }
    return `${value.temperature.toFixed(1)}°C ${Math.round(value.humidity)}%`;
  }

  dispose() {}
}
