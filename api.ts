import Homey from 'homey';
import { SeasonalThermostatAppContract } from './lib/AppContract';
import { SeasonMode, ThermostatBindings } from './lib/types';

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
};
