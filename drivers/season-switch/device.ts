import Homey from 'homey';
import {
  SeasonalThermostatAppContract,
  SeasonSwitchDeviceContract,
} from '../../lib/AppContract';
import { SeasonMode } from '../../lib/types';

class SeasonSwitchDevice extends Homey.Device implements SeasonSwitchDeviceContract {
  private getApp(): SeasonalThermostatAppContract {
    return this.homey.app as unknown as SeasonalThermostatAppContract;
  }

  public async onInit(): Promise<void> {
    this.log('SeasonSwitchDevice initialized');
    const app = this.getApp();

    await this.syncSeasonMode(app.getSeasonMode());

    this.registerCapabilityListener('season_mode', async (value: SeasonMode) => {
      await app.setSeasonMode(value);
    });
  }

  public async syncSeasonMode(mode: SeasonMode): Promise<void> {
    if (this.hasCapability('season_mode')) {
      await this.setCapabilityValue('season_mode', mode).catch(this.error);
    }
  }
}

module.exports = SeasonSwitchDevice;
