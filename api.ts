import Homey from 'homey';
import { SeasonalThermostatAppContract } from './lib/AppContract';
import {
  HeatPilotHomeState,
  HeatPilotRole,
  HeatPilotSettings,
  HeatPilotThermostatConfig,
  SeasonMode,
  ThermostatBindings,
} from './lib/types';

interface ApiContext<TBody = Record<string, unknown>, TParams = Record<string, string>> {
  homey: Homey.Homey;
  body: TBody;
  params: TParams;
  query: Record<string, string>;
}

function getApp(homey: Homey.Homey): SeasonalThermostatAppContract {
  return homey.app as unknown as SeasonalThermostatAppContract;
}

function validateBindingsPayload(body: unknown): Partial<ThermostatBindings> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Body must be an object with binding device ID arrays.');
  }

  const record = body as Record<string, unknown>;
  const result: Partial<ThermostatBindings> = {};
  const allowedKeys: Array<keyof ThermostatBindings> = [
    'heatingDeviceIds',
    'coolingDeviceIds',
    'sensorDeviceIds',
  ];

  for (const key of allowedKeys) {
    if (record[key] === undefined) continue;
    if (!Array.isArray(record[key]) || !record[key].every((item) => typeof item === 'string')) {
      throw new Error(`Field "${key}" must be an array of device ID strings.`);
    }
    result[key] = record[key] as string[];
  }

  return result;
}

module.exports = {
  async getOverview({ homey }: ApiContext) {
    return getApp(homey).getOverviewPayload();
  },

  async setSeasonMode({ homey, body }: ApiContext<{ mode?: SeasonMode }>) {
    const mode = body?.mode;
    if (mode !== 'heat' && mode !== 'cool') {
      throw new Error('Body must include mode: "heat" | "cool".');
    }
    const activeMode = await getApp(homey).setSeasonMode(mode);
    return { seasonMode: activeMode };
  },

  async updateThermostatBindings({
    homey,
    params,
    body,
  }: ApiContext<Partial<ThermostatBindings>, { deviceId: string }>) {
    const deviceId = params?.deviceId;
    if (!deviceId) {
      throw new Error('Missing deviceId path parameter.');
    }
    const validated = validateBindingsPayload(body);
    const updated = await getApp(homey).updateThermostatBindings(deviceId, validated);
    return { deviceId, bindings: updated };
  },

  async updateHeatPilotSettings({
    homey,
    body,
  }: ApiContext<Partial<HeatPilotSettings>>) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Body must be an object with HeatPilot settings.');
    }
    const updated = await getApp(homey).updateHeatPilotSettings(body);
    return { settings: updated };
  },

  async testHeatPilotConnection({
    homey,
    body,
  }: ApiContext<{ url?: string }>) {
    const urlOverride = typeof body?.url === 'string' ? body.url : undefined;
    return getApp(homey).testHeatPilotConnection(urlOverride);
  },

  async updateThermostatHeatPilotConfig({
    homey,
    params,
    body,
  }: ApiContext<Partial<HeatPilotThermostatConfig>, { deviceId: string }>) {
    const deviceId = params?.deviceId;
    if (!deviceId) {
      throw new Error('Missing deviceId path parameter.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Body must be an object with HeatPilot thermostat settings.');
    }
    const record = body as Record<string, unknown>;
    const payload: Partial<HeatPilotThermostatConfig> = {};

    if (record.role !== undefined) {
      if (record.role !== 'none' && record.role !== 'reference' && record.role !== 'satellite') {
        throw new Error('Field "role" must be "none", "reference", or "satellite".');
      }
      payload.role = record.role as HeatPilotRole;
    }
    if (record.dualAcDeviceIds !== undefined) {
      if (
        !Array.isArray(record.dualAcDeviceIds) ||
        !record.dualAcDeviceIds.every((item) => typeof item === 'string')
      ) {
        throw new Error('Field "dualAcDeviceIds" must be an array of device ID strings.');
      }
      payload.dualAcDeviceIds = record.dualAcDeviceIds as string[];
    }
    if (record.fanCapability !== undefined) {
      if (typeof record.fanCapability !== 'string') {
        throw new Error('Field "fanCapability" must be a string.');
      }
      payload.fanCapability = record.fanCapability;
    }
    if (record.fanQuietValue !== undefined) {
      if (typeof record.fanQuietValue !== 'string') {
        throw new Error('Field "fanQuietValue" must be a string.');
      }
      payload.fanQuietValue = record.fanQuietValue;
    }
    if (record.satelliteActive !== undefined) {
      if (typeof record.satelliteActive !== 'boolean') {
        throw new Error('Field "satelliteActive" must be a boolean.');
      }
      payload.satelliteActive = record.satelliteActive;
    }
    if (record.homeState !== undefined) {
      // ignore unknown keys; homeState is global
      void (record.homeState as HeatPilotHomeState);
    }

    const updated = await getApp(homey).updateThermostatHeatPilotConfig(deviceId, payload);
    return { deviceId, heatpilot: updated };
  },
};
