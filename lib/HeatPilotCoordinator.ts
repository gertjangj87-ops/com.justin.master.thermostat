import { VirtualThermostatDeviceContract } from './AppContract';
import {
  HEATPILOT_DEFAULT_URL,
  HEATPILOT_TIMEOUT_MS,
  HeatPilotApiError,
  HeatPilotHttpClient,
  normalizeHeatPilotUrl,
  supportsHeatThermostatMode,
} from './HeatPilotClient';
import { clampTargetTemperature, sanitizeDeviceIds } from './ThermostatController';
import {
  DeviceGateway,
  HeatPilotEvaluateRequest,
  HeatPilotEvaluateResponse,
  HeatPilotHealthResponse,
  HeatPilotHomeState,
  HeatPilotMode,
  HeatPilotOverrideMode,
  HeatPilotSettings,
  HeatPilotStatusSnapshot,
  Logger,
  SeasonMode,
} from './types';

export const SETTING_HEATPILOT_ENABLED = 'heatpilot_enabled';
export const SETTING_HEATPILOT_URL = 'heatpilot_url';
export const SETTING_HEATPILOT_API_KEY = 'heatpilot_api_key';
export const SETTING_HEATPILOT_TIMEOUT_MS = 'heatpilot_timeout_ms';
export const SETTING_HEATPILOT_POLL_INTERVAL_MIN = 'heatpilot_poll_interval_min';
export const SETTING_HEATPILOT_HOME_STATE = 'heatpilot_home_state';
export const SETTING_HEATPILOT_DUAL_ACTIVE = 'heatpilot_dual_active';
export const SETTING_HEATPILOT_ACTIVE_DUAL_IDS = 'heatpilot_active_dual_device_ids';

export const VALID_HOME_STATES: ReadonlySet<HeatPilotHomeState> = new Set([
  'wakker',
  'slapen',
  'afwezig',
  'vakantie',
]);

export const DEFAULT_POLL_INTERVAL_MIN = 15;
export const DEFAULT_DEBOUNCE_MS = 6000;
export const DEFAULT_STARTUP_DELAY_MS = 5000;

interface AppliedAcState {
  onoff?: boolean;
  mode?: string;
  target?: number;
  fan?: string;
}

export interface SettingsStoreAdapter {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface TimerAdapter {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(id: ReturnType<typeof setInterval>): void;
  now(): number;
}

export interface HeatPilotModeChangedTokens {
  mode: HeatPilotMode;
  reason: string;
  dry_run: boolean;
  blocking_room: string;
}

export interface HeatPilotCoordinatorDeps {
  settings: SettingsStoreAdapter;
  gateway: DeviceGateway;
  client: HeatPilotHttpClient;
  logger: Logger;
  timers: TimerAdapter;
  getSeasonMode: () => SeasonMode;
  getThermostats: () => VirtualThermostatDeviceContract[];
  onModeChanged: (tokens: HeatPilotModeChangedTokens) => Promise<void>;
  translate: (key: string, fallback: string) => string;
  debounceMs?: number;
  startupDelayMs?: number;
}

export class HeatPilotCoordinator {
  private readonly deps: HeatPilotCoordinatorDeps;
  private readonly debounceMs: number;
  private readonly startupDelayMs: number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private evaluating = false;
  private pendingEvaluate = false;
  private activeEvaluationPromise: Promise<void> | null = null;
  private destroyed = false;

  private consecutiveFailures = 0;
  private lastSuccessAt: number | null = null;
  private lastMode: HeatPilotMode = 'DISABLED';
  private lastReason = '';
  private lastDecision: HeatPilotEvaluateResponse | null = null;
  private lastError: string | null = null;
  private readonly lastAppliedAcState = new Map<string, AppliedAcState>();

  constructor(deps: HeatPilotCoordinatorDeps) {
    this.deps = deps;
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.startupDelayMs = deps.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  }

  public getSettings(): HeatPilotSettings {
    const rawEnabled = this.deps.settings.get(SETTING_HEATPILOT_ENABLED);
    const rawUrl = this.deps.settings.get(SETTING_HEATPILOT_URL);
    const rawApiKey = this.deps.settings.get(SETTING_HEATPILOT_API_KEY);
    const rawTimeout = this.deps.settings.get(SETTING_HEATPILOT_TIMEOUT_MS);
    const rawInterval = this.deps.settings.get(SETTING_HEATPILOT_POLL_INTERVAL_MIN);
    const rawHomeState = this.deps.settings.get(SETTING_HEATPILOT_HOME_STATE);

    const parsedTimeout = typeof rawTimeout === 'number'
      ? rawTimeout
      : Number(rawTimeout ?? HEATPILOT_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(parsedTimeout)
      ? Math.max(1000, Math.min(HEATPILOT_TIMEOUT_MS, Math.round(parsedTimeout)))
      : HEATPILOT_TIMEOUT_MS;

    const parsedInterval = typeof rawInterval === 'number'
      ? rawInterval
      : Number(rawInterval ?? DEFAULT_POLL_INTERVAL_MIN);
    const pollIntervalMin = Number.isFinite(parsedInterval)
      ? Math.max(5, Math.min(60, Math.round(parsedInterval)))
      : DEFAULT_POLL_INTERVAL_MIN;

    const homeState: HeatPilotHomeState =
      typeof rawHomeState === 'string' && VALID_HOME_STATES.has(rawHomeState as HeatPilotHomeState)
        ? (rawHomeState as HeatPilotHomeState)
        : 'wakker';

    return {
      enabled: rawEnabled === true,
      url: typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : HEATPILOT_DEFAULT_URL,
      apiKey: typeof rawApiKey === 'string' ? rawApiKey : '',
      timeoutMs,
      pollIntervalMin,
      homeState,
    };
  }

  public async updateSettings(partial: Partial<HeatPilotSettings>): Promise<HeatPilotSettings> {
    const prev = this.getSettings();

    if (partial.enabled !== undefined) {
      this.deps.settings.set(SETTING_HEATPILOT_ENABLED, Boolean(partial.enabled));
    }
    if (partial.url !== undefined) {
      const trimmed = String(partial.url || '').trim().replace(/\/+$/, '');
      if (trimmed) {
        normalizeHeatPilotUrl(trimmed);
      }
      this.deps.settings.set(SETTING_HEATPILOT_URL, trimmed || HEATPILOT_DEFAULT_URL);
    }
    if (partial.apiKey !== undefined) {
      this.deps.settings.set(SETTING_HEATPILOT_API_KEY, String(partial.apiKey));
    }
    if (partial.timeoutMs !== undefined) {
      const num = Number(partial.timeoutMs);
      if (!Number.isFinite(num) || num < 1000 || num > HEATPILOT_TIMEOUT_MS) {
        throw new Error(`HTTP timeout must be between 1000 and ${HEATPILOT_TIMEOUT_MS} ms.`);
      }
      this.deps.settings.set(SETTING_HEATPILOT_TIMEOUT_MS, Math.round(num));
    }
    if (partial.pollIntervalMin !== undefined) {
      const num = Number(partial.pollIntervalMin);
      if (!Number.isFinite(num) || num < 5 || num > 60) {
        throw new Error('Poll interval must be between 5 and 60 minutes.');
      }
      this.deps.settings.set(SETTING_HEATPILOT_POLL_INTERVAL_MIN, Math.round(num));
    }
    if (partial.homeState !== undefined) {
      if (!VALID_HOME_STATES.has(partial.homeState)) {
        throw new Error(`Invalid HeatPilot home state: ${String(partial.homeState)}`);
      }
      this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE, partial.homeState);
    }

    const next = this.getSettings();

    // If disabled, immediately turn off any HeatPilot-activated DUAL ACs and stop timers
    if (prev.enabled && !next.enabled) {
      this.stopTimers();
      await this.turnOffActiveDualDevices();
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return next;
    }

    if (next.enabled && this.deps.getSeasonMode() === 'heat') {
      this.restartPollTimer(next.pollIntervalMin);
      this.scheduleEvaluation();
    } else {
      this.stopTimers();
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
    }

    return next;
  }

  public async setHomeState(state: HeatPilotHomeState): Promise<HeatPilotHomeState> {
    if (!VALID_HOME_STATES.has(state)) {
      throw new Error(`Invalid HeatPilot home state: ${String(state)}`);
    }
    this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE, state);
    if (this.getSettings().enabled && this.deps.getSeasonMode() === 'heat') {
      this.scheduleEvaluation();
    }
    return state;
  }

  public async testConnection(urlOverride?: string): Promise<HeatPilotHealthResponse> {
    const settings = this.getSettings();
    const url = urlOverride !== undefined && urlOverride.trim()
      ? urlOverride.trim()
      : settings.url;
    return this.deps.client.checkHealth(url, settings.timeoutMs);
  }

  public async setOverride(
    mode: HeatPilotOverrideMode,
    durationMinutes = 60,
  ): Promise<void> {
    const settings = this.getSettings();
    await this.deps.client.setOverride(
      settings.url,
      settings.apiKey,
      mode,
      durationMinutes,
      settings.timeoutMs,
    );
    if (settings.enabled && this.deps.getSeasonMode() === 'heat') {
      await this.evaluateNow();
    }
  }

  public getStatusSnapshot(): HeatPilotStatusSnapshot {
    const settings = this.getSettings();
    return {
      mode: this.lastMode,
      reason: this.lastReason,
      reasonCode: this.lastDecision?.reason_code ?? null,
      dryRun: this.lastDecision ? this.lastDecision.dry_run : null,
      blockingRoom: this.lastDecision?.blocking_room ?? null,
      homeState: settings.homeState,
      lastSuccessAt: this.lastSuccessAt !== null ? new Date(this.lastSuccessAt).toISOString() : null,
      lastError: this.lastError,
      dualActiveByHeatPilot: this.isDualActive(),
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  public getCurrentMode(): HeatPilotMode {
    return this.lastMode;
  }

  public start(): void {
    this.destroyed = false;
    const settings = this.getSettings();
    if (!settings.enabled || this.deps.getSeasonMode() !== 'heat') {
      this.stopTimers();
      return;
    }

    this.restartPollTimer(settings.pollIntervalMin);
    this.scheduleEvaluation(this.startupDelayMs);
  }

  public destroy(): void {
    this.destroyed = true;
    this.stopTimers();
    this.lastAppliedAcState.clear();
  }

  public scheduleEvaluation(delayMs = this.debounceMs): void {
    if (this.destroyed) return;
    const settings = this.getSettings();
    if (!settings.enabled || this.deps.getSeasonMode() !== 'heat') {
      return;
    }

    if (this.debounceTimer) {
      this.deps.timers.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (delayMs <= 0) {
      void this.evaluateNow().catch((err) => {
        this.deps.logger.error('[HeatPilot] Unexpected evaluation error:', err);
      });
      return;
    }

    this.debounceTimer = this.deps.timers.setTimeout(() => {
      this.debounceTimer = null;
      void this.evaluateNow().catch((err) => {
        this.deps.logger.error('[HeatPilot] Unexpected evaluation error:', err);
      });
    }, delayMs);
  }

  public async onSeasonChanged(nextMode: SeasonMode): Promise<void> {
    if (nextMode === 'cool') {
      // Winter -> Summer: stop HeatPilot, reset flag without forcing AC off (Summer cooling takes over)
      this.stopTimers();
      this.lastAppliedAcState.clear();
      this.setDualActive(false, []);
      this.consecutiveFailures = 0;
      this.lastError = null;
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    // Summer -> Winter: existing safety shutoff already turned off cooling devices
    this.lastAppliedAcState.clear();
    this.setDualActive(false, []);
    const settings = this.getSettings();
    if (settings.enabled) {
      this.restartPollTimer(settings.pollIntervalMin);
      this.scheduleEvaluation();
    } else {
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
    }
  }

  /**
   * Called when a thermostat's HeatPilot role changes away from `reference`
   * or when a device is removed from `dualAcDeviceIds` / `coolingDeviceIds`.
   */
  public async handleDualDevicesRemoved(deviceIds: string[]): Promise<void> {
    if (!this.isDualActive()) {
      for (const id of deviceIds) {
        this.lastAppliedAcState.delete(id);
      }
      return;
    }

    const activeIds = this.getActiveDualDeviceIds();
    const toTurnOff = sanitizeDeviceIds(deviceIds).filter(
      (id) => activeIds.length === 0 || activeIds.includes(id),
    );
    if (toTurnOff.length === 0) return;

    await this.turnOffDevices(toTurnOff);

    const remaining = activeIds.filter((id) => !toTurnOff.includes(id));
    if (remaining.length === 0) {
      this.setDualActive(false, []);
    } else {
      this.setDualActive(true, remaining);
    }
  }

  public async onThermostatConfigChanged(): Promise<void> {
    const settings = this.getSettings();
    if (!settings.enabled || this.deps.getSeasonMode() !== 'heat') {
      if (this.isDualActive()) {
        await this.turnOffActiveDualDevices();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    const references = this.getReferenceThermostats();
    if (references.length !== 1) {
      this.stopTimers();
      if (this.isDualActive()) {
        await this.turnOffActiveDualDevices();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    this.restartPollTimer(settings.pollIntervalMin);
    this.scheduleEvaluation();
  }

  public async evaluateNow(): Promise<void> {
    if (this.destroyed) return;
    if (this.evaluating && this.activeEvaluationPromise) {
      this.pendingEvaluate = true;
      await this.activeEvaluationPromise;
      return;
    }

    this.evaluating = true;
    const runLoop = (async () => {
      try {
        do {
          this.pendingEvaluate = false;
          await this.runSingleEvaluation();
        } while (this.pendingEvaluate && !this.destroyed);
      } finally {
        this.evaluating = false;
        this.activeEvaluationPromise = null;
      }
    })();

    this.activeEvaluationPromise = runLoop;
    await runLoop;
  }

  private async runSingleEvaluation(): Promise<void> {
    const settings = this.getSettings();
    if (!settings.enabled || this.deps.getSeasonMode() !== 'heat') {
      this.stopTimers();
      if (!settings.enabled && this.isDualActive()) {
        await this.turnOffActiveDualDevices();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    const references = this.getReferenceThermostats();
    if (references.length !== 1) {
      if (this.isDualActive()) {
        await this.turnOffActiveDualDevices();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    const reference = references[0];
    const refTemp = reference.getCapabilityValue('measure_temperature');
    const refTarget = reference.getCapabilityValue('target_temperature');

    if (
      typeof refTemp !== 'number' ||
      !Number.isFinite(refTemp) ||
      typeof refTarget !== 'number' ||
      !Number.isFinite(refTarget)
    ) {
      const missingReason = this.deps.translate(
        'heatpilot.errors.missingReferenceReading',
        'Reference room temperature or target temperature is missing.',
      );
      this.deps.logger.error(`[HeatPilot] ${missingReason}`);
      this.lastError = missingReason;
      if (this.isDualActive()) {
        await this.turnOffActiveDualDevices(reference);
      }
      await this.applyModeToThermostats(reference, 'ERROR', missingReason, false, null);
      return;
    }

    const satellites = this.deps.getThermostats()
      .filter((t) => t.getHeatPilotConfig().role === 'satellite')
      .map((t) => {
        const temp = t.getCapabilityValue('measure_temperature');
        const target = t.getCapabilityValue('target_temperature');
        const cfg = t.getHeatPilotConfig();
        return {
          name: t.getName(),
          temp_c: typeof temp === 'number' && Number.isFinite(temp) ? temp : null,
          target_c: typeof target === 'number' && Number.isFinite(target) ? target : null,
          active: Boolean(cfg.satelliteActive),
        };
      });

    const payload: HeatPilotEvaluateRequest = {
      home_state: settings.homeState,
      reference_room: {
        name: reference.getName(),
        temp_c: refTemp,
        target_c: refTarget,
      },
      satellite_rooms: satellites,
    };

    try {
      const response = await this.deps.client.evaluate(
        settings.url,
        settings.apiKey,
        payload,
        settings.timeoutMs,
      );
      this.consecutiveFailures = 0;
      this.lastSuccessAt = this.deps.timers.now();
      this.lastDecision = response;
      this.lastError = null;

      await this.applyDecision(reference, response);
    } catch (err: unknown) {
      await this.handleEvaluationFailure(reference, settings, err);
    }
  }

  private async applyDecision(
    reference: VirtualThermostatDeviceContract,
    response: HeatPilotEvaluateResponse,
  ): Promise<void> {
    if (response.dry_run) {
      if (this.isDualActive()) {
        this.deps.logger.log('[HeatPilot] Backend switched to Shadow Mode (dry_run=true); turning off active DUAL AC.');
        await this.turnOffActiveDualDevices(reference);
      }
      const shadowMode: HeatPilotMode = response.mode === 'DUAL' ? 'SHADOW_DUAL' : 'SHADOW_OFF';
      await this.applyModeToThermostats(
        reference,
        shadowMode,
        response.reason,
        true,
        response.blocking_room,
      );
      return;
    }

    if (response.mode === 'DUAL') {
      await this.applyDualHeating(reference, response);
      await this.applyModeToThermostats(
        reference,
        'DUAL',
        response.reason,
        false,
        response.blocking_room,
      );
      return;
    }

    // mode === 'OFF'
    if (this.isDualActive()) {
      await this.turnOffActiveDualDevices(reference);
    }
    await this.applyModeToThermostats(
      reference,
      'OFF',
      response.reason,
      false,
      response.blocking_room,
    );
  }

  private async applyDualHeating(
    reference: VirtualThermostatDeviceContract,
    response: HeatPilotEvaluateResponse,
  ): Promise<void> {
    const config = reference.getHeatPilotConfig();
    const linkedCoolingIds = new Set(reference.getBindings().coolingDeviceIds);
    const candidateIds = sanitizeDeviceIds(config.dualAcDeviceIds).filter((id) =>
      linkedCoolingIds.has(id),
    );

    // If any previously active DUAL device was unchecked/unlinked, turn it off
    const previouslyActive = this.getActiveDualDeviceIds();
    const removedIds = previouslyActive.filter((id) => !candidateIds.includes(id));
    if (removedIds.length > 0 && this.isDualActive()) {
      await this.turnOffDevices(removedIds);
    }

    if (candidateIds.length === 0) {
      this.deps.logger.log('[HeatPilot] mode=DUAL but no valid DUAL AC devices are selected on reference thermostat.');
      if (this.isDualActive()) {
        this.setDualActive(false, []);
      }
      return;
    }

    const activatedIds: string[] = [];

    for (const deviceId of candidateIds) {
      try {
        const device = await this.deps.gateway.getDevice(deviceId);
        if (!device) {
          this.deps.logger.error(`[HeatPilot] DUAL AC device ${deviceId} not found.`);
          continue;
        }

        const hasThermostatMode = device.capabilities.includes('thermostat_mode');
        if (hasThermostatMode && !supportsHeatThermostatMode(device.capabilities, device.capabilitiesObj?.thermostat_mode)) {
          this.deps.logger.error(
            `[HeatPilot] Skipping device ${deviceId} (${device.name}): thermostat_mode does not support "heat".`,
          );
          continue;
        }

        // Do not overwrite an actively running manual cool/dry session on the physical AC
        const currentOn = device.capabilitiesObj?.onoff?.value;
        const currentMode = device.capabilitiesObj?.thermostat_mode?.value;
        if (currentOn === true && (currentMode === 'cool' || currentMode === 'dry')) {
          this.deps.logger.log(
            `[HeatPilot] Skipping device ${deviceId} (${device.name}): currently active in "${String(currentMode)}" mode.`,
          );
          continue;
        }

        const last = this.lastAppliedAcState.get(deviceId) ?? {};
        const nextState: AppliedAcState = { ...last };

        // 1. Mode -> 'heat'
        if (hasThermostatMode) {
          if (last.mode !== 'heat' && currentMode !== 'heat') {
            await this.deps.gateway.setCapabilityValue(deviceId, 'thermostat_mode', 'heat');
          }
          nextState.mode = 'heat';
        }

        // 2. Clamped target temperature
        if (
          typeof response.ac_target_c === 'number' &&
          Number.isFinite(response.ac_target_c) &&
          device.capabilities.includes('target_temperature')
        ) {
          const clamped = clampTargetTemperature(
            response.ac_target_c,
            device.capabilitiesObj?.target_temperature,
          );
          const currentTarget = device.capabilitiesObj?.target_temperature?.value;
          if (last.target !== clamped && currentTarget !== clamped) {
            await this.deps.gateway.setCapabilityValue(deviceId, 'target_temperature', clamped);
          }
          nextState.target = clamped;
        }

        // 3. Optional quiet fan mode (best-effort; falls back to response.ac_fan_mode when fanCapability is set)
        const fanCap = config.fanCapability.trim();
        const fanVal = config.fanQuietValue.trim() || (response.ac_fan_mode ?? '').trim();
        if (fanCap && fanVal && device.capabilities.includes(fanCap) && last.fan !== fanVal) {
          try {
            await this.deps.gateway.setCapabilityValue(deviceId, fanCap, fanVal);
            nextState.fan = fanVal;
          } catch (fanErr) {
            this.deps.logger.error(
              `[HeatPilot] Optional fan setting ${fanCap}=${fanVal} failed on ${deviceId}:`,
              fanErr,
            );
          }
        }

        // 4. Power on
        if (device.capabilities.includes('onoff')) {
          if (last.onoff !== true && currentOn !== true) {
            await this.deps.gateway.setCapabilityValue(deviceId, 'onoff', true);
          }
          nextState.onoff = true;
        }

        this.lastAppliedAcState.set(deviceId, nextState);
        activatedIds.push(deviceId);
      } catch (err) {
        this.deps.logger.error(`[HeatPilot] Failed to apply DUAL heating on device ${deviceId}:`, err);
      }
    }

    if (activatedIds.length > 0) {
      this.setDualActive(true, activatedIds);
    }
  }

  private async handleEvaluationFailure(
    reference: VirtualThermostatDeviceContract,
    settings: HeatPilotSettings,
    err: unknown,
  ): Promise<void> {
    this.consecutiveFailures += 1;
    const reason = this.formatApiError(err);
    this.lastError = reason;
    this.deps.logger.error(
      `[HeatPilot] Evaluation failed (attempt #${this.consecutiveFailures}): ${reason}`,
    );

    const maxSilenceMs = Math.max(
      35 * 60_000,
      (2 * settings.pollIntervalMin + 5) * 60_000,
    );
    const silentTooLong =
      this.lastSuccessAt !== null &&
      this.deps.timers.now() - this.lastSuccessAt > maxSilenceMs;

    if (this.consecutiveFailures >= 2 || silentTooLong) {
      if (this.isDualActive()) {
        this.deps.logger.log('[HeatPilot] Watchdog triggered; turning off active DUAL AC devices.');
        await this.turnOffActiveDualDevices(reference);
      }
      await this.applyModeToThermostats(reference, 'ERROR', reason, false, null);
    }
  }

  private formatApiError(err: unknown): string {
    const prefix = this.deps.translate('heatpilot.errors.unreachable', 'HeatPilot unreachable');
    if (err instanceof HeatPilotApiError) {
      if (err.isTimeout) {
        return `${prefix} (timeout)`;
      }
      if (err.statusCode !== null) {
        return `${prefix} (HTTP ${err.statusCode})`;
      }
      return `${prefix} (${err.message})`;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return `${prefix} (${msg})`;
  }

  private async turnOffActiveDualDevices(reference?: VirtualThermostatDeviceContract): Promise<void> {
    const targetIds = new Set<string>(this.getActiveDualDeviceIds());
    const ref = reference ?? this.getReferenceThermostats()[0];
    if (ref) {
      for (const id of ref.getHeatPilotConfig().dualAcDeviceIds) {
        targetIds.add(id);
      }
    }

    await this.turnOffDevices(Array.from(targetIds));
    this.lastAppliedAcState.clear();
    this.setDualActive(false, []);
  }

  private async turnOffDevices(deviceIds: string[]): Promise<void> {
    for (const deviceId of sanitizeDeviceIds(deviceIds)) {
      try {
        const device = await this.deps.gateway.getDevice(deviceId);
        if (device && device.capabilities.includes('onoff')) {
          await this.deps.gateway.setCapabilityValue(deviceId, 'onoff', false);
        }
      } catch (err) {
        this.deps.logger.error(`[HeatPilot] Failed to turn off DUAL AC device ${deviceId}:`, err);
      } finally {
        this.lastAppliedAcState.delete(deviceId);
      }
    }
  }

  private async applyModeToAllThermostats(
    mode: HeatPilotMode,
    reason: string,
    dryRun: boolean,
    blockingRoom: string | null,
  ): Promise<void> {
    const thermostats = this.deps.getThermostats();
    await Promise.allSettled(
      thermostats.map((t) => t.setHeatPilotStatus(mode, reason)),
    );
    await this.recordModeAndTrigger(mode, reason, dryRun, blockingRoom);
  }

  private async applyModeToThermostats(
    reference: VirtualThermostatDeviceContract,
    mode: HeatPilotMode,
    reason: string,
    dryRun: boolean,
    blockingRoom: string | null,
  ): Promise<void> {
    const refId = reference.getThermostatId();
    const thermostats = this.deps.getThermostats();
    await Promise.allSettled(
      thermostats.map((t) =>
        t.getThermostatId() === refId
          ? t.setHeatPilotStatus(mode, reason)
          : t.setHeatPilotStatus('DISABLED', ''),
      ),
    );
    await this.recordModeAndTrigger(mode, reason, dryRun, blockingRoom);
  }

  private async recordModeAndTrigger(
    nextMode: HeatPilotMode,
    reason: string,
    dryRun: boolean,
    blockingRoom: string | null,
  ): Promise<void> {
    const previousMode = this.lastMode;
    this.lastMode = nextMode;
    this.lastReason = reason;

    if (previousMode !== nextMode) {
      try {
        await this.deps.onModeChanged({
          mode: nextMode,
          reason: reason || '',
          dry_run: dryRun,
          blocking_room: blockingRoom || '',
        });
      } catch (err) {
        this.deps.logger.error('[HeatPilot] Failed to trigger heatpilot_mode_changed Flow card:', err);
      }
    }
  }

  private getReferenceThermostats(): VirtualThermostatDeviceContract[] {
    return this.deps.getThermostats().filter((t) => t.getHeatPilotConfig().role === 'reference');
  }

  private isDualActive(): boolean {
    return this.deps.settings.get(SETTING_HEATPILOT_DUAL_ACTIVE) === true;
  }

  private getActiveDualDeviceIds(): string[] {
    return sanitizeDeviceIds(this.deps.settings.get(SETTING_HEATPILOT_ACTIVE_DUAL_IDS));
  }

  private setDualActive(active: boolean, deviceIds: string[]): void {
    this.deps.settings.set(SETTING_HEATPILOT_DUAL_ACTIVE, active);
    this.deps.settings.set(SETTING_HEATPILOT_ACTIVE_DUAL_IDS, active ? sanitizeDeviceIds(deviceIds) : []);
  }

  private restartPollTimer(intervalMin: number): void {
    if (this.pollTimer) {
      this.deps.timers.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.destroyed) return;
    this.pollTimer = this.deps.timers.setInterval(() => {
      void this.evaluateNow().catch((err) => {
        this.deps.logger.error('[HeatPilot] Periodic evaluation error:', err);
      });
    }, intervalMin * 60_000);
  }

  private stopTimers(): void {
    if (this.pollTimer) {
      this.deps.timers.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      this.deps.timers.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}
