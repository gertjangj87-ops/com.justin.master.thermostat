import { describe, expect, it, vi } from 'vitest';
import {
  calculateAverageTemperature,
  clampTargetTemperature,
  evaluateCoolingDemand,
  findDuplicateDeviceAssignments,
  isClimateRelevantDevice,
  isOwnAppDevice,
  sanitizeBindings,
  shouldAcceptExternalTargetTemp,
  supportsCoolThermostatMode,
  ThermostatController,
} from '../lib/ThermostatController';
import { ClimateDeviceInfo, DeviceGateway, ThermostatBindings } from '../lib/types';

function makeDevice(overrides: Partial<ClimateDeviceInfo> & { id: string }): ClimateDeviceInfo {
  return {
    name: overrides.id,
    zoneId: 'zone-1',
    zoneName: 'Living Room',
    class: 'thermostat',
    driverId: 'homey:app:com.vendor.climate',
    available: true,
    capabilities: ['target_temperature', 'measure_temperature'],
    capabilitiesObj: {
      target_temperature: { min: 5, max: 30, step: 0.5, value: 20 },
    },
    isClimateRelevant: true,
    ...overrides,
  };
}

function makeMockGateway(devices: ClimateDeviceInfo[]) {
  const byId = new Map(devices.map((d) => [d.id, d]));
  const calls: Array<{ deviceId: string; capabilityId: string; value: unknown }> = [];
  const failingDevices = new Set<string>();

  const gateway: DeviceGateway = {
    getDevice: vi.fn(async (id: string) => byId.get(id) ?? null),
    setCapabilityValue: vi.fn(async (deviceId: string, capabilityId: string, value: unknown) => {
      if (failingDevices.has(deviceId)) {
        throw new Error(`Device ${deviceId} offline`);
      }
      calls.push({ deviceId, capabilityId, value });
    }),
  };

  return { gateway, calls, failingDevices };
}

const silentLogger = {
  log: vi.fn(),
  error: vi.fn(),
};

describe('clampTargetTemperature', () => {
  it('clamps values to min/max and rounds to device step', () => {
    expect(clampTargetTemperature(15, { min: 18, max: 30, step: 1 })).toBe(18);
    expect(clampTargetTemperature(34, { min: 18, max: 30, step: 1 })).toBe(30);
    expect(clampTargetTemperature(21.3, { min: 16, max: 30, step: 0.5 })).toBe(21.5);
    expect(clampTargetTemperature(21.2, { min: 16, max: 30, step: 0.5 })).toBe(21);
    expect(clampTargetTemperature(21.6, { min: 18, max: 30, step: 1 })).toBe(22);
  });

  it('returns rounded value when capability descriptor is missing', () => {
    expect(clampTargetTemperature(20.5)).toBe(20.5);
  });
});

describe('helper utilities', () => {
  it('identifies climate-relevant devices and excludes own app devices', () => {
    expect(isClimateRelevantDevice('airconditioning', ['onoff'])).toBe(true);
    expect(isClimateRelevantDevice('socket', ['onoff'])).toBe(false);
    expect(isClimateRelevantDevice('other', ['target_temperature'])).toBe(true);
    expect(isClimateRelevantDevice('other', ['onoff'], 'Airco CR SK')).toBe(true);
    // Devices without any selectable base capability should not appear as climate-relevant
    expect(isClimateRelevantDevice('other', ['target_temperature.heating'])).toBe(false);
    expect(isClimateRelevantDevice('thermostat', ['thermostat_mode'])).toBe(false);
    expect(isClimateRelevantDevice('other', ['alarm_battery'], 'Airco Sensor')).toBe(false);

    expect(isOwnAppDevice('homey:app:com.venuspilot.master.thermostat:virtual-thermostat')).toBe(true);
    expect(isOwnAppDevice('homey:app:com.venuspilot.master.thermostat')).toBe(true);
    expect(isOwnAppDevice('homey:app:com.venuspilot.master.thermostat.extra:virtual-thermostat')).toBe(false);
    expect(isOwnAppDevice('homey:app:com.tado:thermostat')).toBe(false);
  });

  it('sanitizes bindings and strips duplicates & excluded IDs', () => {
    const clean = sanitizeBindings(
      {
        heatingDeviceIds: ['h1', 'h1', 'self-id', ' '],
        coolingDeviceIds: ['c1', 'c2'],
        sensorDeviceIds: ['s1'],
      },
      new Set(['self-id']),
    );
    expect(clean).toEqual({
      heatingDeviceIds: ['h1'],
      coolingDeviceIds: ['c1', 'c2'],
      sensorDeviceIds: ['s1'],
    });
  });

  it('checks whether thermostat_mode supports cool', () => {
    const reversibleAc = makeDevice({
      id: 'ac-1',
      capabilities: ['onoff', 'target_temperature', 'thermostat_mode'],
      capabilitiesObj: {
        thermostat_mode: { values: [{ id: 'heat' }, { id: 'cool' }, { id: 'off' }] },
      },
    });
    const heatOnly = makeDevice({
      id: 'trv-1',
      capabilities: ['target_temperature', 'thermostat_mode'],
      capabilitiesObj: {
        thermostat_mode: { values: [{ id: 'heat' }, { id: 'off' }] },
      },
    });
    expect(supportsCoolThermostatMode(reversibleAc)).toBe(true);
    expect(supportsCoolThermostatMode(heatOnly)).toBe(false);
  });

  it('averages valid numeric temperature readings', () => {
    expect(calculateAverageTemperature([20.2, 21.3, null, undefined])).toBe(20.8);
    expect(calculateAverageTemperature([null, undefined])).toBeNull();
  });

  it('detects duplicate heating/cooling assignments across virtual thermostats', () => {
    const duplicates = findDuplicateDeviceAssignments([
      {
        name: 'Living Room East',
        bindings: { heatingDeviceIds: ['h1'], coolingDeviceIds: ['ac1'], sensorDeviceIds: ['s1'] },
      },
      {
        name: 'Living Room West',
        bindings: { heatingDeviceIds: ['h2'], coolingDeviceIds: ['ac1'], sensorDeviceIds: ['s1'] },
      },
    ]);
    // Shared temperature sensors are fine; only shared heating/cooling devices warn
    expect(duplicates).toEqual({
      ac1: ['Living Room East', 'Living Room West'],
    });
  });
});

describe('ThermostatController seasonal routing', () => {
  const heater = makeDevice({
    id: 'heater-1',
    class: 'heater',
    capabilities: ['onoff', 'target_temperature'],
    capabilitiesObj: {
      target_temperature: { min: 10, max: 28, step: 0.5, value: 19 },
    },
  });

  const ac = makeDevice({
    id: 'ac-1',
    class: 'airconditioning',
    capabilities: ['onoff', 'target_temperature', 'thermostat_mode'],
    capabilitiesObj: {
      target_temperature: { min: 18, max: 30, step: 1, value: 23 },
      thermostat_mode: { value: 'heat', values: [{ id: 'heat' }, { id: 'cool' }] },
    },
  });

  const fanPlug = makeDevice({
    id: 'fan-1',
    class: 'fan',
    capabilities: ['onoff'],
    capabilitiesObj: {},
  });

  const bindings: ThermostatBindings = {
    heatingDeviceIds: ['heater-1'],
    coolingDeviceIds: ['ac-1', 'fan-1'],
    sensorDeviceIds: [],
  };

  it('in HEATING mode sets only target_temperature on heating devices and ignores cooling devices & onoff', async () => {
    const { gateway, calls } = makeMockGateway([heater, ac, fanPlug]);
    const controller = new ThermostatController(gateway, silentLogger);

    await controller.applyTargetTemperature('heat', bindings, 21.5);
    await controller.applyOnOff('heat', bindings, true);

    expect(calls).toEqual([
      { deviceId: 'heater-1', capabilityId: 'target_temperature', value: 21.5 },
    ]);
  });

  it('in COOLING mode controls only cooling devices (thermostat_mode=cool, onoff, clamped target_temperature)', async () => {
    const { gateway, calls } = makeMockGateway([heater, ac, fanPlug]);
    const controller = new ThermostatController(gateway, silentLogger);

    await controller.applyOnOff('cool', bindings, true);
    await controller.applyTargetTemperature('cool', bindings, 16.4); // clamped to 18 for ac-1

    // Devices are dispatched concurrently; verify per-device command ordering and no heating calls
    const acCalls = calls.filter((c) => c.deviceId === 'ac-1');
    const fanCalls = calls.filter((c) => c.deviceId === 'fan-1');
    const heaterCalls = calls.filter((c) => c.deviceId === 'heater-1');

    expect(acCalls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'thermostat_mode', value: 'cool' },
      { deviceId: 'ac-1', capabilityId: 'onoff', value: true },
      { deviceId: 'ac-1', capabilityId: 'thermostat_mode', value: 'cool' },
      { deviceId: 'ac-1', capabilityId: 'target_temperature', value: 18 },
    ]);
    expect(fanCalls).toEqual([
      { deviceId: 'fan-1', capabilityId: 'onoff', value: true },
    ]);
    expect(heaterCalls).toEqual([]);
  });

  it('turns off all cooling devices when transitioning from Cooling to Heating', async () => {
    const { gateway, calls } = makeMockGateway([heater, ac, fanPlug]);
    const controller = new ThermostatController(gateway, silentLogger);

    await controller.turnOffCoolingDevices(['ac-1', 'fan-1', 'ac-1']);

    expect(calls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'onoff', value: false },
      { deviceId: 'fan-1', capabilityId: 'onoff', value: false },
    ]);
  });

  it('isolates failures so one offline device does not block remaining devices', async () => {
    const { gateway, calls, failingDevices } = makeMockGateway([ac, fanPlug]);
    failingDevices.add('ac-1');
    const controller = new ThermostatController(gateway, silentLogger);

    const results = await controller.applyOnOff('cool', bindings, false);

    expect(calls).toEqual([
      { deviceId: 'fan-1', capabilityId: 'onoff', value: false },
    ]);
    expect(results.some((r) => r.deviceId === 'ac-1' && !r.success)).toBe(true);
    expect(results.some((r) => r.deviceId === 'fan-1' && r.success)).toBe(true);
  });

  it('applyCoolingState fetches each device once and avoids duplicate writes', async () => {
    const { gateway, calls } = makeMockGateway([heater, ac, fanPlug]);
    const controller = new ThermostatController(gateway, silentLogger);

    await controller.applyCoolingState(bindings, { on: true, targetTemperature: 16.4 });

    expect(gateway.getDevice).toHaveBeenCalledTimes(2);
    expect(calls.filter((c) => c.deviceId === 'ac-1')).toEqual([
      { deviceId: 'ac-1', capabilityId: 'thermostat_mode', value: 'cool' },
      { deviceId: 'ac-1', capabilityId: 'onoff', value: true },
      { deviceId: 'ac-1', capabilityId: 'target_temperature', value: 18 },
    ]);
    expect(calls.filter((c) => c.deviceId === 'fan-1')).toEqual([
      { deviceId: 'fan-1', capabilityId: 'onoff', value: true },
    ]);

    calls.length = 0;
    await controller.applyCoolingState(bindings, { on: false, targetTemperature: 24 });
    expect(calls).toEqual([
      { deviceId: 'ac-1', capabilityId: 'onoff', value: false },
      { deviceId: 'fan-1', capabilityId: 'onoff', value: false },
    ]);
  });
});

describe('evaluateCoolingDemand', () => {
  it('turns off cooling when room temp reaches or drops below target - hysteresis', () => {
    expect(evaluateCoolingDemand(20.5, 21, 0.5)).toBe('turn_off');
    expect(evaluateCoolingDemand(19.0, 21, 0.5)).toBe('turn_off');
    expect(evaluateCoolingDemand(21.0, 21, 0)).toBe('turn_off');
    // 0.1°C floating-point boundaries
    expect(evaluateCoolingDemand(18.0, 18.1, 0.1)).toBe('turn_off');
  });

  it('turns on cooling when room temp rises to or above target + hysteresis', () => {
    expect(evaluateCoolingDemand(21.5, 21, 0.5)).toBe('turn_on');
    expect(evaluateCoolingDemand(24.0, 21, 0.5)).toBe('turn_on');
    // 0.1°C floating-point boundaries (18.1 + 0.1 === 18.200000000000003 in IEEE-754)
    expect(evaluateCoolingDemand(18.2, 18.1, 0.1)).toBe('turn_on');
    expect(evaluateCoolingDemand(18.4, 18.1, 0.3)).toBe('turn_on');
  });

  it('holds steady inside the hysteresis deadband or when readings are missing', () => {
    expect(evaluateCoolingDemand(21.2, 21, 0.5)).toBe('hold');
    expect(evaluateCoolingDemand(20.8, 21, 0.5)).toBe('hold');
    expect(evaluateCoolingDemand(null, 21, 0.5)).toBe('hold');
    expect(evaluateCoolingDemand(22, null, 0.5)).toBe('hold');
  });
});

describe('shouldAcceptExternalTargetTemp', () => {
  it('accepts changed physical thermostat temperatures outside the echo-guard window', () => {
    expect(
      shouldAcceptExternalTargetTemp({
        incomingValue: 22,
        currentVirtualValue: 20,
        nowMs: 10_000,
        lastOutgoingDispatchMs: 5_000,
      }),
    ).toBe(true);
  });

  it('rejects echoes right after an outgoing dispatch or identical values', () => {
    expect(
      shouldAcceptExternalTargetTemp({
        incomingValue: 22,
        currentVirtualValue: 20,
        nowMs: 6_500,
        lastOutgoingDispatchMs: 5_000,
      }),
    ).toBe(false);

    expect(
      shouldAcceptExternalTargetTemp({
        incomingValue: 20,
        currentVirtualValue: 20,
        nowMs: 10_000,
        lastOutgoingDispatchMs: 0,
      }),
    ).toBe(false);
  });
});
