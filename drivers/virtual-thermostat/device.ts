import Homey from 'homey';
import {
  SeasonalThermostatAppContract,
  VirtualThermostatDeviceContract,
} from '../../lib/AppContract';
import { CapabilitySubscriptionHandle } from '../../lib/HomeyApiService';
import {
  calculateAverageTemperature,
  clampTargetTemperature,
  evaluateCoolingDemand,
  sanitizeBindings,
  sanitizeDeviceIds,
  shouldAcceptExternalTargetTemp,
} from '../../lib/ThermostatController';
import {
  HeatPilotMode,
  HeatPilotRole,
  HeatPilotThermostatConfig,
  SeasonMode,
  ThermostatBindings,
} from '../../lib/types';

interface ThermostatDeviceSettings {
  minTemperature?: number;
  maxTemperature?: number;
  temperatureStep?: number;
  debounceMs?: number;
  autoCoolingOff?: boolean;
  coolingHysteresis?: number;
  heatpilot_role?: HeatPilotRole;
  heatpilot_satellite_active?: boolean;
  heatpilot_fan_capability?: string;
  heatpilot_fan_quiet_value?: string;
}

const STORE_KEY_HEATPILOT_DUAL_ACS = 'heatpilotDualAcDeviceIds';

const DEFAULT_TARGET_TEMPERATURE = 20;
const DEFAULT_DEBOUNCE_MS = 400;
const DEFAULT_COOLING_HYSTERESIS = 0.5;
const OUTGOING_ECHO_GUARD_MS = 3000;

class VirtualThermostatDevice extends Homey.Device implements VirtualThermostatDeviceContract {
  private bindings: ThermostatBindings = {
    heatingDeviceIds: [],
    coolingDeviceIds: [],
    sensorDeviceIds: [],
  };

  private heatpilotDualAcDeviceIds: string[] = [];
  private sensorSubscriptions: CapabilitySubscriptionHandle[] = [];
  private targetTempSubscriptions: CapabilitySubscriptionHandle[] = [];
  private sensorReadings: Map<string, number> = new Map();
  private targetTempDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastOutgoingTempDispatchMs = 0;
  private sensorSetupGen = 0;
  private targetTempSetupGen = 0;
  private isDestroyed = false;

  private getApp(): SeasonalThermostatAppContract {
    return this.homey.app as unknown as SeasonalThermostatAppContract;
  }

  private translate(key: string, fallback: string): string {
    const translated = this.homey.__(key);
    return translated && translated !== key ? translated : fallback;
  }

  private buildSelfExcludeIds(extraExcludeIds?: Set<string>): Set<string> {
    const exclude = new Set<string>(extraExcludeIds);
    exclude.add(this.getThermostatId());
    if (typeof this.getId === 'function') {
      const homeyId = this.getId();
      if (homeyId) exclude.add(homeyId);
    }
    return exclude;
  }

  public getThermostatId(): string {
    const data = this.getData() as { id?: string };
    return data?.id || this.getId();
  }

  public getBindings(): ThermostatBindings {
    return {
      heatingDeviceIds: [...this.bindings.heatingDeviceIds],
      coolingDeviceIds: [...this.bindings.coolingDeviceIds],
      sensorDeviceIds: [...this.bindings.sensorDeviceIds],
    };
  }

  public getHeatPilotConfig(): HeatPilotThermostatConfig {
    const settings = this.getSettings() as ThermostatDeviceSettings;
    const rawRole = settings.heatpilot_role;
    const role: HeatPilotRole =
      rawRole === 'reference' || rawRole === 'satellite' ? rawRole : 'none';
    return {
      role,
      dualAcDeviceIds: [...this.heatpilotDualAcDeviceIds],
      fanCapability: typeof settings.heatpilot_fan_capability === 'string'
        ? settings.heatpilot_fan_capability.trim()
        : '',
      fanQuietValue: typeof settings.heatpilot_fan_quiet_value === 'string'
        ? settings.heatpilot_fan_quiet_value.trim()
        : '',
      satelliteActive: settings.heatpilot_satellite_active !== false,
    };
  }

  public async updateHeatPilotConfig(
    partial: Partial<HeatPilotThermostatConfig>,
  ): Promise<HeatPilotThermostatConfig> {
    const app = this.getApp();
    const current = this.getHeatPilotConfig();
    const nextRole: HeatPilotRole =
      partial.role === 'reference' || partial.role === 'satellite' || partial.role === 'none'
        ? partial.role
        : current.role;

    if (nextRole === 'reference' && app.hasOtherReferenceThermostat(this.getThermostatId())) {
      throw new Error(
        this.translate(
          'heatpilot.errors.duplicateReference',
          'Another virtual thermostat is already configured as the HeatPilot reference room. Only one reference room is allowed.',
        ),
      );
    }

    const linkedCoolingSet = new Set(this.bindings.coolingDeviceIds);
    const nextDualIds = partial.dualAcDeviceIds !== undefined
      ? sanitizeDeviceIds(partial.dualAcDeviceIds).filter((id) => linkedCoolingSet.has(id))
      : current.dualAcDeviceIds;

    const removedDualIds: string[] = [];
    if (current.role !== 'none' && nextRole === 'none') {
      removedDualIds.push(...current.dualAcDeviceIds);
    } else if (current.role === 'reference' && nextRole !== 'reference') {
      removedDualIds.push(...current.dualAcDeviceIds);
    } else {
      for (const id of current.dualAcDeviceIds) {
        if (!nextDualIds.includes(id)) {
          removedDualIds.push(id);
        }
      }
    }

    this.heatpilotDualAcDeviceIds = nextDualIds;
    await this.setStoreValue(STORE_KEY_HEATPILOT_DUAL_ACS, nextDualIds);

    const settingsUpdate: Record<string, unknown> = {};
    if (partial.role !== undefined) {
      settingsUpdate.heatpilot_role = nextRole;
    }
    if (partial.satelliteActive !== undefined) {
      settingsUpdate.heatpilot_satellite_active = Boolean(partial.satelliteActive);
    }
    if (partial.fanCapability !== undefined) {
      settingsUpdate.heatpilot_fan_capability = String(partial.fanCapability).trim();
    }
    if (partial.fanQuietValue !== undefined) {
      settingsUpdate.heatpilot_fan_quiet_value = String(partial.fanQuietValue).trim();
    }

    if (Object.keys(settingsUpdate).length > 0 && typeof this.setSettings === 'function') {
      await this.setSettings(settingsUpdate);
    }

    if (removedDualIds.length > 0) {
      await app.notifyDualDevicesRemoved(removedDualIds);
    }

    return this.getHeatPilotConfig();
  }

  public async setHeatPilotStatus(mode: HeatPilotMode, reason: string): Promise<void> {
    if (this.hasCapability('heatpilot_mode') && this.getCapabilityValue('heatpilot_mode') !== mode) {
      await this.setCapabilityValue('heatpilot_mode', mode).catch(this.error);
    }
    if (this.hasCapability('heatpilot_reason') && this.getCapabilityValue('heatpilot_reason') !== reason) {
      await this.setCapabilityValue('heatpilot_reason', reason).catch(this.error);
    }
  }

  public async onInit(): Promise<void> {
    this.isDestroyed = false;
    this.log(`VirtualThermostatDevice "${this.getName()}" initializing...`);

    const storedBindings = this.getStoreValue('bindings') as Partial<ThermostatBindings> | undefined;
    this.bindings = sanitizeBindings(storedBindings, this.buildSelfExcludeIds());

    const storedDualIds = this.getStoreValue(STORE_KEY_HEATPILOT_DUAL_ACS);
    const linkedCoolingSet = new Set(this.bindings.coolingDeviceIds);
    this.heatpilotDualAcDeviceIds = sanitizeDeviceIds(storedDualIds).filter((id) =>
      linkedCoolingSet.has(id),
    );

    // Ensure existing paired devices automatically gain HeatPilot capabilities on upgrade
    if (!this.hasCapability('heatpilot_mode') && typeof this.addCapability === 'function') {
      await this.addCapability('heatpilot_mode').catch(this.error);
    }
    if (!this.hasCapability('heatpilot_reason') && typeof this.addCapability === 'function') {
      await this.addCapability('heatpilot_reason').catch(this.error);
    }

    await this.applyDialOptionsFromSettings(this.getSettings() as ThermostatDeviceSettings);

    if (this.getCapabilityValue('target_temperature') === null) {
      await this.setCapabilityValue('target_temperature', DEFAULT_TARGET_TEMPERATURE).catch(this.error);
    }
    if (this.getCapabilityValue('onoff') === null) {
      await this.setCapabilityValue('onoff', false).catch(this.error);
    }
    if (this.hasCapability('heatpilot_mode') && this.getCapabilityValue('heatpilot_mode') === null) {
      await this.setCapabilityValue('heatpilot_mode', 'DISABLED').catch(this.error);
    }
    if (this.hasCapability('heatpilot_reason') && this.getCapabilityValue('heatpilot_reason') === null) {
      await this.setCapabilityValue('heatpilot_reason', '').catch(this.error);
    }

    const app = this.getApp();
    if (this.hasCapability('season_mode_indicator')) {
      await this.setCapabilityValue('season_mode_indicator', app.getSeasonMode()).catch(this.error);
    }

    this.registerCapabilityListener('target_temperature', async (value: number) => {
      this.scheduleTargetTemperatureDispatch(value);
    });

    this.registerCapabilityListener('onoff', async (value: boolean) => {
      const seasonMode = app.getSeasonMode();
      if (seasonMode !== 'cool') {
        throw new Error(
          this.translate(
            'errors.coolingPowerHeatingMode',
            'Cooling power can only be toggled in Cooling (Summer) mode.',
          ),
        );
      }
      await app.controller.applyOnOff(seasonMode, this.bindings, value);
    });

    await this.setupSubscriptions();
  }

  public async onSettings(event: {
    oldSettings: ThermostatDeviceSettings;
    newSettings: ThermostatDeviceSettings;
    changedKeys: string[];
  }): Promise<void> {
    const min = Number(event.newSettings.minTemperature ?? 5);
    const max = Number(event.newSettings.maxTemperature ?? 35);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
      throw new Error('Minimum temperature must be lower than maximum temperature.');
    }

    const app = this.getApp();
    if (
      event.newSettings.heatpilot_role === 'reference' &&
      typeof app.hasOtherReferenceThermostat === 'function' &&
      app.hasOtherReferenceThermostat(this.getThermostatId())
    ) {
      throw new Error(
        this.translate(
          'heatpilot.errors.duplicateReference',
          'Another virtual thermostat is already configured as the HeatPilot reference room. Only one reference room is allowed.',
        ),
      );
    }

    await this.applyDialOptionsFromSettings(event.newSettings);

    if (
      event.changedKeys.includes('minTemperature') ||
      event.changedKeys.includes('maxTemperature') ||
      event.changedKeys.includes('temperatureStep')
    ) {
      const currentTarget = this.getCapabilityValue('target_temperature');
      if (typeof currentTarget === 'number' && Number.isFinite(currentTarget)) {
        const clamped = this.clampToDialSettings(currentTarget, event.newSettings);
        if (clamped !== currentTarget && this.hasCapability('target_temperature')) {
          await this.setCapabilityValue('target_temperature', clamped).catch(this.error);
        }
      }
    }

    if (
      event.changedKeys.includes('autoCoolingOff') ||
      event.changedKeys.includes('coolingHysteresis')
    ) {
      await this.evaluateAndApplyCoolingDemand(false, undefined, event.newSettings);
    }

    if (
      (event.oldSettings.heatpilot_role === 'reference' || event.oldSettings.heatpilot_role === 'satellite') &&
      event.newSettings.heatpilot_role !== event.oldSettings.heatpilot_role &&
      typeof app.notifyDualDevicesRemoved === 'function'
    ) {
      await app.notifyDualDevicesRemoved(this.heatpilotDualAcDeviceIds);
    }

    if (
      event.changedKeys.some((k) => k.startsWith('heatpilot_')) &&
      typeof app.notifyHeatPilotStateChanged === 'function'
    ) {
      app.notifyHeatPilotStateChanged('device_settings');
    }
  }

  public async updateBindings(
    newBindings: Partial<ThermostatBindings>,
    extraExcludeIds?: Set<string>,
  ): Promise<ThermostatBindings> {
    const merged: ThermostatBindings = {
      heatingDeviceIds: newBindings.heatingDeviceIds !== undefined
        ? newBindings.heatingDeviceIds
        : this.bindings.heatingDeviceIds,
      coolingDeviceIds: newBindings.coolingDeviceIds !== undefined
        ? newBindings.coolingDeviceIds
        : this.bindings.coolingDeviceIds,
      sensorDeviceIds: newBindings.sensorDeviceIds !== undefined
        ? newBindings.sensorDeviceIds
        : this.bindings.sensorDeviceIds,
    };

    const sanitized = sanitizeBindings(merged, this.buildSelfExcludeIds(extraExcludeIds));
    this.bindings = sanitized;
    await this.setStoreValue('bindings', sanitized);
    this.log(`Updated bindings for "${this.getName()}":`, JSON.stringify(sanitized));

    // Prune any HeatPilot DUAL AC IDs that were unlinked from coolingDeviceIds
    const newCoolingSet = new Set(sanitized.coolingDeviceIds);
    const removedDualIds = this.heatpilotDualAcDeviceIds.filter((id) => !newCoolingSet.has(id));
    if (removedDualIds.length > 0) {
      this.heatpilotDualAcDeviceIds = this.heatpilotDualAcDeviceIds.filter((id) => newCoolingSet.has(id));
      await this.setStoreValue(STORE_KEY_HEATPILOT_DUAL_ACS, this.heatpilotDualAcDeviceIds);
      const app = this.getApp();
      if (typeof app.notifyDualDevicesRemoved === 'function') {
        await app.notifyDualDevicesRemoved(removedDualIds);
      }
    }

    await this.setupSubscriptions();
    return this.getBindings();
  }

  public async syncSeasonMode(mode: SeasonMode, resetOnOff = false): Promise<void> {
    if (this.hasCapability('season_mode_indicator')) {
      await this.setCapabilityValue('season_mode_indicator', mode).catch(this.error);
    }
    if (resetOnOff && this.hasCapability('onoff')) {
      await this.setCapabilityValue('onoff', false).catch(this.error);
    }

    // Re-bind leading target_temperature sync for the active season
    await this.setupLeadingTargetTempSync();

    if (mode === 'cool') {
      await this.evaluateAndApplyCoolingDemand(true);
    }
  }

  public async onDeleted(): Promise<void> {
    this.log(`VirtualThermostatDevice "${this.getName()}" deleted; cleaning up subscriptions.`);
    this.cleanupResources();
  }

  public async onUninit(): Promise<void> {
    this.cleanupResources();
  }

  private scheduleTargetTemperatureDispatch(value: number): void {
    if (this.targetTempDebounceTimer) {
      this.homey.clearTimeout(this.targetTempDebounceTimer);
      this.targetTempDebounceTimer = null;
    }

    const settings = this.getSettings() as ThermostatDeviceSettings;
    const rawDelay = typeof settings.debounceMs === 'number' ? settings.debounceMs : DEFAULT_DEBOUNCE_MS;
    const delayMs = Math.max(0, Math.min(3000, rawDelay));

    const execute = async () => {
      if (this.isDestroyed) return;
      const app = this.getApp();
      const seasonMode = app.getSeasonMode();
      const currentSettings = this.getSettings() as ThermostatDeviceSettings;

      if (
        seasonMode === 'cool' &&
        currentSettings.autoCoolingOff !== false &&
        this.bindings.coolingDeviceIds.length > 0
      ) {
        await this.evaluateAndApplyCoolingDemand(true, value, currentSettings);
        return;
      }

      // When this satellite room is actively heating in AC_ONLY mode, keep its smart radiator
      // valve(s) lowered and let HeatPilot move the AC setpoint instead of opening the radiator.
      const isAcOnlyActive =
        seasonMode === 'heat' &&
        this.getHeatPilotConfig().role === 'satellite' &&
        this.getCapabilityValue('heatpilot_mode') === 'AC_ONLY';

      if (!isAcOnlyActive) {
        this.lastOutgoingTempDispatchMs = Date.now();
        await app.controller.applyTargetTemperature(seasonMode, this.bindings, value);
        this.lastOutgoingTempDispatchMs = Date.now();
      }

      if (
        seasonMode === 'heat' &&
        this.getHeatPilotConfig().role !== 'none' &&
        typeof app.notifyHeatPilotStateChanged === 'function'
      ) {
        app.notifyHeatPilotStateChanged('target_temperature');
      }
    };

    if (delayMs === 0) {
      void execute().catch(this.error);
      return;
    }

    this.targetTempDebounceTimer = this.homey.setTimeout(() => {
      this.targetTempDebounceTimer = null;
      void execute().catch(this.error);
    }, delayMs);
  }

  private clampToDialSettings(value: number, settings?: ThermostatDeviceSettings): number {
    const effective = settings ?? (this.getSettings() as ThermostatDeviceSettings);
    const min = typeof effective.minTemperature === 'number' ? effective.minTemperature : 5;
    const max = typeof effective.maxTemperature === 'number' ? effective.maxTemperature : 35;
    const step = typeof effective.temperatureStep === 'number' && effective.temperatureStep > 0
      ? effective.temperatureStep
      : 0.5;
    return clampTargetTemperature(value, { min, max, step });
  }

  private async applyDialOptionsFromSettings(settings: ThermostatDeviceSettings): Promise<void> {
    const min = typeof settings.minTemperature === 'number' ? settings.minTemperature : 5;
    const max = typeof settings.maxTemperature === 'number' ? settings.maxTemperature : 35;
    const step = typeof settings.temperatureStep === 'number' && settings.temperatureStep > 0
      ? settings.temperatureStep
      : 0.5;

    if (min < max && this.hasCapability('target_temperature')) {
      await this.setCapabilityOptions('target_temperature', { min, max, step }).catch(this.error);
    }
  }

  private async setupSubscriptions(): Promise<void> {
    await Promise.all([
      this.setupTemperatureSensors(),
      this.setupLeadingTargetTempSync(),
    ]);
  }

  /**
   * Subscribe to `measure_temperature` on explicitly selected sensors, or fall back
   * to linked heating/cooling devices that report room temperature.
   */
  private async setupTemperatureSensors(): Promise<void> {
    const gen = ++this.sensorSetupGen;
    this.destroyHandles(this.sensorSubscriptions);
    this.sensorSubscriptions = [];
    this.sensorReadings.clear();

    if (this.isDestroyed) return;

    const sourceIds = this.bindings.sensorDeviceIds.length > 0
      ? this.bindings.sensorDeviceIds
      : Array.from(new Set([
        ...this.bindings.heatingDeviceIds,
        ...this.bindings.coolingDeviceIds,
      ]));

    if (sourceIds.length === 0) {
      if (this.hasCapability('measure_temperature') && this.getCapabilityValue('measure_temperature') !== null) {
        await this.setCapabilityValue('measure_temperature', null).catch(this.error);
      }
      return;
    }

    const apiService = this.getApp().homeyApiService;

    await Promise.allSettled(
      sourceIds.map(async (deviceId) => {
        const subscription = await apiService.subscribeToCapability(
          deviceId,
          'measure_temperature',
          (value) => {
            if (this.isDestroyed || gen !== this.sensorSetupGen) return;
            if (typeof value === 'number' && Number.isFinite(value)) {
              this.sensorReadings.set(deviceId, value);
              void this.updateMeasuredTemperature();
            }
          },
        );

        if (!subscription) return;

        if (this.isDestroyed || gen !== this.sensorSetupGen) {
          subscription.handle.destroy();
          return;
        }

        this.sensorSubscriptions.push(subscription.handle);

        if (typeof subscription.currentValue === 'number' && Number.isFinite(subscription.currentValue)) {
          this.sensorReadings.set(deviceId, subscription.currentValue);
        }
      }),
    );

    if (this.isDestroyed || gen !== this.sensorSetupGen) return;
    await this.updateMeasuredTemperature();
  }

  /**
   * Two-way `target_temperature` synchronization with underlying thermostat devices
   * for the currently active season only (never crossing between heating and cooling devices).
   */
  private async setupLeadingTargetTempSync(): Promise<void> {
    const gen = ++this.targetTempSetupGen;
    this.destroyHandles(this.targetTempSubscriptions);
    this.targetTempSubscriptions = [];

    if (this.isDestroyed) return;

    const app = this.getApp();
    const seasonMode = app.getSeasonMode();

    const activeIds = seasonMode === 'cool'
      ? this.bindings.coolingDeviceIds
      : this.bindings.heatingDeviceIds;

    const uniqueIds = Array.from(new Set(activeIds));
    if (uniqueIds.length === 0) {
      return;
    }

    const apiService = app.homeyApiService;
    let syncedInitial = false;

    for (const deviceId of uniqueIds) {
      if (this.isDestroyed || gen !== this.targetTempSetupGen) {
        return;
      }

      const subscription = await apiService.subscribeToCapability(
        deviceId,
        'target_temperature',
        (incomingValue) => {
          if (this.isDestroyed || gen !== this.targetTempSetupGen) return;
          void this.handleExternalTargetTempChange(deviceId, incomingValue);
        },
      );

      if (!subscription) continue;

      if (this.isDestroyed || gen !== this.targetTempSetupGen) {
        subscription.handle.destroy();
        return;
      }

      this.targetTempSubscriptions.push(subscription.handle);

      if (
        !syncedInitial &&
        typeof subscription.currentValue === 'number' &&
        Number.isFinite(subscription.currentValue)
      ) {
        syncedInitial = true;
        const clamped = this.clampToDialSettings(subscription.currentValue);
        const currentVirtual = this.getCapabilityValue('target_temperature');
        if (currentVirtual !== clamped && this.hasCapability('target_temperature')) {
          await this.setCapabilityValue('target_temperature', clamped).catch(this.error);
        }
      }
    }
  }

  private async handleExternalTargetTempChange(deviceId: string, incomingValue: unknown): Promise<void> {
    const currentVirtual = this.getCapabilityValue('target_temperature');
    const accept = shouldAcceptExternalTargetTemp({
      incomingValue,
      currentVirtualValue: currentVirtual,
      nowMs: Date.now(),
      lastOutgoingDispatchMs: this.lastOutgoingTempDispatchMs,
      echoGuardMs: OUTGOING_ECHO_GUARD_MS,
    });

    if (!accept) {
      return;
    }

    const nextTemp = this.clampToDialSettings(incomingValue as number);
    if (typeof currentVirtual === 'number' && Math.abs(nextTemp - currentVirtual) < 0.01) {
      return;
    }

    this.log(
      `Syncing external target_temperature=${nextTemp}°C from physical device ${deviceId} to "${this.getName()}"`,
    );

    if (this.hasCapability('target_temperature')) {
      await this.setCapabilityValue('target_temperature', nextTemp).catch(this.error);
    }

    // If in cooling mode, re-evaluate whether cooling should now turn on or off
    const app = this.getApp();
    if (app.getSeasonMode() === 'cool') {
      await this.evaluateAndApplyCoolingDemand(true, nextTemp);
    } else if (
      this.getHeatPilotConfig().role !== 'none' &&
      typeof app.notifyHeatPilotStateChanged === 'function'
    ) {
      app.notifyHeatPilotStateChanged('external_target_temperature');
    }
  }

  private async updateMeasuredTemperature(): Promise<void> {
    if (this.isDestroyed) return;
    const average = calculateAverageTemperature(Array.from(this.sensorReadings.values()));
    if (average !== null && this.hasCapability('measure_temperature')) {
      await this.setCapabilityValue('measure_temperature', average).catch(this.error);
      await this.evaluateAndApplyCoolingDemand(false);
    }
  }

  /**
   * Automatically turn opted-in cooling devices OFF when cooling is no longer required
   * (room temp <= target - hysteresis), and ON when room temp >= target + hysteresis.
   */
  private async evaluateAndApplyCoolingDemand(
    forceDispatch: boolean,
    targetOverride?: number,
    settingsOverride?: ThermostatDeviceSettings,
  ): Promise<void> {
    if (this.isDestroyed) return;

    const app = this.getApp();
    if (app.getSeasonMode() !== 'cool') return;
    if (this.bindings.coolingDeviceIds.length === 0) return;

    const settings = settingsOverride ?? (this.getSettings() as ThermostatDeviceSettings);
    if (settings.autoCoolingOff === false) return;

    const measured = this.getCapabilityValue('measure_temperature');
    const target = typeof targetOverride === 'number'
      ? targetOverride
      : this.getCapabilityValue('target_temperature');
    const hysteresis = typeof settings.coolingHysteresis === 'number'
      ? settings.coolingHysteresis
      : DEFAULT_COOLING_HYSTERESIS;

    const measuredNum = typeof measured === 'number' && Number.isFinite(measured) ? measured : null;
    const targetNum = typeof target === 'number' && Number.isFinite(target) ? target : null;

    const decision = evaluateCoolingDemand(measuredNum, targetNum, hysteresis);
    const currentlyOn = Boolean(this.getCapabilityValue('onoff'));

    if (decision === 'hold') {
      // If user explicitly changed target_temperature while cooling is already on (or no room
      // temperature sensor is available), still forward the updated target temperature.
      if (forceDispatch && targetNum !== null && (currentlyOn || measuredNum === null)) {
        this.lastOutgoingTempDispatchMs = Date.now();
        await app.controller.applyTargetTemperature('cool', this.bindings, targetNum);
        this.lastOutgoingTempDispatchMs = Date.now();
      }
      return;
    }

    const shouldBeOn = decision === 'turn_on';

    if (!forceDispatch && currentlyOn === shouldBeOn) {
      return;
    }

    this.log(
      `Cooling demand for "${this.getName()}": measured=${String(measured)}°C, target=${String(target)}°C, hysteresis=${hysteresis}°C -> ${decision}`,
    );

    if (shouldBeOn) {
      this.lastOutgoingTempDispatchMs = Date.now();
    }
    const results = await app.controller.applyCoolingState(this.bindings, {
      on: shouldBeOn,
      targetTemperature: shouldBeOn && targetNum !== null ? targetNum : undefined,
    });
    if (shouldBeOn) {
      this.lastOutgoingTempDispatchMs = Date.now();
    }

    const onOffResults = results.filter((r) => r.capabilityId === 'onoff');
    const onOffSucceeded = onOffResults.length === 0 || onOffResults.some((r) => r.success);

    if (onOffSucceeded && this.hasCapability('onoff') && currentlyOn !== shouldBeOn) {
      await this.setCapabilityValue('onoff', shouldBeOn).catch(this.error);
    }
  }

  private destroyHandles(handles: CapabilitySubscriptionHandle[]): void {
    for (const handle of handles) {
      try {
        handle.destroy();
      } catch (err) {
        this.error('Error destroying capability subscription handle:', err);
      }
    }
  }

  private cleanupResources(): void {
    this.isDestroyed = true;
    this.sensorSetupGen += 1;
    this.targetTempSetupGen += 1;
    if (this.targetTempDebounceTimer) {
      this.homey.clearTimeout(this.targetTempDebounceTimer);
      this.targetTempDebounceTimer = null;
    }
    this.destroyHandles(this.sensorSubscriptions);
    this.sensorSubscriptions = [];
    this.destroyHandles(this.targetTempSubscriptions);
    this.targetTempSubscriptions = [];
    this.sensorReadings.clear();
  }
}

module.exports = VirtualThermostatDevice;
