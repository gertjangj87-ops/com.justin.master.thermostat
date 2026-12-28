import Homey from 'homey';
import {
  SeasonalThermostatAppContract,
  SeasonSwitchDeviceContract,
  VirtualThermostatDeviceContract,
} from './lib/AppContract';
import { HomeyApiService } from './lib/HomeyApiService';
import { HeatPilotClient } from './lib/HeatPilotClient';
import { HeatPilotCoordinator } from './lib/HeatPilotCoordinator';
import {
  findDuplicateDeviceAssignments,
  ThermostatController,
} from './lib/ThermostatController';
import {
  AppOverviewPayload,
  HeatPilotHealthResponse,
  HeatPilotHomeState,
  HeatPilotMode,
  HeatPilotOverrideMode,
  HeatPilotSettings,
  HeatPilotThermostatConfig,
  SeasonMode,
  ThermostatBindings,
  ThermostatOverviewItem,
} from './lib/types';

const SETTING_SEASON_MODE = 'season_mode';
const DEFAULT_SEASON_MODE: SeasonMode = 'heat';

class SeasonalVirtualThermostatApp extends Homey.App implements SeasonalThermostatAppContract {
  public homeyApiService!: HomeyApiService;
  public controller!: ThermostatController;
  public heatPilot!: HeatPilotCoordinator;
  private seasonChangedTrigger!: Homey.FlowCardTrigger;
  private heatPilotModeChangedTrigger!: Homey.FlowCardTrigger;
  private seasonTransitionQueue: Promise<unknown> = Promise.resolve();

  public async onInit(): Promise<void> {
    this.log('VenusPilot Master Thermostat app initializing...');

    const appId = this.homey.manifest?.id || 'com.venuspilot.master.thermostat';
    this.homeyApiService = new HomeyApiService(this.homey, {
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
    }, appId);

    this.controller = new ThermostatController(this.homeyApiService, {
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
    });

    // Ensure a valid persisted season mode exists
    const stored = this.homey.settings.get(SETTING_SEASON_MODE);
    if (stored !== 'heat' && stored !== 'cool') {
      this.homey.settings.set(SETTING_SEASON_MODE, DEFAULT_SEASON_MODE);
    }

    // Register Flow cards synchronously before any async HomeyAPI warm-up
    this.registerFlowCards();

    // Initialize HeatPilot DUAL coordinator (zero network calls when disabled)
    this.heatPilot = new HeatPilotCoordinator({
      settings: this.homey.settings,
      gateway: this.homeyApiService,
      client: new HeatPilotClient(),
      logger: {
        log: (...args) => this.log(...args),
        error: (...args) => this.error(...args),
      },
      timers: {
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (id) => this.homey.clearTimeout(id),
        setInterval: (fn, ms) => this.homey.setInterval(fn, ms),
        clearInterval: (id) => this.homey.clearInterval(id),
        now: () => Date.now(),
      },
      getSeasonMode: () => this.getSeasonMode(),
      getThermostats: () => this.getVirtualThermostatDevices(),
      getUsersPresence: () => this.homeyApiService.getUsersPresence(),
      subscribeToUserPresence: (cb) => this.homeyApiService.subscribeToUserPresence(cb),
      onModeChanged: async (tokens) => {
        await this.heatPilotModeChangedTrigger.trigger(tokens);
      },
      translate: (key, fallback) => this.translate(key, fallback),
    });

    // Warm up HomeyAPI in the background without blocking app startup
    void this.homeyApiService.ensureInitialized().catch((err) => {
      this.error('Deferred HomeyAPI initialization failed during startup:', err);
    });

    this.heatPilot.start();

    this.log(`VenusPilot Master Thermostat initialized (season_mode=${this.getSeasonMode()}).`);
  }

  public async onUninit(): Promise<void> {
    this.log('VenusPilot Master Thermostat app shutting down...');
    this.heatPilot?.destroy();
    this.homeyApiService?.destroy();
  }

  public getSeasonMode(): SeasonMode {
    const value = this.homey.settings.get(SETTING_SEASON_MODE);
    return value === 'cool' ? 'cool' : 'heat';
  }

  public async setSeasonMode(nextMode: SeasonMode): Promise<SeasonMode> {
    if (nextMode !== 'heat' && nextMode !== 'cool') {
      throw new Error(`Invalid season mode: ${String(nextMode)}`);
    }

    const transition = this.seasonTransitionQueue.then(
      () => this.executeSeasonTransition(nextMode),
      () => this.executeSeasonTransition(nextMode),
    );
    this.seasonTransitionQueue = transition.catch(() => undefined);
    return transition;
  }

  private async executeSeasonTransition(nextMode: SeasonMode): Promise<SeasonMode> {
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
    const syncResults = await Promise.allSettled([
      ...thermostats.map((device) => device.syncSeasonMode(nextMode, resetOnOff)),
      ...this.getSeasonSwitchDevices().map((device) => device.syncSeasonMode(nextMode)),
    ]);
    for (const outcome of syncResults) {
      if (outcome.status === 'rejected') {
        this.error('Failed to sync device during season mode transition:', outcome.reason);
      }
    }

    // Notify HeatPilot coordinator of season transition (after safety cooling shutoff)
    if (this.heatPilot) {
      await this.heatPilot.onSeasonChanged(nextMode);
    }

    // Trigger Flow card
    const fallbackLabel = nextMode === 'cool' ? 'Cooling (Summer)' : 'Heating (Winter)';
    const label = this.translate(`season.${nextMode}`, fallbackLabel);
    try {
      await this.seasonChangedTrigger.trigger({ mode: nextMode, label });
    } catch (err) {
      this.error('Failed to trigger season_mode_changed Flow card:', err);
    }

    return nextMode;
  }

  public async getOverviewPayload(): Promise<AppOverviewPayload> {
    const { devices, ownZoneNames } = await this.homeyApiService.listSelectableDevicesAndOwnZones();

    const thermostatDevices = this.getVirtualThermostatDevices();
    const thermostats: ThermostatOverviewItem[] = thermostatDevices.map((device) => {
      const id = device.getThermostatId();
      const targetTemp = device.getCapabilityValue('target_temperature');
      const measureTemp = device.getCapabilityValue('measure_temperature');
      const onoff = device.getCapabilityValue('onoff');
      const rawHpMode = device.getCapabilityValue('heatpilot_mode');
      const rawHpReason = device.getCapabilityValue('heatpilot_reason');

      return {
        deviceId: id,
        name: device.getName(),
        zoneName: ownZoneNames.get(id) || ownZoneNames.get(device.getId()) || 'Unassigned',
        targetTemperature: typeof targetTemp === 'number' ? targetTemp : null,
        measureTemperature: typeof measureTemp === 'number' ? measureTemp : null,
        onoff: Boolean(onoff),
        bindings: device.getBindings(),
        heatpilot: device.getHeatPilotConfig(),
        heatpilotMode: (typeof rawHpMode === 'string' && rawHpMode ? rawHpMode : 'DISABLED') as HeatPilotMode,
        heatpilotReason: typeof rawHpReason === 'string' ? rawHpReason : '',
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
      heatpilot: {
        settings: this.heatPilot.getSettings(),
        status: this.heatPilot.getStatusSnapshot(),
      },
    };
  }

  public getHeatPilotSettings(): HeatPilotSettings {
    return this.heatPilot.getSettings();
  }

  public async updateHeatPilotSettings(
    partial: Partial<HeatPilotSettings>,
  ): Promise<HeatPilotSettings> {
    return this.heatPilot.updateSettings(partial);
  }

  public async setHeatPilotHomeState(state: HeatPilotHomeState | 'auto'): Promise<HeatPilotHomeState> {
    return this.heatPilot.setHomeState(state);
  }

  public async setHeatPilotOverride(
    mode: HeatPilotOverrideMode,
    durationMinutes = 60,
  ): Promise<void> {
    await this.heatPilot.setOverride(mode, durationMinutes);
  }

  public async testHeatPilotConnection(urlOverride?: string): Promise<HeatPilotHealthResponse> {
    return this.heatPilot.testConnection(urlOverride);
  }

  public hasOtherReferenceThermostat(excludeThermostatId: string): boolean {
    return this.getVirtualThermostatDevices().some(
      (device) =>
        device.getThermostatId() !== excludeThermostatId &&
        device.getHeatPilotConfig().role === 'reference',
    );
  }

  public async updateThermostatHeatPilotConfig(
    thermostatId: string,
    config: Partial<HeatPilotThermostatConfig>,
  ): Promise<HeatPilotThermostatConfig> {
    const target = this.getVirtualThermostatDevices().find(
      (device) => device.getThermostatId() === thermostatId,
    );

    if (!target) {
      throw new Error(`Virtual thermostat "${thermostatId}" not found.`);
    }

    const updated = await target.updateHeatPilotConfig(config);
    await this.heatPilot.onThermostatConfigChanged();
    return updated;
  }

  public notifyHeatPilotStateChanged(): void {
    this.heatPilot?.scheduleEvaluation();
  }

  public async notifyDualDevicesRemoved(deviceIds: string[]): Promise<void> {
    if (this.heatPilot) {
      await this.heatPilot.handleDualDevicesRemoved(deviceIds);
    }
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

    const ownIds = await this.collectOwnDeviceIds();
    return target.updateBindings(bindings, ownIds);
  }

  private async collectOwnDeviceIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const device of this.getVirtualThermostatDevices()) {
      ids.add(device.getThermostatId());
      ids.add(device.getId());
    }
    try {
      const apiOwnIds = await this.homeyApiService.getOwnDeviceIds();
      for (const id of apiOwnIds) {
        ids.add(id);
      }
    } catch (err) {
      this.error('Could not fetch own-app device IDs via HomeyAPI:', err);
    }
    return ids;
  }

  private translate(key: string, fallback: string): string {
    const translated = this.homey.__(key);
    return translated && translated !== key ? translated : fallback;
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

    // HeatPilot Flow cards
    this.heatPilotModeChangedTrigger = this.homey.flow.getTriggerCard('heatpilot_mode_changed');

    const hpModeCondition = this.homey.flow.getConditionCard('heatpilot_mode_is');
    hpModeCondition.registerRunListener(async (args: { mode?: HeatPilotMode }) => {
      return this.heatPilot.getCurrentMode() === args.mode;
    });

    const hpSetHomeStateAction = this.homey.flow.getActionCard('heatpilot_set_home_state');
    hpSetHomeStateAction.registerRunListener(async (args: { state?: HeatPilotHomeState | 'auto' }) => {
      if (!args.state) {
        throw new Error('Missing home state argument.');
      }
      await this.setHeatPilotHomeState(args.state);
    });

    const hpSetSatelliteAction = this.homey.flow.getActionCard('heatpilot_set_satellite_active');
    hpSetSatelliteAction.registerArgumentAutocompleteListener(
      'device',
      async (query: string) => {
        const q = String(query || '').trim().toLowerCase();
        return this.getVirtualThermostatDevices()
          .filter((d) => d.getHeatPilotConfig().role === 'satellite')
          .map((d) => ({
            id: d.getThermostatId(),
            name: d.getName(),
          }))
          .filter((item) => !q || item.name.toLowerCase().includes(q));
      },
    );
    hpSetSatelliteAction.registerRunListener(
      async (args: { device?: { id?: string }; active?: string | boolean }) => {
        const targetId = args.device?.id;
        if (!targetId) {
          throw new Error('Missing satellite thermostat argument.');
        }
        const active = args.active === true || args.active === 'true';
        await this.updateThermostatHeatPilotConfig(targetId, { satelliteActive: active });
      },
    );

    const hpSetOverrideAction = this.homey.flow.getActionCard('heatpilot_set_override');
    hpSetOverrideAction.registerRunListener(
      async (args: { mode?: HeatPilotOverrideMode; duration?: number }) => {
        if (args.mode !== 'DUAL' && args.mode !== 'OFF' && args.mode !== 'AUTO') {
          throw new Error(`Invalid override mode: ${String(args.mode)}`);
        }
        const duration = typeof args.duration === 'number' && Number.isFinite(args.duration)
          ? args.duration
          : 60;
        await this.setHeatPilotOverride(args.mode, duration);
      },
    );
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
