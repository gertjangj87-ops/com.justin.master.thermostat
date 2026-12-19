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
    const updated = await getApp(homey).updateThermostatBindings(deviceId, body || {});
    return { deviceId, bindings: updated };
  },
};
