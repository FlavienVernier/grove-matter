import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import * as hap from '@homebridge/hap-nodejs';

import { PLATFORM_NAME, PLUGIN_NAME } from '../src/settings.js';

/** Just enough of Homebridge's PlatformAccessory for the plugin. */
export class FakePlatformAccessory {
  constructor(displayName, uuid) {
    this.displayName = displayName;
    this.UUID = uuid;
    this.context = {};
    this._associatedHAPAccessory = new hap.Accessory(displayName, uuid);
  }

  getService(type) {
    return this._associatedHAPAccessory.getService(type);
  }

  getServiceById(type, subtype) {
    return this._associatedHAPAccessory.getServiceById(type, subtype);
  }

  addService(...args) {
    return this._associatedHAPAccessory.addService(...args);
  }

  removeService(service) {
    this._associatedHAPAccessory.removeService(service);
  }
}

export class FakeApi extends EventEmitter {
  hap = hap;
  platformAccessory = FakePlatformAccessory;
  registered = [];
  unregistered = [];
  updated = [];

  registerPlatformAccessories(plugin, platform, accessories) {
    assert.equal(plugin, PLUGIN_NAME);
    assert.equal(platform, PLATFORM_NAME);
    this.registered.push(...accessories);
  }

  unregisterPlatformAccessories(plugin, platform, accessories) {
    this.unregistered.push(...accessories);
  }

  updatePlatformAccessories(accessories) {
    this.updated.push(...accessories);
  }
}

/** Stand-ins for the Matter device types (only their name matters here). */
const DEVICE_TYPES = Object.fromEntries([
  'OnOffLight', 'DimmableLight', 'ExtendedColorLight', 'OnOffOutlet', 'Fan', 'ContactSensor', 'LeakSensor',
  'MotionSensor', 'GenericSwitch', 'TemperatureSensor', 'HumiditySensor', 'LightSensor', 'Thermostat',
].map((name) => [name, { name }]));

/**
 * Just enough of Homebridge 2's api.matter: keeps the registered accessories
 * and their state, and lets a test send commands as a controller would.
 */
export class FakeMatterApi {
  uuid = hap.uuid;
  deviceTypes = DEVICE_TYPES;
  types = {
    FanControl: { FanMode: { Off: 0, Low: 1, Medium: 2, High: 3, On: 4 }, FanModeSequence: { OffHigh: 5 } },
    Thermostat: { SystemMode: { Off: 0, Heat: 4 }, ControlSequenceOfOperation: { HeatingOnly: 2 } },
  };
  /** @type {Map<string, object>} uuid -> registered accessory */
  accessories = new Map();
  unregistered = [];
  /** uuid -> "cluster" or "part/cluster" -> attributes */
  state = new Map();
  /** [uuid, 'press' | 'release'] */
  switchEvents = [];
  switch = {
    emit: async (uuid, action) => {
      this.switchEvents.push([uuid, action]);
    },
  };

  async registerPlatformAccessories(plugin, platform, accessories) {
    assert.equal(plugin, PLUGIN_NAME);
    assert.equal(platform, PLATFORM_NAME);
    for (const accessory of accessories) {
      for (const field of ['UUID', 'displayName', 'deviceType', 'manufacturer', 'model', 'serialNumber']) {
        assert.ok(accessory[field], `${field} is required`);
      }
      assert.ok(!this.accessories.has(accessory.UUID), 'UUID registered twice');
      this.accessories.set(accessory.UUID, accessory);
      const state = new Map();
      for (const [cluster, attributes] of Object.entries(accessory.clusters ?? {})) {
        state.set(cluster, { ...attributes });
      }
      for (const part of accessory.parts ?? []) {
        for (const [cluster, attributes] of Object.entries(part.clusters ?? {})) {
          state.set(`${part.id}/${cluster}`, { ...attributes });
        }
      }
      this.state.set(accessory.UUID, state);
    }
  }

  async unregisterPlatformAccessories(plugin, platform, accessories) {
    this.unregistered.push(...accessories.map((a) => a.UUID));
  }

  async updateAccessoryState(uuid, cluster, attributes, partId) {
    const state = this.state.get(uuid);
    assert.ok(state, `no Matter accessory ${uuid}`);
    const key = partId ? `${partId}/${cluster}` : cluster;
    state.set(key, { ...state.get(key), ...attributes });
  }

  async getAccessoryState(uuid, cluster, partId) {
    return this.state.get(uuid)?.get(partId ? `${partId}/${cluster}` : cluster);
  }

  byName(name) {
    return [...this.accessories.values()].find((a) => a.displayName === name);
  }

  /** What a controller does: call the plugin's handler for a command or attribute write. */
  async command(name, cluster, command, args, partId) {
    const accessory = this.byName(name);
    const handlers = partId ? accessory.parts.find((p) => p.id === partId).handlers : accessory.handlers;
    await handlers[cluster][command](args, { uuid: accessory.UUID, partId });
  }

  async get(name, cluster, partId) {
    return this.getAccessoryState(this.byName(name).UUID, cluster, partId);
  }
}
