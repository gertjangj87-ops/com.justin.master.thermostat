import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualThermostatDeviceContract } from '../lib/AppContract';
import {
  HeatPilotApiError,
  HeatPilotClient,
  HeatPilotHttpClient,
  normalizeHeatPilotUrl,
  supportsHeatThermostatMode,
} from '../lib/HeatPilotClient';
import {
  deriveHomeStateFromUsers,
  HeatPilotCoordinator,
  HeatPilotModeChangedTokens,
  normalizeHomeState,
  SETTING_HEATPILOT_ACTIVE_DUAL_IDS,
  SETTING_HEATPILOT_DUAL_ACTIVE,
  SETTING_HEATPILOT_ENABLED,
} from '../lib/HeatPilotCoordinator';
import {
  ClimateDeviceInfo,
  DeviceGateway,
  HeatPilotEvaluateResponse,
  HeatPilotMode,
  HeatPilotThermostatConfig,
  HomeyUserPresence,
  SeasonMode,
  ThermostatBindings,
} from '../lib/types';

function makeDevice(overrides: Partial<ClimateDeviceInfo> & { id: string }): ClimateDeviceInfo {
  return {
    name: overrides.id,
    zoneId: 'z1',
    zoneName: 'Living Room',
    class: 'airconditioning',
    driverId: 'homey:app:com.daikin:ac',
    available: true,
    capabilities: ['onoff', 'target_temperature', 'thermostat_mode', 'fan_mode'],
    capabilitiesObj: {
      onoff: { value: false },
      target_temperature: { min: 18, max: 30, step: 1, value: 21 },
      thermostat_mode: { value: 'cool', values: [{ id: 'cool' }, { id: 'heat' }, { id: 'off' }] },
    },
    isClimateRelevant: true,
    supportsHeatMode: true,
    ...overrides,
  };
}

function makeFakeThermostat(opts: {
  id: string;
  name: string;
  temp: number | null;
  target: number | null;
  bindings?: Partial<ThermostatBindings>;
  hp?: Partial<HeatPilotThermostatConfig>;
}) {
  let mode: HeatPilotMode = 'DISABLED';
  let reason = '';
  const bindings: ThermostatBindings = {
    heatingDeviceIds: opts.bindings?.heatingDeviceIds ?? [],
    coolingDeviceIds: opts.bindings?.coolingDeviceIds ?? [],
    sensorDeviceIds: opts.bindings?.sensorDeviceIds ?? [],
  };
  let hpConfig: HeatPilotThermostatConfig = {
    role: opts.hp?.role ?? 'none',
    dualAcDeviceIds: opts.hp?.dualAcDeviceIds ?? [],
    fanCapability: opts.hp?.fanCapability ?? '',
    fanQuietValue: opts.hp?.fanQuietValue ?? '',
    satelliteActive: opts.hp?.satelliteActive ?? true,
  };

  const device: VirtualThermostatDeviceContract & {
    setTemp: (v: number | null) => void;
    setTarget: (v: number | null) => void;
    getMode: () => HeatPilotMode;
    getReason: () => string;
  } = {
    getThermostatId: () => opts.id,
    getId: () => `homey-${opts.id}`,
    getName: () => opts.name,
    getBindings: () => ({
      heatingDeviceIds: [...bindings.heatingDeviceIds],
      coolingDeviceIds: [...bindings.coolingDeviceIds],
      sensorDeviceIds: [...bindings.sensorDeviceIds],
    }),
    updateBindings: vi.fn(async () => bindings),
    syncSeasonMode: vi.fn(async () => undefined),
    getCapabilityValue: (cap: string) => {
      if (cap === 'measure_temperature') return opts.temp;
      if (cap === 'target_temperature') return opts.target;
      if (cap === 'heatpilot_mode') return mode;
      if (cap === 'heatpilot_reason') return reason;
      return null;
    },
    getHeatPilotConfig: () => ({ ...hpConfig, dualAcDeviceIds: [...hpConfig.dualAcDeviceIds] }),
    updateHeatPilotConfig: vi.fn(async (partial) => {
      hpConfig = { ...hpConfig, ...partial };
      return hpConfig;
    }),
    setHeatPilotStatus: vi.fn(async (m: HeatPilotMode, r: string) => {
      mode = m;
      reason = r;
    }),
    setTemp: (v) => { opts.temp = v; },
    setTarget: (v) => { opts.target = v; },
    getMode: () => mode,
    getReason: () => reason,
  };

  return device;
}

function makeDualResponse(overrides: Partial<HeatPilotEvaluateResponse> = {}): HeatPilotEvaluateResponse {
  return {
    timestamp_utc: '2027-01-02T14:00:00Z',
    dry_run: false,
    mode: 'DUAL',
    reason_code: 'dual_economical',
    reason: 'AC 60% cheaper than district heating',
    ac_enabled: true,
    ac_target_c: 19.4,
    blocking_room: null,
    satellite_decisions: [],
    ...overrides,
  };
}

function createHarness(opts: {
  initialSettings?: Record<string, unknown>;
  seasonMode?: SeasonMode;
  devices?: ClimateDeviceInfo[];
  thermostats?: VirtualThermostatDeviceContract[];
  evaluateMock?: ReturnType<typeof vi.fn>;
  checkHealthMock?: ReturnType<typeof vi.fn>;
  users?: HomeyUserPresence[];
  nowMs?: number;
} = {}) {
  const store = new Map<string, unknown>(Object.entries(opts.initialSettings ?? {}));
  let seasonMode: SeasonMode = opts.seasonMode ?? 'heat';
  let currentNow = opts.nowMs ?? 1_700_000_000_000;
  const devicesById = new Map((opts.devices ?? []).map((d) => [d.id, d]));
  const calls: Array<{ deviceId: string; capabilityId: string; value: unknown }> = [];
  const modeTriggers: HeatPilotModeChangedTokens[] = [];

  const gateway: DeviceGateway = {
    getDevice: vi.fn(async (id: string) => devicesById.get(id) ?? null),
    setCapabilityValue: vi.fn(async (deviceId: string, capabilityId: string, value: unknown) => {
      calls.push({ deviceId, capabilityId, value });
      const dev = devicesById.get(deviceId);
      if (dev) {
        dev.capabilitiesObj[capabilityId] = {
          ...(dev.capabilitiesObj[capabilityId] ?? {}),
          value,
        };
      }
    }),
  };

  const evaluateMock = opts.evaluateMock ?? vi.fn(async () => makeDualResponse());
  const checkHealthMock = opts.checkHealthMock ?? vi.fn(async () => ({ status: 'ok', dry_run: true }));
  const setOverrideMock = vi.fn(async () => undefined);

  const client: HeatPilotHttpClient = {
    evaluate: evaluateMock,
    checkHealth: checkHealthMock,
    setOverride: setOverrideMock,
  };

  const usersList = opts.users ?? [
    { id: 'u1', name: 'Alice', enabled: true, present: true, asleep: false },
  ];
  let userUpdateCallback: (() => void) | null = null;

  const coordinator = new HeatPilotCoordinator({
    settings: {
      get: (k) => store.get(k),
      set: (k, v) => { store.set(k, v); },
    },
    gateway,
    client,
    logger: { log: vi.fn(), error: vi.fn() },
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
      now: () => currentNow,
    },
    getSeasonMode: () => seasonMode,
    getThermostats: () => opts.thermostats ?? [],
    getUsersPresence: async () => usersList,
    subscribeToUserPresence: async (cb) => {
      userUpdateCallback = cb;
      return { destroy: () => { userUpdateCallback = null; } };
    },
    onModeChanged: async (tokens) => { modeTriggers.push(tokens); },
    translate: (_k, fallback) => fallback,
    debounceMs: 0,
    startupDelayMs: 0,
  });

  return {
    coordinator,
    store,
    calls,
    gateway,
    evaluateMock,
    checkHealthMock,
    setOverrideMock,
    modeTriggers,
    setSeason: (m: SeasonMode) => { seasonMode = m; },
    advanceNow: (ms: number) => { currentNow += ms; },
    triggerUserUpdate: () => { userUpdateCallback?.(); },
  };
}

describe('HeatPilotClient & helpers', () => {
  it('normalizes URLs and validates schemes', () => {
    expect(normalizeHeatPilotUrl('http://192.168.1.62:8090///')).toBe('http://192.168.1.62:8090');
    expect(() => normalizeHeatPilotUrl('')).toThrow(HeatPilotApiError);
    expect(() => normalizeHeatPilotUrl('ftp://192.168.1.62')).toThrow(HeatPilotApiError);
  });

  it('checks supportsHeatThermostatMode accurately', () => {
    expect(supportsHeatThermostatMode(['onoff'])).toBe(false);
    expect(
      supportsHeatThermostatMode(['thermostat_mode'], { values: [{ id: 'cool' }, { id: 'off' }] }),
    ).toBe(false);
    expect(
      supportsHeatThermostatMode(['thermostat_mode'], { values: [{ id: 'cool' }, { id: 'heat' }] }),
    ).toBe(true);
    expect(supportsHeatThermostatMode(['thermostat_mode'], {})).toBe(true);
  });

  it('sends X-API-Key on evaluate and handles non-200 HTTP errors', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'GET') {
        return new Response(JSON.stringify({ status: 'ok', dry_run: true }), { status: 200 });
      }
      const headers = init?.headers as Record<string, string>;
      if (headers['X-API-Key'] !== 'secret') {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(JSON.stringify(makeDualResponse({ dry_run: true })), { status: 200 });
    });

    const client = new HeatPilotClient(fetchMock as unknown as typeof fetch, 5000);
    const health = await client.checkHealth('http://192.168.1.62:8090/');
    expect(health.status).toBe('ok');
    expect(health.dry_run).toBe(true);

    const payload = {
      home_state: 'wakker' as const,
      reference_room: { name: 'Living Room', temp_c: 19.6, target_c: 20.5 },
      satellite_rooms: [],
    };
    await expect(client.evaluate('http://192.168.1.62:8090', 'wrong', payload)).rejects.toMatchObject({
      statusCode: 401,
    });

    const ok = await client.evaluate('http://192.168.1.62:8090', 'secret', payload);
    expect(ok.mode).toBe('DUAL');
    expect(ok.dry_run).toBe(true);
  });
});

describe('HeatPilotCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('makes zero network calls when heatpilot_enabled is false', async () => {
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { heatingDeviceIds: ['eneco-1'], coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });
    const { coordinator, evaluateMock, calls } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: false },
      thermostats: [ref],
    });

    coordinator.start();
    await coordinator.evaluateNow();
    expect(evaluateMock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(ref.getMode()).toBe('DISABLED');
    coordinator.destroy();
  });

  it('respects Shadow Mode (dry_run=true): updates SHADOW_DUAL/SHADOW_OFF without touching physical AC', async () => {
    const ac = makeDevice({ id: 'ac-living' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { heatingDeviceIds: ['eneco-1'], coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });
    const evaluateMock = vi.fn(async () => makeDualResponse({ dry_run: true, mode: 'DUAL' }));
    const { coordinator, calls, modeTriggers } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: true },
      devices: [ac],
      thermostats: [ref],
      evaluateMock,
    });

    await coordinator.evaluateNow();
    expect(calls).toEqual([]);
    expect(ref.getMode()).toBe('SHADOW_DUAL');
    expect(modeTriggers).toHaveLength(1);
    expect(modeTriggers[0]).toMatchObject({ mode: 'SHADOW_DUAL', dry_run: true });
    coordinator.destroy();
  });

  it('applies DUAL heating (heat, clamped target, optional quiet fan, onoff=true), skips cool-only ACs, and never touches Eneco', async () => {
    const acLiving = makeDevice({ id: 'ac-living' });
    const coolOnlyAc = makeDevice({
      id: 'ac-cool-only',
      capabilities: ['onoff', 'target_temperature', 'thermostat_mode'],
      capabilitiesObj: {
        thermostat_mode: { value: 'cool', values: [{ id: 'cool' }, { id: 'off' }] },
      },
    });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.6,
      target: 20.5,
      bindings: { heatingDeviceIds: ['eneco-1'], coolingDeviceIds: ['ac-living', 'ac-cool-only'] },
      hp: {
        role: 'reference',
        dualAcDeviceIds: ['ac-living', 'ac-cool-only'],
        fanCapability: 'fan_mode',
        fanQuietValue: 'quiet',
      },
    });
    const sat = makeFakeThermostat({
      id: 'vt-office',
      name: 'Office 1',
      temp: 19.8,
      target: 20.0,
      hp: { role: 'satellite', satelliteActive: true },
    });

    const { coordinator, calls, evaluateMock, store } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: true },
      devices: [acLiving, coolOnlyAc],
      thermostats: [ref, sat],
      evaluateMock: vi.fn(async () => makeDualResponse({ dry_run: false, mode: 'DUAL', ac_target_c: 19.4 })),
    });

    await coordinator.evaluateNow();

    // Verify request payload includes reference + satellite (with auto home_state 'awake' and has_ac=false)
    expect(evaluateMock).toHaveBeenCalledWith(
      'http://192.168.1.62:8090',
      '',
      {
        home_state: 'awake',
        reference_room: { name: 'Living Room', temp_c: 19.6, target_c: 20.5 },
        satellite_rooms: [{ name: 'Office 1', temp_c: 19.8, target_c: 20.0, active: true, has_ac: false }],
      },
      5000,
    );

    // 19.4 clamped to step 1 -> 19; fan_mode -> quiet; cool-only AC skipped; Eneco untouched
    expect(calls).toEqual([
      { deviceId: 'ac-living', capabilityId: 'thermostat_mode', value: 'heat' },
      { deviceId: 'ac-living', capabilityId: 'target_temperature', value: 19 },
      { deviceId: 'ac-living', capabilityId: 'fan_mode', value: 'quiet' },
      { deviceId: 'ac-living', capabilityId: 'onoff', value: true },
    ]);
    expect(ref.getMode()).toBe('DUAL');
    expect(sat.getMode()).toBe('DISABLED');
    expect(store.get(SETTING_HEATPILOT_DUAL_ACTIVE)).toBe(true);

    // Second identical DUAL poll must not resend redundant commands
    calls.length = 0;
    await coordinator.evaluateNow();
    expect(calls).toEqual([]);
    coordinator.destroy();
  });

  it('survives app restart during active DUAL and turns AC off on OFF, while leaving manual AC alone when dualActiveByHeatPilot=false', async () => {
    const ac = makeDevice({ id: 'ac-living' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 20.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });

    // Simulate freshly restarted coordinator with persisted dualActiveByHeatPilot=true
    const { coordinator, calls, store } = createHarness({
      initialSettings: {
        [SETTING_HEATPILOT_ENABLED]: true,
        [SETTING_HEATPILOT_DUAL_ACTIVE]: true,
        [SETTING_HEATPILOT_ACTIVE_DUAL_IDS]: ['ac-living'],
      },
      devices: [ac],
      thermostats: [ref],
      evaluateMock: vi.fn(async () => makeDualResponse({ dry_run: false, mode: 'OFF', ac_enabled: false, reason: 'Sleeping' })),
    });

    await coordinator.evaluateNow();
    expect(calls).toEqual([{ deviceId: 'ac-living', capabilityId: 'onoff', value: false }]);
    expect(store.get(SETTING_HEATPILOT_DUAL_ACTIVE)).toBe(false);
    expect(ref.getMode()).toBe('OFF');

    // Subsequent OFF must NOT touch a manually turned-on AC
    calls.length = 0;
    await coordinator.evaluateNow();
    expect(calls).toEqual([]);
    coordinator.destroy();
  });

  it('watchdog turns off active DUAL AC after 2 consecutive API errors and triggers ERROR Flow only once', async () => {
    const ac = makeDevice({ id: 'ac-living' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });

    const evaluateMock = vi.fn(async () => {
      throw new HeatPilotApiError('Unauthorized', 401, false);
    });

    const { coordinator, calls, modeTriggers, store } = createHarness({
      initialSettings: {
        [SETTING_HEATPILOT_ENABLED]: true,
        [SETTING_HEATPILOT_DUAL_ACTIVE]: true,
        [SETTING_HEATPILOT_ACTIVE_DUAL_IDS]: ['ac-living'],
      },
      devices: [ac],
      thermostats: [ref],
      evaluateMock,
    });

    // 1st failure: below watchdog threshold (no immediate shutoff)
    await coordinator.evaluateNow();
    expect(calls).toEqual([]);
    expect(modeTriggers).toHaveLength(0);

    // 2nd failure: watchdog triggers shutoff + ERROR mode + single Flow trigger
    await coordinator.evaluateNow();
    expect(calls).toEqual([{ deviceId: 'ac-living', capabilityId: 'onoff', value: false }]);
    expect(store.get(SETTING_HEATPILOT_DUAL_ACTIVE)).toBe(false);
    expect(ref.getMode()).toBe('ERROR');
    expect(ref.getReason()).toContain('HTTP 401');
    expect(modeTriggers).toHaveLength(1);
    expect(modeTriggers[0].mode).toBe('ERROR');

    // 3rd failure: no duplicate Flow trigger spam
    await coordinator.evaluateNow();
    expect(modeTriggers).toHaveLength(1);
    coordinator.destroy();
  });

  it('Winter -> Summer stops HeatPilot, sets DISABLED, and resets dualActive without forcing AC off', async () => {
    const ac = makeDevice({ id: 'ac-living' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });

    const { coordinator, calls, store, setSeason } = createHarness({
      initialSettings: {
        [SETTING_HEATPILOT_ENABLED]: true,
        [SETTING_HEATPILOT_DUAL_ACTIVE]: true,
        [SETTING_HEATPILOT_ACTIVE_DUAL_IDS]: ['ac-living'],
      },
      devices: [ac],
      thermostats: [ref],
    });

    setSeason('cool');
    await coordinator.onSeasonChanged('cool');
    expect(calls).toEqual([]);
    expect(store.get(SETTING_HEATPILOT_DUAL_ACTIVE)).toBe(false);
    expect(ref.getMode()).toBe('DISABLED');
    coordinator.destroy();
  });

  it('disabling HeatPilot immediately turns off active DUAL AC', async () => {
    const ac = makeDevice({ id: 'ac-living' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });

    const { coordinator, calls, store } = createHarness({
      initialSettings: {
        [SETTING_HEATPILOT_ENABLED]: true,
        [SETTING_HEATPILOT_DUAL_ACTIVE]: true,
        [SETTING_HEATPILOT_ACTIVE_DUAL_IDS]: ['ac-living'],
      },
      devices: [ac],
      thermostats: [ref],
    });

    await coordinator.updateSettings({ enabled: false });
    expect(calls).toEqual([{ deviceId: 'ac-living', capabilityId: 'onoff', value: false }]);
    expect(store.get(SETTING_HEATPILOT_DUAL_ACTIVE)).toBe(false);
    expect(ref.getMode()).toBe('DISABLED');
    coordinator.destroy();
  });

  it('does not overwrite an AC actively running in cool/dry mode, falls back to ac_fan_mode, and supports POST /api/v1/override', async () => {
    const busyDryAc = makeDevice({
      id: 'ac-dry',
      capabilitiesObj: {
        onoff: { value: true },
        target_temperature: { min: 18, max: 30, step: 1, value: 21 },
        thermostat_mode: { value: 'dry', values: [{ id: 'cool' }, { id: 'dry' }, { id: 'heat' }] },
      },
    });
    const idleAc = makeDevice({ id: 'ac-idle' });
    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-dry', 'ac-idle'] },
      hp: {
        role: 'reference',
        dualAcDeviceIds: ['ac-dry', 'ac-idle'],
        fanCapability: 'fan_mode',
        fanQuietValue: '',
      },
    });

    const { coordinator, calls, setOverrideMock, evaluateMock } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: true },
      devices: [busyDryAc, idleAc],
      thermostats: [ref],
      evaluateMock: vi.fn(async () => makeDualResponse({ dry_run: false, mode: 'DUAL', ac_target_c: 19.5, ac_fan_mode: 'quiet' })),
    });

    await coordinator.updateSettings({ timeoutMs: 3000 });
    await coordinator.evaluateNow();

    // ac-dry (active in dry mode) must be untouched; ac-idle uses ac_fan_mode fallback 'quiet'
    expect(calls.filter((c) => c.deviceId === 'ac-dry')).toEqual([]);
    expect(calls.filter((c) => c.deviceId === 'ac-idle')).toEqual([
      { deviceId: 'ac-idle', capabilityId: 'thermostat_mode', value: 'heat' },
      { deviceId: 'ac-idle', capabilityId: 'target_temperature', value: 20 },
      { deviceId: 'ac-idle', capabilityId: 'fan_mode', value: 'quiet' },
      { deviceId: 'ac-idle', capabilityId: 'onoff', value: true },
    ]);

    // setOverride forwards timeoutMs and immediately re-evaluates
    evaluateMock.mockClear();
    await coordinator.setOverride('OFF', 120);
    expect(setOverrideMock).toHaveBeenCalledWith('http://192.168.1.62:8090', '', 'OFF', 120, 3000);
    expect(evaluateMock).toHaveBeenCalledTimes(1);
    coordinator.destroy();
  });

  it('derives home_state automatically from Homey user presence & sleep states and supports manual override / auto reset', async () => {
    expect(deriveHomeStateFromUsers([
      { id: '1', name: 'A', enabled: true, present: false, asleep: false },
      { id: '2', name: 'B', enabled: true, present: false, asleep: true },
    ])).toBe('away');

    expect(deriveHomeStateFromUsers([
      { id: '1', name: 'A', enabled: true, present: true, asleep: true },
      { id: '2', name: 'B', enabled: true, present: false, asleep: false },
    ])).toBe('asleep');

    expect(deriveHomeStateFromUsers([
      { id: '1', name: 'A', enabled: true, present: true, asleep: true },
      { id: '2', name: 'B', enabled: true, present: true, asleep: false },
    ])).toBe('awake');

    expect(normalizeHomeState('wakker')).toBe('awake');
    expect(normalizeHomeState('slapen')).toBe('asleep');
    expect(normalizeHomeState('afwezig')).toBe('away');
    expect(normalizeHomeState('vakantie')).toBe('vacation');

    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.5,
      target: 20.5,
      bindings: { coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });
    const users: HomeyUserPresence[] = [
      { id: 'u1', name: 'A', enabled: true, present: true, asleep: true },
    ];
    const evaluateMock = vi.fn<HeatPilotHttpClient['evaluate']>(async () => makeDualResponse({ mode: 'OFF', ac_enabled: false }));
    const { coordinator } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: true },
      thermostats: [ref],
      users,
      evaluateMock,
    });

    await coordinator.evaluateNow();
    expect(evaluateMock.mock.calls[0][2].home_state).toBe('asleep');

    // Manual override to vacation
    await coordinator.setHomeState('vacation');
    await coordinator.evaluateNow();
    expect(evaluateMock.mock.calls.at(-1)![2].home_state).toBe('vacation');

    // Switch back to auto -> resumes Homey presence ('asleep')
    await coordinator.setHomeState('auto');
    await coordinator.evaluateNow();
    expect(evaluateMock.mock.calls.at(-1)![2].home_state).toBe('asleep');
    coordinator.destroy();
  });

  it('handles AC-equipped satellite rooms (has_ac=true, AC_ONLY): heats AC to full target, lowers radiator to 15°C, and restores on OFF/watchdog', async () => {
    const acLiving = makeDevice({ id: 'ac-living' });
    const acOffice2 = makeDevice({
      id: 'ac-office2',
      capabilitiesObj: {
        onoff: { value: false },
        target_temperature: { min: 18, max: 30, step: 1, value: 19 },
        thermostat_mode: { value: 'cool', values: [{ id: 'cool' }, { id: 'heat' }, { id: 'off' }] },
      },
    });
    const trvOffice2 = makeDevice({
      id: 'trv-office2',
      class: 'thermostat',
      capabilities: ['target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        target_temperature: { min: 5, max: 30, step: 0.5, value: 20.5 },
      },
      supportsHeatMode: false,
    });

    const ref = makeFakeThermostat({
      id: 'vt-living',
      name: 'Living Room',
      temp: 19.6,
      target: 20.5,
      bindings: { heatingDeviceIds: ['eneco-1'], coolingDeviceIds: ['ac-living'] },
      hp: { role: 'reference', dualAcDeviceIds: ['ac-living'] },
    });
    const satGuard = makeFakeThermostat({
      id: 'vt-office1',
      name: 'Office 1',
      temp: 19.8,
      target: 20.0,
      bindings: { heatingDeviceIds: ['trv-office1'] },
      hp: { role: 'satellite', satelliteActive: true },
    });
    const satAc = makeFakeThermostat({
      id: 'vt-office2',
      name: 'Office 2',
      temp: 18.5,
      target: 20.5,
      bindings: { heatingDeviceIds: ['trv-office2'], coolingDeviceIds: ['ac-office2'] },
      hp: {
        role: 'satellite',
        satelliteActive: true,
        dualAcDeviceIds: ['ac-office2'],
        fanCapability: 'fan_mode',
        fanQuietValue: 'quiet',
      },
    });

    const evaluateMock = vi.fn<HeatPilotHttpClient['evaluate']>(async () => makeDualResponse({
      dry_run: false,
      mode: 'DUAL',
      ac_target_c: 19.5,
      satellite_decisions: [
        {
          name: 'Office 2',
          mode: 'AC_ONLY',
          reason_code: 'ac_only_economical',
          reason: 'AC is 78% cheaper than district heating; room below target',
          ac_enabled: true,
          ac_target_c: 20.5,
          ac_fan_mode: 'quiet',
        },
      ],
    }));

    const { coordinator, calls } = createHarness({
      initialSettings: { [SETTING_HEATPILOT_ENABLED]: true },
      devices: [acLiving, acOffice2, trvOffice2],
      thermostats: [ref, satGuard, satAc],
      evaluateMock,
    });

    await coordinator.evaluateNow();

    // Payload sends has_ac=false for Office 1 and has_ac=true for Office 2
    expect(evaluateMock.mock.calls[0][2].satellite_rooms).toEqual([
      { name: 'Office 1', temp_c: 19.8, target_c: 20.0, active: true, has_ac: false },
      { name: 'Office 2', temp_c: 18.5, target_c: 20.5, active: true, has_ac: true },
    ]);

    // Office 2 AC heated to clamped 20.5 -> 21 (step 1), radiator lowered to 15°C
    expect(calls.filter((c) => c.deviceId === 'ac-office2')).toEqual([
      { deviceId: 'ac-office2', capabilityId: 'thermostat_mode', value: 'heat' },
      { deviceId: 'ac-office2', capabilityId: 'target_temperature', value: 21 },
      { deviceId: 'ac-office2', capabilityId: 'fan_mode', value: 'quiet' },
      { deviceId: 'ac-office2', capabilityId: 'onoff', value: true },
    ]);
    expect(calls.filter((c) => c.deviceId === 'trv-office2')).toEqual([
      { deviceId: 'trv-office2', capabilityId: 'target_temperature', value: 15 },
    ]);
    expect(satAc.getMode()).toBe('AC_ONLY');
    expect(satGuard.getMode()).toBe('DISABLED');

    // Now Office 2 switches to OFF -> AC turns off and radiator restores to 20.5°C
    calls.length = 0;
    evaluateMock.mockResolvedValueOnce(makeDualResponse({
      dry_run: false,
      mode: 'DUAL',
      ac_target_c: 19.5,
      satellite_decisions: [
        {
          name: 'Office 2',
          mode: 'OFF',
          reason_code: 'not_economical',
          reason: 'District heating cheaper',
          ac_enabled: false,
          ac_target_c: null,
        },
      ],
    }));

    await coordinator.evaluateNow();
    expect(calls.filter((c) => c.deviceId === 'ac-office2')).toEqual([
      { deviceId: 'ac-office2', capabilityId: 'onoff', value: false },
    ]);
    expect(calls.filter((c) => c.deviceId === 'trv-office2')).toEqual([
      { deviceId: 'trv-office2', capabilityId: 'target_temperature', value: 20.5 },
    ]);
    expect(satAc.getMode()).toBe('OFF');
    coordinator.destroy();
  });
});
