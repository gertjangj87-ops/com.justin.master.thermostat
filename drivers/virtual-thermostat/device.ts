import Homey from 'homey';
import {
  SeasonalThermostatAppContract,
  VirtualThermostatDeviceContract,
} from '../../lib/AppContract';
import { CapabilitySubscriptionHandle } from '../../lib/HomeyApiService';
import {
  calculateAverageTemperature,
  evaluateCoolingDemand,
  sanitizeBindings,
  shouldAcceptExternalTargetTemp,
} from '../../lib/ThermostatController';
import { SeasonMode, ThermostatBindings } from '../../lib/types';

interface ThermostatDeviceSettings {
  minTemperature?: number;
  maxTemperature?: number;
  temperatureStep?: number;
  debounceMs?: number;
  autoCoolingOff?: boolean;
  coolingHysteresis?: number;
}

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

  private sensorSubscriptions: CapabilitySubscriptionHandle[] = [];
  private targetTempSubscriptions: CapabilitySubscriptionHandle[] = [];
  private sensorReadings: Map<string, number> = new Map();
  private targetTempDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastOutgoingTempDispatchMs = 0;
  private isDestroyed = false;

  private getApp(): SeasonalThermostatAppContract {
    return this.homey.app as unknown as SeasonalThermostatAppContract;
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

  public async onInit(): Promise<void> {
    this.isDestroyed = false;
    this.log(`VirtualThermostatDevice "${this.getName()}" initializing...`);

    const storedBindings = this.getStoreValue('bindings') as Partial<ThermostatBindings> | undefined;
    this.bindings = sanitizeBindings(storedBindings, new Set([this.getThermostatId()]));

    await this.applyDialOptionsFromSettings(this.getSettings() as ThermostatDeviceSettings);

    if (this.getCapabilityValue('target_temperature') === null) {
      await this.setCapabilityValue('target_temperature', DEFAULT_TARGET_TEMPERATURE).catch(this.error);
    }
    if (this.getCapabilityValue('onoff') === null) {
      await this.setCapabilityValue('onoff', false).catch(this.error);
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

    await this.applyDialOptionsFromSettings(event.newSettings);

    if (
      event.changedKeys.includes('autoCoolingOff') ||
      event.changedKeys.includes('coolingHysteresis')
    ) {
      await this.evaluateAndApplyCoolingDemand(false);
    }
  }

  public async updateBindings(newBindings: Partial<ThermostatBindings>): Promise<ThermostatBindings> {
    const sanitized = sanitizeBindings(newBindings, new Set([this.getThermostatId()]));
    this.bindings = sanitized;
    await this.setStoreValue('bindings', sanitized);
    this.log(`Updated bindings for "${this.getName()}":`, JSON.stringify(sanitized));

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
      clearTimeout(this.targetTempDebounceTimer);
      this.targetTempDebounceTimer = null;
    }

    const settings = this.getSettings() as ThermostatDeviceSettings;
    const rawDelay = typeof settings.debounceMs === 'number' ? settings.debounceMs : DEFAULT_DEBOUNCE_MS;
    const delayMs = Math.max(0, Math.min(3000, rawDelay));

    const execute = async () => {
      if (this.isDestroyed) return;
      const app = this.getApp();
      const seasonMode = app.getSeasonMode();
      this.lastOutgoingTempDispatchMs = Date.now();
      await app.controller.applyTargetTemperature(seasonMode, this.bindings, value);

      if (seasonMode === 'cool') {
        await this.evaluateAndApplyCoolingDemand(true, value);
      }
    };

    if (delayMs === 0) {
      void execute().catch(this.error);
      return;
    }

    this.targetTempDebounceTimer = setTimeout(() => {
      this.targetTempDebounceTimer = null;
      void execute().catch(this.error);
    }, delayMs);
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
      return;
    }

    const apiService = this.getApp().homeyApiService;

    await Promise.allSettled(
      sourceIds.map(async (deviceId) => {
        const subscription = await apiService.subscribeToCapability(
          deviceId,
          'measure_temperature',
          (value) => {
            if (this.isDestroyed) return;
            if (typeof value === 'number' && Number.isFinite(value)) {
              this.sensorReadings.set(deviceId, value);
              void this.updateMeasuredTemperature();
            }
          },
        );

        if (!subscription) return;

        if (this.isDestroyed) {
          subscription.handle.destroy();
          return;
        }

        this.sensorSubscriptions.push(subscription.handle);

        if (typeof subscription.currentValue === 'number' && Number.isFinite(subscription.currentValue)) {
          this.sensorReadings.set(deviceId, subscription.currentValue);
        }
      }),
    );

    await this.updateMeasuredTemperature();
  }

  /**
   * Two-way `target_temperature` synchronization with the leading underlying thermostat device.
   * Prefers devices from the currently active season; falls back to the other opted-in devices
   * if the active cooling devices are on/off-only (e.g. Airco switches paired with a room thermostat).
   */
  private async setupLeadingTargetTempSync(): Promise<void> {
    this.destroyHandles(this.targetTempSubscriptions);
    this.targetTempSubscriptions = [];

    if (this.isDestroyed) return;

    const app = this.getApp();
    const seasonMode = app.getSeasonMode();

    const primaryIds = seasonMode === 'cool'
      ? this.bindings.coolingDeviceIds
      : this.bindings.heatingDeviceIds;
    const fallbackIds = seasonMode === 'cool'
      ? [...this.bindings.heatingDeviceIds, ...this.bindings.sensorDeviceIds]
      : [...this.bindings.coolingDeviceIds, ...this.bindings.sensorDeviceIds];

    const apiService = app.homeyApiService;
    let syncedInitial = false;

    const tryBindCandidates = async (candidateIds: string[]): Promise<number> => {
      let boundCount = 0;
      const uniqueIds = Array.from(new Set(candidateIds));

      for (const deviceId of uniqueIds) {
        const subscription = await apiService.subscribeToCapability(
          deviceId,
          'target_temperature',
          (incomingValue) => {
            if (this.isDestroyed) return;
            void this.handleExternalTargetTempChange(deviceId, incomingValue);
          },
        );

        if (!subscription) continue;

        if (this.isDestroyed) {
          subscription.handle.destroy();
          return boundCount;
        }

        this.targetTempSubscriptions.push(subscription.handle);
        boundCount += 1;

        if (
          !syncedInitial &&
          typeof subscription.currentValue === 'number' &&
          Number.isFinite(subscription.currentValue)
        ) {
          syncedInitial = true;
          const currentVirtual = this.getCapabilityValue('target_temperature');
          if (currentVirtual !== subscription.currentValue && this.hasCapability('target_temperature')) {
            await this.setCapabilityValue('target_temperature', subscription.currentValue).catch(this.error);
          }
        }
      }

      return boundCount;
    };

    const primaryBound = await tryBindCandidates(primaryIds);
    if (primaryBound === 0 && fallbackIds.length > 0) {
      await tryBindCandidates(fallbackIds);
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

    const nextTemp = incomingValue as number;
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
  ): Promise<void> {
    if (this.isDestroyed) return;

    const app = this.getApp();
    if (app.getSeasonMode() !== 'cool') return;
    if (this.bindings.coolingDeviceIds.length === 0) return;

    const settings = this.getSettings() as ThermostatDeviceSettings;
    if (settings.autoCoolingOff === false) return;

    const measured = this.getCapabilityValue('measure_temperature');
    const target = typeof targetOverride === 'number'
      ? targetOverride
      : this.getCapabilityValue('target_temperature');
    const hysteresis = typeof settings.coolingHysteresis === 'number'
      ? settings.coolingHysteresis
      : DEFAULT_COOLING_HYSTERESIS;

    const decision = evaluateCoolingDemand(
      typeof measured === 'number' ? measured : null,
      typeof target === 'number' ? target : null,
      hysteresis,
    );

    if (decision === 'hold') {
      return;
    }

    const currentlyOn = Boolean(this.getCapabilityValue('onoff'));
    const shouldBeOn = decision === 'turn_on';

    if (!forceDispatch && currentlyOn === shouldBeOn) {
      return;
    }

    this.log(
      `Cooling demand for "${this.getName()}": measured=${String(measured)}°C, target=${String(target)}°C, hysteresis=${hysteresis}°C -> ${decision}`,
    );

    await app.controller.applyOnOff('cool', this.bindings, shouldBeOn);

    if (shouldBeOn && typeof target === 'number') {
      this.lastOutgoingTempDispatchMs = Date.now();
      await app.controller.applyTargetTemperature('cool', this.bindings, target);
    }

    if (this.hasCapability('onoff') && currentlyOn !== shouldBeOn) {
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
    if (this.targetTempDebounceTimer) {
      clearTimeout(this.targetTempDebounceTimer);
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
