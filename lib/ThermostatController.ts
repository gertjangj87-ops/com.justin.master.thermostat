import {
  CapabilityDescriptor,
  ClimateDeviceInfo,
  DeviceCommandResult,
  DeviceGateway,
  Logger,
  SeasonMode,
  ThermostatBindings,
} from './types';

export const CLIMATE_DEVICE_CLASSES = new Set([
  'thermostat',
  'heater',
  'airconditioning',
  'heatpump',
  'fan',
  'kettle',
  'radiator',
  'boiler',
]);

export const CLIMATE_CAPABILITIES = [
  'target_temperature',
  'thermostat_mode',
  'measure_temperature',
];

const SELECTABLE_CAPABILITIES = [
  'target_temperature',
  'onoff',
  'measure_temperature',
];

const CLIMATE_NAME_PATTERN = /(airco|air\s*con|thermost|heater|verwarm|kachel|radiator|heat\s*pump|warmtepomp|koel|klimaat|climate|hvac)/i;
const FLOAT_EPSILON = 1e-9;

/**
 * Determine if a Homey device is climate-relevant by default in the opt-in picker.
 * Matches climate classes, supported climate capabilities, and common English/Dutch
 * climate device names — only when the device exposes at least one selectable capability
 * (`target_temperature`, `onoff`, or `measure_temperature`).
 * Users can still toggle "Show all devices" to select any other device.
 */
export function isClimateRelevantDevice(
  deviceClass: string,
  capabilities: string[],
  deviceName = '',
): boolean {
  const hasSelectableCapability = capabilities.some((cap) => SELECTABLE_CAPABILITIES.includes(cap));
  if (!hasSelectableCapability) {
    return false;
  }
  if (CLIMATE_DEVICE_CLASSES.has(deviceClass)) {
    return true;
  }
  if (capabilities.some((cap) => CLIMATE_CAPABILITIES.includes(cap))) {
    return true;
  }
  if (deviceName && CLIMATE_NAME_PATTERN.test(deviceName)) {
    return true;
  }
  return false;
}

/**
 * Exclude devices belonging to this app so users cannot bind a virtual thermostat
 * to itself or to another virtual thermostat (preventing infinite control loops).
 */
export function isOwnAppDevice(driverId: string | undefined, appId = 'com.venuspilot.master.thermostat'): boolean {
  if (!driverId) return false;
  const prefix = `homey:app:${appId}`;
  return driverId === prefix || driverId.startsWith(`${prefix}:`);
}

/**
 * Deduplicate and sanitize an array of device IDs.
 */
export function sanitizeDeviceIds(ids: unknown, excludeIds: Set<string> = new Set()): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of ids) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed) || excludeIds.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function sanitizeBindings(
  raw: Partial<ThermostatBindings> | undefined,
  excludeIds: Set<string> = new Set(),
): ThermostatBindings {
  return {
    heatingDeviceIds: sanitizeDeviceIds(raw?.heatingDeviceIds, excludeIds),
    coolingDeviceIds: sanitizeDeviceIds(raw?.coolingDeviceIds, excludeIds),
    sensorDeviceIds: sanitizeDeviceIds(raw?.sensorDeviceIds, excludeIds),
  };
}

/**
 * Clamp and round a target temperature to match a target device's capability limits.
 * Prevents Homey API rejections when e.g. a virtual thermostat is set to 15°C
 * while an AC unit only accepts 18–30°C in 1.0°C steps.
 */
export function clampTargetTemperature(value: number, capability?: CapabilityDescriptor): number {
  let result = value;

  if (typeof capability?.min === 'number' && Number.isFinite(capability.min)) {
    result = Math.max(capability.min, result);
  }
  if (typeof capability?.max === 'number' && Number.isFinite(capability.max)) {
    result = Math.min(capability.max, result);
  }
  if (typeof capability?.step === 'number' && Number.isFinite(capability.step) && capability.step > 0) {
    const base = typeof capability.min === 'number' && Number.isFinite(capability.min) ? capability.min : 0;
    const steps = Math.round((result - base) / capability.step);
    result = base + steps * capability.step;

    // Re-clamp after rounding so floating-point rounding never exceeds bounds
    if (typeof capability.min === 'number' && Number.isFinite(capability.min)) {
      result = Math.max(capability.min, result);
    }
    if (typeof capability.max === 'number' && Number.isFinite(capability.max)) {
      result = Math.min(capability.max, result);
    }
  }

  // Eliminate floating-point noise (e.g. 20.500000000000004)
  return Math.round(result * 100) / 100;
}

/**
 * Check whether a target device supports setting `thermostat_mode` to `'cool'`.
 */
export function supportsCoolThermostatMode(device: ClimateDeviceInfo): boolean {
  if (!device.capabilities.includes('thermostat_mode')) {
    return false;
  }
  const capObj = device.capabilitiesObj?.thermostat_mode;
  if (!capObj?.values || !Array.isArray(capObj.values) || capObj.values.length === 0) {
    // Standard Homey thermostat_mode includes 'cool' when no restricted values array is present
    return true;
  }
  return capObj.values.some((entry) => entry.id === 'cool');
}

/**
 * Calculate the mean temperature from a list of numeric readings, rounded to 0.1°C.
 */
export function calculateAverageTemperature(readings: Array<number | null | undefined>): number | null {
  const valid = readings.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  const sum = valid.reduce((acc, n) => acc + n, 0);
  return Math.round((sum / valid.length) * 10) / 10;
}

export type CoolingDemandAction = 'turn_on' | 'turn_off' | 'hold';

/**
 * Evaluate whether cooling devices should be turned on, turned off, or held steady
 * based on measured room temperature, target temperature, and deadband hysteresis.
 *
 * - When `measured <= target - hysteresis`: cooling is no longer required -> `'turn_off'`
 * - When `measured >= target + hysteresis`: cooling is required -> `'turn_on'`
 * - Inside the deadband (or if readings are missing): `'hold'` to prevent rapid short-cycling
 */
export function evaluateCoolingDemand(
  measuredTemperature: number | null | undefined,
  targetTemperature: number | null | undefined,
  hysteresis = 0.5,
): CoolingDemandAction {
  if (
    typeof measuredTemperature !== 'number' ||
    !Number.isFinite(measuredTemperature) ||
    typeof targetTemperature !== 'number' ||
    !Number.isFinite(targetTemperature)
  ) {
    return 'hold';
  }

  const band = Number.isFinite(hysteresis) && hysteresis >= 0 ? hysteresis : 0.5;

  if (measuredTemperature <= targetTemperature - band + FLOAT_EPSILON) {
    return 'turn_off';
  }
  if (measuredTemperature >= targetTemperature + band - FLOAT_EPSILON) {
    return 'turn_on';
  }
  return 'hold';
}

/**
 * Guard for bidirectional target_temperature sync from a physical device back to the
 * virtual thermostat. Prevents echo loops right after the virtual thermostat itself
 * dispatched a temperature command.
 */
export function shouldAcceptExternalTargetTemp(params: {
  incomingValue: unknown;
  currentVirtualValue: unknown;
  nowMs: number;
  lastOutgoingDispatchMs: number;
  echoGuardMs?: number;
}): params is {
  incomingValue: number;
  currentVirtualValue: unknown;
  nowMs: number;
  lastOutgoingDispatchMs: number;
  echoGuardMs?: number;
} {
  const { incomingValue, currentVirtualValue, nowMs, lastOutgoingDispatchMs, echoGuardMs = 3000 } = params;
  if (typeof incomingValue !== 'number' || !Number.isFinite(incomingValue)) {
    return false;
  }
  if (nowMs - lastOutgoingDispatchMs < echoGuardMs) {
    return false;
  }
  if (typeof currentVirtualValue === 'number' && Math.abs(incomingValue - currentVirtualValue) < 0.01) {
    return false;
  }
  return true;
}

/**
 * Detect physical heating/cooling devices assigned to more than one virtual thermostat
 * so the App Settings overview can surface a clear warning.
 */
export function findDuplicateDeviceAssignments(
  thermostats: Array<{ name: string; bindings: ThermostatBindings }>,
): Record<string, string[]> {
  const map = new Map<string, Set<string>>();

  for (const thermostat of thermostats) {
    const controlledIds = new Set([
      ...thermostat.bindings.heatingDeviceIds,
      ...thermostat.bindings.coolingDeviceIds,
    ]);
    for (const deviceId of controlledIds) {
      if (!map.has(deviceId)) {
        map.set(deviceId, new Set());
      }
      map.get(deviceId)!.add(thermostat.name);
    }
  }

  const duplicates: Record<string, string[]> = {};
  for (const [deviceId, names] of map.entries()) {
    if (names.size > 1) {
      duplicates[deviceId] = Array.from(names).sort((a, b) => a.localeCompare(b));
    }
  }
  return duplicates;
}

/**
 * Pure control coordinator implementing the app's seasonal routing rules:
 * - Global season = 'cool': control ONLY cooling devices (onoff, thermostat_mode='cool', target_temperature)
 * - Global season = 'heat': control ONLY heating devices (target_temperature only; never onoff)
 * - Transition 'cool' -> 'heat': turn OFF (onoff = false) all opted-in cooling devices
 */
export class ThermostatController {
  private readonly gateway: DeviceGateway;
  private readonly logger: Logger;

  constructor(gateway: DeviceGateway, logger: Logger) {
    this.gateway = gateway;
    this.logger = logger;
  }

  /**
   * Apply a target temperature change according to the active global season mode.
   */
  public async applyTargetTemperature(
    seasonMode: SeasonMode,
    bindings: ThermostatBindings,
    temperature: number,
  ): Promise<DeviceCommandResult[]> {
    const targetIds = seasonMode === 'cool'
      ? bindings.coolingDeviceIds
      : bindings.heatingDeviceIds;

    if (targetIds.length === 0) {
      this.logger.log(`[ThermostatController] No ${seasonMode} devices configured; skipping target_temperature.`);
      return [];
    }

    const perDeviceResults = await Promise.allSettled(
      targetIds.map(async (deviceId): Promise<DeviceCommandResult[]> => {
        const results: DeviceCommandResult[] = [];
        const device = await this.gateway.getDevice(deviceId);
        if (!device) {
          this.logger.error(`[ThermostatController] Device ${deviceId} not found.`);
          return [{
            deviceId,
            capabilityId: 'target_temperature',
            value: temperature,
            success: false,
            error: 'Device not found',
          }];
        }

        // In cooling mode, ensure reversible ACs supporting thermostat_mode are in 'cool' mode
        if (seasonMode === 'cool' && supportsCoolThermostatMode(device)) {
          const currentMode = device.capabilitiesObj?.thermostat_mode?.value;
          if (currentMode !== 'cool') {
            results.push(await this.safeSetCapability(deviceId, 'thermostat_mode', 'cool'));
          }
        }

        if (device.capabilities.includes('target_temperature')) {
          const clamped = clampTargetTemperature(
            temperature,
            device.capabilitiesObj?.target_temperature,
          );
          results.push(await this.safeSetCapability(deviceId, 'target_temperature', clamped));
        }

        return results;
      }),
    );

    return this.flattenSettledResults(perDeviceResults);
  }

  /**
   * Apply an on/off toggle according to the active global season mode (B1 direct pass-through).
   * - In Cooling mode: turns opted-in cooling devices on/off (and sets thermostat_mode='cool' when turning on).
   * - In Heating mode: heating devices only use temperature, so on/off is a safe no-op.
   */
  public async applyOnOff(
    seasonMode: SeasonMode,
    bindings: ThermostatBindings,
    on: boolean,
  ): Promise<DeviceCommandResult[]> {
    if (seasonMode !== 'cool') {
      this.logger.log('[ThermostatController] Ignoring onoff in heating mode (heating devices use temperature only).');
      return [];
    }

    if (bindings.coolingDeviceIds.length === 0) {
      this.logger.log('[ThermostatController] No cooling devices configured; skipping onoff.');
      return [];
    }

    const perDeviceResults = await Promise.allSettled(
      bindings.coolingDeviceIds.map(async (deviceId): Promise<DeviceCommandResult[]> => {
        const results: DeviceCommandResult[] = [];
        const device = await this.gateway.getDevice(deviceId);
        if (!device) {
          this.logger.error(`[ThermostatController] Cooling device ${deviceId} not found.`);
          return [{
            deviceId,
            capabilityId: 'onoff',
            value: on,
            success: false,
            error: 'Device not found',
          }];
        }

        if (on && supportsCoolThermostatMode(device)) {
          const currentMode = device.capabilitiesObj?.thermostat_mode?.value;
          if (currentMode !== 'cool') {
            results.push(await this.safeSetCapability(deviceId, 'thermostat_mode', 'cool'));
          }
        }

        if (device.capabilities.includes('onoff')) {
          results.push(await this.safeSetCapability(deviceId, 'onoff', on));
        }

        return results;
      }),
    );

    return this.flattenSettledResults(perDeviceResults);
  }

  /**
   * Apply cooling power and optional target temperature in a single pass per device.
   * - When `on === false`: turns cooling devices off without sending `thermostat_mode` or `target_temperature`.
   * - When `on === true`: ensures `thermostat_mode='cool'` (if supported), turns `onoff=true`,
   *   and sets clamped `target_temperature` (if provided and supported) using a single `getDevice` fetch.
   */
  public async applyCoolingState(
    bindings: ThermostatBindings,
    state: { on: boolean; targetTemperature?: number },
  ): Promise<DeviceCommandResult[]> {
    if (bindings.coolingDeviceIds.length === 0) {
      this.logger.log('[ThermostatController] No cooling devices configured; skipping cooling state update.');
      return [];
    }

    const perDeviceResults = await Promise.allSettled(
      bindings.coolingDeviceIds.map(async (deviceId): Promise<DeviceCommandResult[]> => {
        const results: DeviceCommandResult[] = [];
        const device = await this.gateway.getDevice(deviceId);
        if (!device) {
          this.logger.error(`[ThermostatController] Cooling device ${deviceId} not found.`);
          return [{
            deviceId,
            capabilityId: 'onoff',
            value: state.on,
            success: false,
            error: 'Device not found',
          }];
        }

        if (!state.on) {
          if (device.capabilities.includes('onoff')) {
            results.push(await this.safeSetCapability(deviceId, 'onoff', false));
          }
          return results;
        }

        if (supportsCoolThermostatMode(device)) {
          const currentMode = device.capabilitiesObj?.thermostat_mode?.value;
          if (currentMode !== 'cool') {
            results.push(await this.safeSetCapability(deviceId, 'thermostat_mode', 'cool'));
          }
        }

        if (device.capabilities.includes('onoff')) {
          results.push(await this.safeSetCapability(deviceId, 'onoff', true));
        }

        if (
          typeof state.targetTemperature === 'number' &&
          Number.isFinite(state.targetTemperature) &&
          device.capabilities.includes('target_temperature')
        ) {
          const clamped = clampTargetTemperature(
            state.targetTemperature,
            device.capabilitiesObj?.target_temperature,
          );
          results.push(await this.safeSetCapability(deviceId, 'target_temperature', clamped));
        }

        return results;
      }),
    );

    return this.flattenSettledResults(perDeviceResults);
  }

  /**
   * Safety transition when switching from Cooling (summer) -> Heating (winter):
   * turns off all opted-in cooling devices that support `onoff`.
   */
  public async turnOffCoolingDevices(coolingDeviceIds: string[]): Promise<DeviceCommandResult[]> {
    const uniqueIds = sanitizeDeviceIds(coolingDeviceIds);
    if (uniqueIds.length === 0) {
      return [];
    }

    const perDeviceResults = await Promise.allSettled(
      uniqueIds.map(async (deviceId): Promise<DeviceCommandResult[]> => {
        const device = await this.gateway.getDevice(deviceId);
        if (!device) {
          return [{
            deviceId,
            capabilityId: 'onoff',
            value: false,
            success: false,
            error: 'Device not found',
          }];
        }

        if (!device.capabilities.includes('onoff')) {
          return [];
        }

        return [await this.safeSetCapability(deviceId, 'onoff', false)];
      }),
    );

    return this.flattenSettledResults(perDeviceResults);
  }

  private async safeSetCapability(
    deviceId: string,
    capabilityId: string,
    value: unknown,
  ): Promise<DeviceCommandResult> {
    try {
      await this.gateway.setCapabilityValue(deviceId, capabilityId, value);
      return { deviceId, capabilityId, value, success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[ThermostatController] Failed to set ${capabilityId}=${String(value)} on device ${deviceId}: ${message}`,
      );
      return {
        deviceId,
        capabilityId,
        value,
        success: false,
        error: message,
      };
    }
  }

  private flattenSettledResults(
    settled: PromiseSettledResult<DeviceCommandResult[]>[],
  ): DeviceCommandResult[] {
    const all: DeviceCommandResult[] = [];
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        all.push(...outcome.value);
      } else {
        this.logger.error('[ThermostatController] Unexpected dispatch error:', outcome.reason);
      }
    }
    return all;
  }
}
