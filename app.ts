import Homey from 'homey';
import {
  SeasonalThermostatAppContract,
  SeasonSwitchDeviceContract,
  VirtualThermostatDeviceContract,
} from './lib/AppContract';
import { HomeyApiService } from './lib/HomeyApiService';
import {
  findDuplicateDeviceAssignments,
  ThermostatController,
} from './lib/ThermostatController';
import {
  AppOverviewPayload,
  SeasonMode,
  ThermostatBindings,
  ThermostatOverviewItem,
} from './lib/types';

const SETTING_SEASON_MODE = 'season_mode';
const DEFAULT_SEASON_MODE: SeasonMode = 'heat';

class SeasonalVirtualThermostatApp extends Homey.App implements SeasonalThermostatAppContract {
  public homeyApiService!: HomeyApiService;
  public controller!: ThermostatController;
  private seasonChangedTrigger!: Homey.FlowCardTrigger;

  public async onInit(): Promise<void> {
    this.log('Seasonal Virtual Thermostat app initializing...');

    this.homeyApiService = new HomeyApiService(this.homey, {
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
    });

    this.controller = new ThermostatController(this.homeyApiService, {
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
    });

    // Ensure a valid persisted season mode exists
    const stored = this.homey.settings.get(SETTING_SEASON_MODE);
    if (stored !== 'heat' && stored !== 'cool') {
      this.homey.settings.set(SETTING_SEASON_MODE, DEFAULT_SEASON_MODE);
    }

    // Eagerly initialize HomeyAPI (errors are logged and retried lazily if Homey is still booting)
    try {
      await this.homeyApiService.ensureInitialized();
      const discovered = await this.homeyApiService.listSelectableDevices();
      const sample = discovered
        .slice(0, 5)
        .map((d) => `${d.name} [${d.class}: ${d.capabilities.join(',')}]`)
        .join(' | ');
      this.log(
        `Startup device check: ${discovered.length} selectable device(s) on platform=${this.homey.platform} v${this.homey.platformVersion}. Sample: ${sample || 'none'}`,
      );
    } catch (err) {
      this.error('Deferred HomeyAPI initialization or device check failed during startup:', err);
    }

    this.registerFlowCards();
    this.log(`Seasonal Virtual Thermostat initialized (season_mode=${this.getSeasonMode()}).`);
  }

  public getSeasonMode(): SeasonMode {
    const value = this.homey.settings.get(SETTING_SEASON_MODE);
    return value === 'cool' ? 'cool' : 'heat';
  }

  public async setSeasonMode(nextMode: SeasonMode): Promise<SeasonMode> {
    if (nextMode !== 'heat' && nextMode !== 'cool') {
      throw new Error(`Invalid season mode: ${String(nextMode)}`);
    }

    const previousMode = this.getSeasonMode();
    if (previousMode === nextMode) {
      return nextMode;
    }

    this.log(`Switching global season mode: ${previousMode} -> ${nextMode}`);
    this.homey.settings.set(SETTING_SEASON_MODE, nextMode);

    const thermostats = this.getVirtualThermostatDevices();

    // Safety transition: Cooling (Summer) -> Heating (Winter) turns off all opted-in cooling devices
    if (previousMode === 'cool' && nextMode === 'heat') {
      const allCoolingIds = thermostats.flatMap((t) => t.getBindings().coolingDeviceIds);
      if (allCoolingIds.length > 0) {
        this.log(`Turning off ${allCoolingIds.length} opted-in cooling device(s) for Winter transition...`);
        await this.controller.turnOffCoolingDevices(allCoolingIds);
      }
    }

    // Sync all virtual thermostats and optional season-switch tiles
    const resetOnOff = previousMode === 'cool' && nextMode === 'heat';
    await Promise.allSettled([
      ...thermostats.map((device) => device.syncSeasonMode(nextMode, resetOnOff)),
      ...this.getSeasonSwitchDevices().map((device) => device.syncSeasonMode(nextMode)),
    ]);

    // Trigger Flow card
    const label = this.homey.__(`season.${nextMode}`) || (nextMode === 'cool' ? 'Cooling (Summer)' : 'Heating (Winter)');
    try {
      await this.seasonChangedTrigger.trigger({ mode: nextMode, label });
    } catch (err) {
      this.error('Failed to trigger season_mode_changed Flow card:', err);
    }

    return nextMode;
  }

  public async getOverviewPayload(): Promise<AppOverviewPayload> {
    const [devices, ownZoneNames] = await Promise.all([
      this.homeyApiService.listSelectableDevices(),
      this.homeyApiService.getOwnDeviceZoneNames(),
    ]);

    const thermostatDevices = this.getVirtualThermostatDevices();
    const thermostats: ThermostatOverviewItem[] = thermostatDevices.map((device) => {
      const id = device.getThermostatId();
      const targetTemp = device.getCapabilityValue('target_temperature');
      const measureTemp = device.getCapabilityValue('measure_temperature');
      const onoff = device.getCapabilityValue('onoff');

      return {
        deviceId: id,
        name: device.getName(),
        zoneName: ownZoneNames.get(id) || 'Unassigned',
        targetTemperature: typeof targetTemp === 'number' ? targetTemp : null,
        measureTemperature: typeof measureTemp === 'number' ? measureTemp : null,
        onoff: Boolean(onoff),
        bindings: device.getBindings(),
      };
    });

    thermostats.sort((a, b) => {
      const zoneCompare = a.zoneName.localeCompare(b.zoneName);
      if (zoneCompare !== 0) return zoneCompare;
      return a.name.localeCompare(b.name);
    });

    const duplicateAssignments = findDuplicateDeviceAssignments(thermostats);

    return {
      seasonMode: this.getSeasonMode(),
      thermostats,
      devices,
      duplicateAssignments,
    };
  }

  public async updateThermostatBindings(
    thermostatId: string,
    bindings: Partial<ThermostatBindings>,
  ): Promise<ThermostatBindings> {
    const target = this.getVirtualThermostatDevices().find(
      (device) => device.getThermostatId() === thermostatId,
    );

    if (!target) {
      throw new Error(`Virtual thermostat "${thermostatId}" not found.`);
    }

    return target.updateBindings(bindings);
  }

  private registerFlowCards(): void {
    this.seasonChangedTrigger = this.homey.flow.getTriggerCard('season_mode_changed');

    const seasonModeCondition = this.homey.flow.getConditionCard('season_mode_is');
    seasonModeCondition.registerRunListener(async (args: { mode?: SeasonMode }) => {
      return this.getSeasonMode() === args.mode;
    });

    const setSeasonModeAction = this.homey.flow.getActionCard('set_season_mode');
    setSeasonModeAction.registerRunListener(async (args: { mode?: SeasonMode }) => {
      if (args.mode !== 'heat' && args.mode !== 'cool') {
        throw new Error(`Invalid season mode argument: ${String(args.mode)}`);
      }
      await this.setSeasonMode(args.mode);
    });
  }

  private getVirtualThermostatDevices(): VirtualThermostatDeviceContract[] {
    try {
      const driver = this.homey.drivers.getDriver('virtual-thermostat');
      return driver.getDevices() as unknown as VirtualThermostatDeviceContract[];
    } catch {
      return [];
    }
  }

  private getSeasonSwitchDevices(): SeasonSwitchDeviceContract[] {
    try {
      const driver = this.homey.drivers.getDriver('season-switch');
      return driver.getDevices() as unknown as SeasonSwitchDeviceContract[];
    } catch {
      return [];
    }
  }
}

module.exports = SeasonalVirtualThermostatApp;
