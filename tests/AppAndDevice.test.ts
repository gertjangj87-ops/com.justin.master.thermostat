import { beforeEach, describe, expect, it, vi } from 'vitest';

const createAppAPIMock = vi.fn();

vi.mock('homey', () => {
  class BaseSimpleClass {
    public log = vi.fn();
    public error = vi.fn();
  }

  class MockApp extends BaseSimpleClass {
    public homey: any;
  }

  class MockDevice extends BaseSimpleClass {
    public homey: any;
    private _id = 'homey-device-uuid';
    private _name = 'Living Room';
    private _data: Record<string, any> = { id: 'data-uuid-1' };
    private _store: Record<string, any> = {};
    private _settings: Record<string, any> = {
      minTemperature: 5,
      maxTemperature: 35,
      temperatureStep: 0.5,
      debounceMs: 0,
      autoCoolingOff: true,
      coolingHysteresis: 0.5,
    };
    private _capabilities: Record<string, any> = {
      target_temperature: 20,
      measure_temperature: null,
      onoff: false,
      season_mode_indicator: 'heat',
    };
    public _capabilityListeners: Record<string, (value: any) => Promise<void> | void> = {};
    public _capabilityOptions: Record<string, any> = {};

    public getId() { return this._id; }
    public setIdForTest(id: string) { this._id = id; }
    public getName() { return this._name; }
    public getData() { return this._data; }
    public setDataForTest(data: Record<string, any>) { this._data = data; }
    public getStoreValue(key: string) { return this._store[key]; }
    public async setStoreValue(key: string, value: any) { this._store[key] = value; }
    public getSettings() { return { ...this._settings }; }
    public setSettingsForTest(settings: Record<string, any>) {
      this._settings = { ...this._settings, ...settings };
    }
    public hasCapability(cap: string) { return cap in this._capabilities; }
    public async addCapability(cap: string) { this._capabilities[cap] = null; }
    public getCapabilityValue(cap: string) { return this._capabilities[cap] ?? null; }
    public async setCapabilityValue(cap: string, value: any) { this._capabilities[cap] = value; }
    public async setCapabilityOptions(cap: string, opts: any) { this._capabilityOptions[cap] = opts; }
    public async setSettings(settings: Record<string, any>) {
      this._settings = { ...this._settings, ...settings };
    }
    public registerCapabilityListener(cap: string, fn: (value: any) => Promise<void> | void) {
      this._capabilityListeners[cap] = fn;
    }
  }

  class MockDriver extends BaseSimpleClass {
    public homey: any;
  }

  return {
    default: {
      App: MockApp,
      Device: MockDevice,
      Driver: MockDriver,
    },
  };
});

vi.mock('homey-api', () => ({
  HomeyAPI: {
    createAppAPI: (...args: unknown[]) => createAppAPIMock(...args),
  },
}));

import { HomeyApiService } from '../lib/HomeyApiService';
import { ThermostatController } from '../lib/ThermostatController';
import { ClimateDeviceInfo, DeviceGateway, SeasonMode } from '../lib/types';
import * as VirtualThermostatDeviceNs from '../drivers/virtual-thermostat/device';
import * as SeasonalVirtualThermostatAppNs from '../app';
import * as apiHandlersNs from '../api';

const VirtualThermostatDevice = ((VirtualThermostatDeviceNs as any).default ?? VirtualThermostatDeviceNs) as new () => any;
const SeasonalVirtualThermostatApp = ((SeasonalVirtualThermostatAppNs as any).default ?? SeasonalVirtualThermostatAppNs) as new () => any;
const apiHandlers = ((apiHandlersNs as any).default ?? apiHandlersNs) as {
  getOverview: (ctx: any) => Promise<any>;
  setSeasonMode: (ctx: any) => Promise<any>;
  updateThermostatBindings: (ctx: any) => Promise<any>;
};

function makeDeviceInfo(overrides: Partial<ClimateDeviceInfo> & { id: string }): ClimateDeviceInfo {
  return {
    name: overrides.id,
    zoneId: 'z1',
    zoneName: 'Living Room',
    class: 'airconditioning',
    driverId: 'homey:app:com.vendor:ac',
    available: true,
    capabilities: ['onoff', 'target_temperature', 'thermostat_mode'],
    capabilitiesObj: {
      target_temperature: { min: 16, max: 30, step: 0.5, value: 21 },
      thermostat_mode: { value: 'heat', values: [{ id: 'heat' }, { id: 'cool' }] },
    },
    isClimateRelevant: true,
    ...overrides,
  };
}

function createDeviceHarness(options: {
  seasonMode?: SeasonMode;
  devices?: ClimateDeviceInfo[];
  failingDevices?: Set<string>;
  subscribeMock?: ReturnType<typeof vi.fn>;
} = {}) {
  let seasonMode: SeasonMode = options.seasonMode ?? 'cool';
  const devicesById = new Map((options.devices ?? []).map((d) => [d.id, d]));
  const failing = options.failingDevices ?? new Set<string>();
  const calls: Array<{ deviceId: string; capabilityId: string; value: unknown }> = [];

  const gateway: DeviceGateway = {
    getDevice: vi.fn(async (id: string) => devicesById.get(id) ?? null),
    setCapabilityValue: vi.fn(async (deviceId: string, capabilityId: string, value: unknown) => {
      if (failing.has(deviceId)) {
        throw new Error(`Device ${deviceId} offline`);
      }
      calls.push({ deviceId, capabilityId, value });
    }),
  };

  const controller = new ThermostatController(gateway, { log: vi.fn(), error: vi.fn() });
  const subscribeToCapability = options.subscribeMock ?? vi.fn(async () => null);

  const app = {
    homeyApiService: {
      subscribeToCapability,
    },
    controller,
    getSeasonMode: () => seasonMode,
    setSeasonMode: async (m: SeasonMode) => {
      seasonMode = m;
      return m;
    },
  };

  const device = new VirtualThermostatDevice();
  device.homey = {
    app,
    __: (key: string) => key,
    setTimeout: (fn: (...args: any[]) => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };

  return { device, app, gateway, calls, subscribeToCapability, setSeason: (m: SeasonMode) => { seasonMode = m; } };
}

describe('VirtualThermostatDevice fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('onSettings evaluates cooling demand using event.newSettings rather than stale getSettings()', async () => {
    const ac = makeDeviceInfo({ id: 'ac-1' });
    const { device, calls } = createDeviceHarness({ seasonMode: 'cool', devices: [ac] });
    await device.setStoreValue('bindings', {
      heatingDeviceIds: [],
      coolingDeviceIds: ['ac-1'],
      sensorDeviceIds: [],
    });
    // Start with autoCoolingOff disabled
    device.setSettingsForTest({ autoCoolingOff: false, coolingHysteresis: 0.5 });
    await device.setCapabilityValue('measure_temperature', 24);
    await device.setCapabilityValue('target_temperature', 21);
    await device.setCapabilityValue('onoff', false);
    await device.onInit();

    // Homey calls onSettings BEFORE updating getSettings()
    await device.onSettings({
      oldSettings: { minTemperature: 5, maxTemperature: 35, autoCoolingOff: false, coolingHysteresis: 0.5 },
      newSettings: { minTemperature: 5, maxTemperature: 35, autoCoolingOff: true, coolingHysteresis: 0.5 },
      changedKeys: ['autoCoolingOff'],
    });

    expect(calls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'thermostat_mode', value: 'cool' },
      { deviceId: 'ac-1', capabilityId: 'onoff', value: true },
      { deviceId: 'ac-1', capabilityId: 'target_temperature', value: 21 },
    ]);
    expect(device.getCapabilityValue('onoff')).toBe(true);
  });

  it('rejects toggling onoff in Heating mode so tile does not falsely turn ON', async () => {
    const { device } = createDeviceHarness({ seasonMode: 'heat' });
    await device.onInit();

    await expect(device._capabilityListeners.onoff(true)).rejects.toThrow(/Cooling \(Summer\) mode/i);
  });

  it('in Cooling mode with autoCoolingOff, avoids waking AC when turn_off and avoids duplicate writes when turn_on', async () => {
    const ac = makeDeviceInfo({ id: 'ac-1' });
    const { device, gateway, calls } = createDeviceHarness({ seasonMode: 'cool', devices: [ac] });
    await device.setStoreValue('bindings', {
      heatingDeviceIds: [],
      coolingDeviceIds: ['ac-1'],
      sensorDeviceIds: [],
    });
    await device.setCapabilityValue('measure_temperature', 20);
    await device.setCapabilityValue('onoff', true);
    await device.onInit();

    // Raise target to 24 when room is 20 -> turn_off ONLY (no thermostat_mode/target_temperature wake-up)
    await device._capabilityListeners.target_temperature(24);
    await new Promise((r) => setTimeout(r, 10));

    expect(calls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'onoff', value: false },
    ]);
    expect(device.getCapabilityValue('onoff')).toBe(false);

    // Now lower target to 18 when room is 20 -> single getDevice pass & single write per capability
    calls.length = 0;
    (gateway.getDevice as ReturnType<typeof vi.fn>).mockClear();
    await device._capabilityListeners.target_temperature(18);
    await new Promise((r) => setTimeout(r, 10));

    expect(gateway.getDevice).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'thermostat_mode', value: 'cool' },
      { deviceId: 'ac-1', capabilityId: 'onoff', value: true },
      { deviceId: 'ac-1', capabilityId: 'target_temperature', value: 18 },
    ]);
    expect(device.getCapabilityValue('onoff')).toBe(true);
  });

  it('does not flip virtual onoff when all cooling commands fail so future sensor readings retry', async () => {
    const ac = makeDeviceInfo({ id: 'ac-1' });
    const failing = new Set(['ac-1']);
    const { device } = createDeviceHarness({
      seasonMode: 'cool',
      devices: [ac],
      failingDevices: failing,
    });
    await device.setStoreValue('bindings', {
      heatingDeviceIds: [],
      coolingDeviceIds: ['ac-1'],
      sensorDeviceIds: [],
    });
    await device.setCapabilityValue('measure_temperature', 26);
    await device.setCapabilityValue('target_temperature', 21);
    await device.setCapabilityValue('onoff', false);
    await device.onInit();

    await device.syncSeasonMode('cool', false);
    expect(device.getCapabilityValue('onoff')).toBe(false);
  });

  it('destroys stale handles when concurrent updateBindings calls overlap and clears measure_temperature when sensors are removed', async () => {
    const handles: Array<{ deviceId: string; cap: string; destroyed: boolean; cb: (v: unknown) => void }> = [];
    let resolveFirstSub!: () => void;

    const subscribeMock = vi.fn(async (deviceId: string, cap: string, cb: (v: unknown) => void) => {
      if (deviceId === 'sensor-old' && cap === 'measure_temperature') {
        await new Promise<void>((resolve) => { resolveFirstSub = resolve; });
      }
      if (cap !== 'measure_temperature') return null;
      const entry = { deviceId, cap, destroyed: false, cb };
      handles.push(entry);
      return {
        currentValue: deviceId === 'sensor-old' ? 19 : 22,
        handle: {
          destroy: () => { entry.destroyed = true; },
        },
      };
    });

    const { device } = createDeviceHarness({ seasonMode: 'heat', subscribeMock });
    await device.onInit();

    // Start first updateBindings and yield a microtask so it enters subscribeToCapability('sensor-old')
    const p1 = device.updateBindings({ sensorDeviceIds: ['sensor-old'] });
    await Promise.resolve();
    // Overlap with second updateBindings for sensor-new
    const p2 = device.updateBindings({ sensorDeviceIds: ['sensor-new'] });
    await p2;

    // Now unblock sensor-old from the superseded call
    resolveFirstSub();
    await p1;

    const oldHandle = handles.find((h) => h.deviceId === 'sensor-old');
    const newHandle = handles.find((h) => h.deviceId === 'sensor-new');
    expect(oldHandle?.destroyed).toBe(true);
    expect(newHandle?.destroyed).toBe(false);
    expect(device.getCapabilityValue('measure_temperature')).toBe(22);

    // Late callback from stale handle must be ignored
    oldHandle!.cb(99);
    expect(device.getCapabilityValue('measure_temperature')).toBe(22);

    // Removing all sensors clears measure_temperature to null
    await device.updateBindings({ sensorDeviceIds: [] });
    expect(device.getCapabilityValue('measure_temperature')).toBeNull();
  });

  it('updateBindings merges omitted fields and excludes own Homey ID and extra own-app IDs', async () => {
    const { device } = createDeviceHarness({ seasonMode: 'heat' });
    device.setIdForTest('homey-self-uuid');
    device.setDataForTest({ id: 'data-self-uuid' });
    await device.onInit();

    await device.updateBindings({
      heatingDeviceIds: ['h1', 'homey-self-uuid', 'data-self-uuid', 'other-own-vt'],
      coolingDeviceIds: ['c1'],
      sensorDeviceIds: ['s1'],
    }, new Set(['other-own-vt']));

    expect(device.getBindings()).toEqual({
      heatingDeviceIds: ['h1'],
      coolingDeviceIds: ['c1'],
      sensorDeviceIds: ['s1'],
    });

    // Partial update must NOT wipe coolingDeviceIds or sensorDeviceIds
    await device.updateBindings({ heatingDeviceIds: ['h2'] });
    expect(device.getBindings()).toEqual({
      heatingDeviceIds: ['h2'],
      coolingDeviceIds: ['c1'],
      sensorDeviceIds: ['s1'],
    });
  });

  it('in Cooling mode does NOT subscribe to heatingDeviceIds target_temperature (prevents heating setback hijack)', async () => {
    const subscribedTargetTempDevices: string[] = [];
    const subscribeMock = vi.fn(async (deviceId: string, cap: string) => {
      if (cap === 'target_temperature') {
        subscribedTargetTempDevices.push(deviceId);
      }
      return null;
    });

    const { device } = createDeviceHarness({ seasonMode: 'cool', subscribeMock });
    await device.setStoreValue('bindings', {
      heatingDeviceIds: ['heater-1'],
      coolingDeviceIds: ['fan-onoff-only'],
      sensorDeviceIds: [],
    });
    await device.onInit();

    expect(subscribedTargetTempDevices).toEqual(['fan-onoff-only']);
    expect(subscribedTargetTempDevices).not.toContain('heater-1');
  });

  it('auto-adds heatpilot_mode & heatpilot_reason onInit, rejects duplicate reference role, and ignores cooling AC in Winter two-way sync', async () => {
    const subscribedTargetTempDevices: string[] = [];
    const subscribeMock = vi.fn(async (deviceId: string, cap: string) => {
      if (cap === 'target_temperature') subscribedTargetTempDevices.push(deviceId);
      return null;
    });

    const { device, app } = createDeviceHarness({ seasonMode: 'heat', subscribeMock });
    (app as any).hasOtherReferenceThermostat = vi.fn(() => true);
    (app as any).notifyDualDevicesRemoved = vi.fn(async () => undefined);
    (app as any).notifyHeatPilotStateChanged = vi.fn();

    await device.setStoreValue('bindings', {
      heatingDeviceIds: ['eneco-living'],
      coolingDeviceIds: ['ac-living'],
      sensorDeviceIds: [],
    });

    await device.onInit();

    // Auto-added HeatPilot capabilities
    expect(device.hasCapability('heatpilot_mode')).toBe(true);
    expect(device.hasCapability('heatpilot_reason')).toBe(true);
    expect(device.getCapabilityValue('heatpilot_mode')).toBe('DISABLED');

    // In Winter mode, cooling AC must NEVER be subscribed for target_temperature two-way sync
    expect(subscribedTargetTempDevices).toEqual(['eneco-living']);
    expect(subscribedTargetTempDevices).not.toContain('ac-living');

    // Duplicate reference role must be rejected in onSettings AND updateHeatPilotConfig
    await expect(
      device.onSettings({
        oldSettings: { minTemperature: 5, maxTemperature: 35, heatpilot_role: 'none' },
        newSettings: { minTemperature: 5, maxTemperature: 35, heatpilot_role: 'reference' },
        changedKeys: ['heatpilot_role'],
      }),
    ).rejects.toThrow(/reference room/i);

    await expect(device.updateHeatPilotConfig({ role: 'reference' })).rejects.toThrow(/reference room/i);
  });
});

describe('SeasonalVirtualThermostatApp & HomeyApiService & API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers Flow cards synchronously, serializes concurrent setSeasonMode, and destroys API on onUninit', async () => {
    const destroySpy = vi.fn();
    createAppAPIMock.mockResolvedValue({
      destroy: destroySpy,
      zones: { getZones: vi.fn(async () => ({ z1: { id: 'z1', name: 'Living' } })) },
      devices: {
        getDevices: vi.fn(async () => ({
          ext1: { id: 'ext1', name: 'AC', zone: 'z1', class: 'airconditioning', driverId: 'homey:app:com.vendor:ac', capabilities: ['onoff'] },
          own1: { id: 'own1', name: 'VT', zone: 'z1', class: 'thermostat', driverId: 'homey:app:com.venuspilot.master.thermostat:virtual-thermostat', data: { id: 'vt-1' }, capabilities: ['target_temperature'] },
        })),
        getDevice: vi.fn(async () => ({ id: 'ext1', name: 'AC', zone: 'z1', class: 'airconditioning', driverId: 'homey:app:com.vendor:ac', capabilities: ['onoff'] })),
        setCapabilityValue: vi.fn(async () => undefined),
      },
    });

    const settingsStore = new Map<string, any>([['season_mode', 'cool']]);
    const syncHistory: SeasonMode[] = [];
    let releaseTurnOff!: () => void;

    const fakeVt = {
      getThermostatId: () => 'vt-1',
      getId: () => 'own1',
      getName: () => 'VT',
      getBindings: () => ({ heatingDeviceIds: [], coolingDeviceIds: ['ext1'], sensorDeviceIds: [] }),
      getCapabilityValue: () => 20,
      updateBindings: vi.fn(async (b: any) => b),
      syncSeasonMode: vi.fn(async (mode: SeasonMode) => { syncHistory.push(mode); }),
      getHeatPilotConfig: () => ({
        role: 'none' as const,
        dualAcDeviceIds: [],
        fanCapability: '',
        fanQuietValue: '',
        satelliteActive: true,
      }),
      updateHeatPilotConfig: vi.fn(async (c: any) => c),
      setHeatPilotStatus: vi.fn(async () => undefined),
    };

    const triggerCard = { trigger: vi.fn(async () => undefined) };
    const conditionCard = { registerRunListener: vi.fn() };
    const actionCard = {
      registerRunListener: vi.fn(),
      registerArgumentAutocompleteListener: vi.fn(),
    };

    const app = new SeasonalVirtualThermostatApp();
    app.homey = {
      manifest: { id: 'com.venuspilot.master.thermostat' },
      settings: {
        get: (k: string) => settingsStore.get(k),
        set: (k: string, v: any) => settingsStore.set(k, v),
      },
      flow: {
        getTriggerCard: vi.fn(() => triggerCard),
        getConditionCard: vi.fn(() => conditionCard),
        getActionCard: vi.fn(() => actionCard),
      },
      drivers: {
        getDriver: (id: string) => ({
          getDevices: () => (id === 'virtual-thermostat' ? [fakeVt] : []),
        }),
      },
      setTimeout: (fn: (...args: any[]) => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      setInterval: (fn: (...args: any[]) => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
      __: (key: string) => key,
    };

    await app.onInit();
    expect(conditionCard.registerRunListener).toHaveBeenCalledTimes(2);
    expect(actionCard.registerRunListener).toHaveBeenCalledTimes(3);

    // Make turnOffCoolingDevices slow to test concurrency serialization
    vi.spyOn(app.controller, 'turnOffCoolingDevices').mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseTurnOff = () => resolve([]);
      }),
    );

    const t1 = app.setSeasonMode('heat');
    const t2 = app.setSeasonMode('cool');
    await new Promise((r) => setTimeout(r, 5));
    releaseTurnOff();
    await Promise.all([t1, t2]);

    // Transitions ran strictly in order: heat then cool, ending in cool
    expect(app.getSeasonMode()).toBe('cool');
    expect(syncHistory).toEqual(['heat', 'cool']);

    // Single-pass overview fetch
    const overview = await app.getOverviewPayload();
    expect(overview.devices).toHaveLength(1);
    expect(overview.thermostats[0].zoneName).toBe('Living');

    await app.onUninit();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it('HomeyApiService.listSelectableDevicesAndOwnZones fetches devices once and collects own IDs', async () => {
    const getDevices = vi.fn(async () => ({
      d1: { id: 'd1', name: 'Heater', zone: 'z1', class: 'heater', driverId: 'homey:app:com.vendor:h', capabilities: ['target_temperature'] },
      d2: { id: 'd2', name: 'My VT', zone: 'z1', class: 'thermostat', driverId: 'homey:app:com.venuspilot.master.thermostat:virtual-thermostat', data: { id: 'vt-data-1' }, capabilities: ['target_temperature'] },
    }));
    const getZones = vi.fn(async () => ({ z1: { id: 'z1', name: 'Office' } }));
    createAppAPIMock.mockResolvedValue({
      devices: { getDevices },
      zones: { getZones },
      destroy: vi.fn(),
    });

    const service = new HomeyApiService({} as any, { log: vi.fn(), error: vi.fn() }, 'com.venuspilot.master.thermostat');
    const res = await service.listSelectableDevicesAndOwnZones();

    expect(getDevices).toHaveBeenCalledTimes(1);
    expect(res.devices.map((d) => d.id)).toEqual(['d1']);
    expect(res.ownZoneNames.get('vt-data-1')).toBe('Office');
    expect(res.ownDeviceIds.has('d2')).toBe(true);
    expect(res.ownDeviceIds.has('vt-data-1')).toBe(true);
  });

  it('api.ts validates updateThermostatBindings payloads', async () => {
    const updateThermostatBindings = vi.fn(async (_id: string, b: any) => b);
    const homey = { app: { updateThermostatBindings } };

    await expect(
      apiHandlers.updateThermostatBindings({ homey, params: { deviceId: 'vt-1' }, body: null, query: {} }),
    ).rejects.toThrow(/Body must be an object/i);

    await expect(
      apiHandlers.updateThermostatBindings({
        homey,
        params: { deviceId: 'vt-1' },
        body: { heatingDeviceIds: [123] },
        query: {},
      }),
    ).rejects.toThrow(/heatingDeviceIds.*array of device ID strings/i);

    const res = await apiHandlers.updateThermostatBindings({
      homey,
      params: { deviceId: 'vt-1' },
      body: { heatingDeviceIds: ['h1'] },
      query: {},
    });
    expect(res).toEqual({ deviceId: 'vt-1', bindings: { heatingDeviceIds: ['h1'] } });
  });
});
