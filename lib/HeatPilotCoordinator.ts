import { VirtualThermostatDeviceContract } from './AppContract';
import {
  HEATPILOT_DEFAULT_URL,
  HEATPILOT_TIMEOUT_MS,
  HeatPilotApiError,
  HeatPilotHttpClient,
  normalizeHeatPilotUrl,
  supportsHeatThermostatMode,
} from './HeatPilotClient';
import { CapabilitySubscriptionHandle } from './HomeyApiService';
import { clampTargetTemperature, sanitizeDeviceIds } from './ThermostatController';
import {
  DeviceGateway,
  HeatPilotEvaluateRequest,
  HeatPilotEvaluateResponse,
  HeatPilotHealthResponse,
  HeatPilotHomeState,
  HeatPilotHomeStateSource,
  HeatPilotMode,
  HeatPilotOverrideMode,
  HeatPilotSatelliteDecision,
  HeatPilotSettings,
  HeatPilotStatusSnapshot,
  HomeyUserPresence,
  Logger,
  SeasonMode,
} from './types';

export const SETTING_HEATPILOT_ENABLED = 'heatpilot_enabled';
export const SETTING_HEATPILOT_URL = 'heatpilot_url';
export const SETTING_HEATPILOT_API_KEY = 'heatpilot_api_key';
export const SETTING_HEATPILOT_TIMEOUT_MS = 'heatpilot_timeout_ms';
export const SETTING_HEATPILOT_POLL_INTERVAL_MIN = 'heatpilot_poll_interval_min';
export const SETTING_HEATPILOT_HOME_STATE_SOURCE = 'heatpilot_home_state_source';
export const SETTING_HEATPILOT_HOME_STATE = 'heatpilot_home_state';
export const SETTING_HEATPILOT_DUAL_ACTIVE = 'heatpilot_dual_active';
export const SETTING_HEATPILOT_ACTIVE_DUAL_IDS = 'heatpilot_active_dual_device_ids';
export const SETTING_HEATPILOT_ACTIVE_AC_MAP = 'heatpilot_active_ac_by_thermostat';
export const SETTING_HEATPILOT_LOWERED_RADIATORS = 'heatpilot_lowered_radiators';

export const SATELLITE_RADIATOR_SETBACK_C = 15.0;

const LEGACY_HOME_STATE_MAP: Record<string, 'awake' | 'asleep' | 'away' | 'vacation'> = {
  awake: 'awake',
  asleep: 'asleep',
  away: 'away',
  vacation: 'vacation',
  wakker: 'awake',
  slapen: 'asleep',
  afwezig: 'away',
  vakantie: 'vacation',
  home: 'awake',
};

export const VALID_HOME_STATES: ReadonlySet<HeatPilotHomeState> = new Set([
  'awake',
  'asleep',
  'away',
  'vacation',
  'wakker',
  'slapen',
  'afwezig',
  'vakantie',
]);

export function normalizeHomeState(raw: unknown): 'awake' | 'asleep' | 'away' | 'vacation' {
  if (typeof raw === 'string') {
    const mapped = LEGACY_HOME_STATE_MAP[raw.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  return 'awake';
}

/**
 * Derive HeatPilot `home_state` automatically from Homey's built-in user presence & sleep state:
 * - No enabled user present -> `'away'`
 * - All present users asleep -> `'asleep'`
 * - At least one present user awake (or no user presence data available) -> `'awake'`
 */
export function deriveHomeStateFromUsers(
  users: HomeyUserPresence[],
): 'awake' | 'asleep' | 'away' {
  const activeUsers = users.filter((u) => u.enabled !== false && u.present !== null);
  if (activeUsers.length === 0) {
    return 'awake';
  }
  const presentUsers = activeUsers.filter((u) => u.present === true);
  if (presentUsers.length === 0) {
    return 'away';
  }
  if (presentUsers.every((u) => u.asleep === true)) {
    return 'asleep';
  }
  return 'awake';
}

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
  getUsersPresence?: () => Promise<HomeyUserPresence[]>;
  subscribeToUserPresence?: (onChange: () => void) => Promise<CapabilitySubscriptionHandle | null>;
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
  private userPresenceHandle: CapabilitySubscriptionHandle | null = null;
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
  private lastResolvedHomeState: 'awake' | 'asleep' | 'away' | 'vacation' = 'awake';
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
    const rawSource = this.deps.settings.get(SETTING_HEATPILOT_HOME_STATE_SOURCE);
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

    const homeStateSource: HeatPilotHomeStateSource = rawSource === 'manual' ? 'manual' : 'auto';
    const homeState = normalizeHomeState(rawHomeState);

    return {
      enabled: rawEnabled === true,
      url: typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : HEATPILOT_DEFAULT_URL,
      apiKey: typeof rawApiKey === 'string' ? rawApiKey : '',
      timeoutMs,
      pollIntervalMin,
      homeStateSource,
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
    if (partial.homeStateSource !== undefined) {
      if (partial.homeStateSource !== 'auto' && partial.homeStateSource !== 'manual') {
        throw new Error(`Invalid HeatPilot home state source: ${String(partial.homeStateSource)}`);
      }
      this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE_SOURCE, partial.homeStateSource);
    }
    if (partial.homeState !== undefined) {
      if (!VALID_HOME_STATES.has(partial.homeState)) {
        throw new Error(`Invalid HeatPilot home state: ${String(partial.homeState)}`);
      }
      this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE, normalizeHomeState(partial.homeState));
    }

    const next = this.getSettings();

    // If disabled, immediately turn off any HeatPilot-activated ACs, restore radiators, and stop timers
    if (prev.enabled && !next.enabled) {
      this.stopTimers();
      this.stopUserPresenceSubscription();
      await this.turnOffAllActiveDevicesAndRestoreRadiators();
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return next;
    }

    if (next.enabled && this.deps.getSeasonMode() === 'heat') {
      this.restartPollTimer(next.pollIntervalMin);
      if (next.homeStateSource === 'auto') {
        void this.ensureUserPresenceSubscription();
      } else {
        this.stopUserPresenceSubscription();
      }
      this.scheduleEvaluation();
    } else {
      this.stopTimers();
      this.stopUserPresenceSubscription();
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
    }

    return next;
  }

  public async setHomeState(state: HeatPilotHomeState | 'auto'): Promise<HeatPilotHomeState> {
    if (state === 'auto') {
      this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE_SOURCE, 'auto');
      if (this.getSettings().enabled && this.deps.getSeasonMode() === 'heat') {
        void this.ensureUserPresenceSubscription();
        this.scheduleEvaluation();
      }
      return this.resolveEffectiveHomeState(this.getSettings());
    }

    if (!VALID_HOME_STATES.has(state)) {
      throw new Error(`Invalid HeatPilot home state: ${String(state)}`);
    }
    const normalized = normalizeHomeState(state);
    this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE_SOURCE, 'manual');
    this.deps.settings.set(SETTING_HEATPILOT_HOME_STATE, normalized);
    this.lastResolvedHomeState = normalized;
    this.stopUserPresenceSubscription();

    if (this.getSettings().enabled && this.deps.getSeasonMode() === 'heat') {
      this.scheduleEvaluation();
    }
    return normalized;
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
    const effectiveHomeState =
      settings.homeStateSource === 'auto' ? this.lastResolvedHomeState : settings.homeState;
    return {
      mode: this.lastMode,
      reason: this.lastReason,
      reasonCode: this.lastDecision?.reason_code ?? null,
      dryRun: this.lastDecision ? this.lastDecision.dry_run : null,
      blockingRoom: this.lastDecision?.blocking_room ?? null,
      homeStateSource: settings.homeStateSource,
      homeState: effectiveHomeState,
      lastSuccessAt: this.lastSuccessAt !== null ? new Date(this.lastSuccessAt).toISOString() : null,
      lastError: this.lastError,
      dualActiveByHeatPilot: this.isAnyAcActive(),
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
      this.stopUserPresenceSubscription();
      return;
    }

    this.restartPollTimer(settings.pollIntervalMin);
    if (settings.homeStateSource === 'auto') {
      void this.ensureUserPresenceSubscription();
    }
    this.scheduleEvaluation(this.startupDelayMs);
  }

  public destroy(): void {
    this.destroyed = true;
    this.stopTimers();
    this.stopUserPresenceSubscription();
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
      // Winter -> Summer: stop HeatPilot, reset flags without forcing AC off (Summer cooling takes over)
      this.stopTimers();
      this.stopUserPresenceSubscription();
      this.lastAppliedAcState.clear();
      this.clearAllActiveTracking();
      this.consecutiveFailures = 0;
      this.lastError = null;
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    // Summer -> Winter: existing safety shutoff already turned off cooling devices
    this.lastAppliedAcState.clear();
    this.clearAllActiveTracking();
    const settings = this.getSettings();
    if (settings.enabled) {
      this.restartPollTimer(settings.pollIntervalMin);
      if (settings.homeStateSource === 'auto') {
        void this.ensureUserPresenceSubscription();
      }
      this.scheduleEvaluation();
    } else {
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
    }
  }

  /**
   * Called when a thermostat's HeatPilot role changes or when a device is removed
   * from `dualAcDeviceIds` / `coolingDeviceIds`.
   */
  public async handleDualDevicesRemoved(deviceIds: string[]): Promise<void> {
    const cleanIds = sanitizeDeviceIds(deviceIds);
    if (cleanIds.length === 0) return;

    if (!this.isAnyAcActive()) {
      for (const id of cleanIds) {
        this.lastAppliedAcState.delete(id);
      }
      return;
    }

    const activeMap = this.getActiveAcMap();
    const flatActive = this.getFlatActiveDeviceIds();
    const toTurnOff = cleanIds.filter((id) => flatActive.length === 0 || flatActive.includes(id));

    if (toTurnOff.length > 0) {
      await this.turnOffDevices(toTurnOff);
    }

    // Prune turned-off devices from per-thermostat active map
    for (const [thermostatId, ids] of Object.entries(activeMap)) {
      const remaining = ids.filter((id) => !toTurnOff.includes(id));
      if (remaining.length === 0) {
        delete activeMap[thermostatId];
        await this.restoreLoweredRadiatorsForThermostat(thermostatId);
      } else {
        activeMap[thermostatId] = remaining;
      }
    }
    this.saveActiveAcMap(activeMap);
  }

  public async onThermostatConfigChanged(): Promise<void> {
    const settings = this.getSettings();
    if (!settings.enabled || this.deps.getSeasonMode() !== 'heat') {
      if (this.isAnyAcActive()) {
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    const references = this.getReferenceThermostats();
    if (references.length !== 1) {
      this.stopTimers();
      this.stopUserPresenceSubscription();
      if (this.isAnyAcActive()) {
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    this.restartPollTimer(settings.pollIntervalMin);
    if (settings.homeStateSource === 'auto') {
      void this.ensureUserPresenceSubscription();
    }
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
      this.stopUserPresenceSubscription();
      if (!settings.enabled && this.isAnyAcActive()) {
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
      }
      await this.applyModeToAllThermostats('DISABLED', '', false, null);
      return;
    }

    const references = this.getReferenceThermostats();
    if (references.length !== 1) {
      if (this.isAnyAcActive()) {
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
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
      if (this.isAnyAcActive()) {
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
      }
      await this.applyErrorToActiveThermostats(reference, missingReason);
      return;
    }

    const effectiveHomeState = await this.resolveEffectiveHomeState(settings);
    const allThermostats = this.deps.getThermostats();
    const satelliteThermostats = allThermostats.filter(
      (t) => t.getHeatPilotConfig().role === 'satellite',
    );

    const satellites = satelliteThermostats.map((t) => {
      const temp = t.getCapabilityValue('measure_temperature');
      const target = t.getCapabilityValue('target_temperature');
      const cfg = t.getHeatPilotConfig();
      const hasAc = this.getValidDualAcIds(t).length > 0;
      return {
        name: t.getName(),
        temp_c: typeof temp === 'number' && Number.isFinite(temp) ? temp : null,
        target_c: typeof target === 'number' && Number.isFinite(target) ? target : null,
        active: Boolean(cfg.satelliteActive),
        has_ac: hasAc,
      };
    });

    const payload: HeatPilotEvaluateRequest = {
      home_state: effectiveHomeState,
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

      await this.applyDecision(reference, satelliteThermostats, response);
    } catch (err: unknown) {
      await this.handleEvaluationFailure(reference, settings, err);
    }
  }

  private async resolveEffectiveHomeState(
    settings: HeatPilotSettings,
  ): Promise<'awake' | 'asleep' | 'away' | 'vacation'> {
    if (settings.homeStateSource === 'manual') {
      const normalized = normalizeHomeState(settings.homeState);
      this.lastResolvedHomeState = normalized;
      return normalized;
    }

    if (typeof this.deps.getUsersPresence === 'function') {
      try {
        const users = await this.deps.getUsersPresence();
        const derived = deriveHomeStateFromUsers(users);
        this.lastResolvedHomeState = derived;
        return derived;
      } catch (err) {
        this.deps.logger.error('[HeatPilot] Failed to read Homey user presence; falling back:', err);
      }
    }

    return this.lastResolvedHomeState;
  }

  private async applyDecision(
    reference: VirtualThermostatDeviceContract,
    satelliteThermostats: VirtualThermostatDeviceContract[],
    response: HeatPilotEvaluateResponse,
  ): Promise<void> {
    const refId = reference.getThermostatId();
    const satStatusMap = new Map<string, { mode: HeatPilotMode; reason: string }>();

    // 1. Reference room (DUAL / OFF / Shadow)
    let refMode: HeatPilotMode;
    if (response.dry_run) {
      if (this.getActiveAcIdsForThermostat(refId).length > 0) {
        this.deps.logger.log('[HeatPilot] Backend switched to Shadow Mode (dry_run=true); turning off active DUAL AC.');
        await this.turnOffActiveAcForThermostat(refId);
      }
      refMode = response.mode === 'DUAL' ? 'SHADOW_DUAL' : 'SHADOW_OFF';
    } else if (response.mode === 'DUAL') {
      await this.applyAcHeatingForThermostat(reference, response.ac_target_c, response.ac_fan_mode ?? null);
      refMode = 'DUAL';
    } else {
      if (this.getActiveAcIdsForThermostat(refId).length > 0) {
        await this.turnOffActiveAcForThermostat(refId);
      }
      refMode = 'OFF';
    }

    // 2. AC-equipped satellite rooms (AC_ONLY / OFF / Shadow)
    const decisions = Array.isArray(response.satellite_decisions) ? response.satellite_decisions : [];
    for (const sat of satelliteThermostats) {
      const satId = sat.getThermostatId();
      const hasAc = this.getValidDualAcIds(sat).length > 0;
      if (!hasAc) {
        // Radiator-only satellite: ensure no stale AC/radiator setback remains
        if (this.getActiveAcIdsForThermostat(satId).length > 0) {
          await this.turnOffActiveAcForThermostat(satId);
        }
        await this.restoreLoweredRadiatorsForThermostat(satId);
        satStatusMap.set(satId, { mode: 'DISABLED', reason: '' });
        continue;
      }

      const decision = this.findSatelliteDecision(decisions, sat.getName());
      if (response.dry_run) {
        if (this.getActiveAcIdsForThermostat(satId).length > 0) {
          await this.turnOffActiveAcForThermostat(satId);
        }
        await this.restoreLoweredRadiatorsForThermostat(satId);
        const shadowSatMode: HeatPilotMode =
          decision?.mode === 'AC_ONLY' ? 'SHADOW_AC_ONLY' : 'SHADOW_OFF';
        satStatusMap.set(satId, {
          mode: shadowSatMode,
          reason: decision?.reason ?? response.reason,
        });
      } else if (decision && decision.ac_enabled && decision.mode === 'AC_ONLY') {
        await this.applyAcHeatingForThermostat(sat, decision.ac_target_c, decision.ac_fan_mode ?? null);
        await this.lowerRadiatorsForSatellite(sat);
        satStatusMap.set(satId, {
          mode: 'AC_ONLY',
          reason: decision.reason,
        });
      } else {
        if (this.getActiveAcIdsForThermostat(satId).length > 0) {
          await this.turnOffActiveAcForThermostat(satId);
        }
        await this.restoreLoweredRadiatorsForThermostat(satId);
        satStatusMap.set(satId, {
          mode: 'OFF',
          reason: decision?.reason ?? response.reason,
        });
      }
    }

    // 3. Update capabilities across all thermostats
    const allThermostats = this.deps.getThermostats();
    await Promise.allSettled(
      allThermostats.map((t) => {
        const id = t.getThermostatId();
        if (id === refId) {
          return t.setHeatPilotStatus(refMode, response.reason);
        }
        const satStatus = satStatusMap.get(id);
        if (satStatus) {
          return t.setHeatPilotStatus(satStatus.mode, satStatus.reason);
        }
        return t.setHeatPilotStatus('DISABLED', '');
      }),
    );

    await this.recordModeAndTrigger(
      refMode,
      response.reason,
      response.dry_run,
      response.blocking_room,
    );
  }

  private findSatelliteDecision(
    decisions: HeatPilotSatelliteDecision[],
    roomName: string,
  ): HeatPilotSatelliteDecision | undefined {
    const exact = decisions.find((d) => d.name === roomName);
    if (exact) return exact;
    const lower = roomName.toLowerCase();
    return decisions.find((d) => d.name.toLowerCase() === lower);
  }

  private getValidDualAcIds(thermostat: VirtualThermostatDeviceContract): string[] {
    const config = thermostat.getHeatPilotConfig();
    const linkedCoolingIds = new Set(thermostat.getBindings().coolingDeviceIds);
    return sanitizeDeviceIds(config.dualAcDeviceIds).filter((id) => linkedCoolingIds.has(id));
  }

  private async applyAcHeatingForThermostat(
    thermostat: VirtualThermostatDeviceContract,
    targetC: number | null,
    responseFanMode: string | null,
  ): Promise<void> {
    const thermostatId = thermostat.getThermostatId();
    const config = thermostat.getHeatPilotConfig();
    const candidateIds = this.getValidDualAcIds(thermostat);

    const previouslyActive = this.getActiveAcIdsForThermostat(thermostatId);
    const removedIds = previouslyActive.filter((id) => !candidateIds.includes(id));
    if (removedIds.length > 0) {
      await this.turnOffDevices(removedIds);
    }

    if (candidateIds.length === 0) {
      this.deps.logger.log(`[HeatPilot] No valid AC devices selected on "${thermostat.getName()}".`);
      this.setActiveAcIdsForThermostat(thermostatId, []);
      return;
    }

    const activatedIds: string[] = [];

    for (const deviceId of candidateIds) {
      try {
        const device = await this.deps.gateway.getDevice(deviceId);
        if (!device) {
          this.deps.logger.error(`[HeatPilot] AC device ${deviceId} not found.`);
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
          typeof targetC === 'number' &&
          Number.isFinite(targetC) &&
          device.capabilities.includes('target_temperature')
        ) {
          const clamped = clampTargetTemperature(
            targetC,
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
        const fanVal = config.fanQuietValue.trim() || (responseFanMode ?? '').trim();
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
        this.deps.logger.error(`[HeatPilot] Failed to apply AC heating on device ${deviceId}:`, err);
      }
    }

    this.setActiveAcIdsForThermostat(thermostatId, activatedIds);
  }

  /**
   * Keep smart radiator valves low/closed (15.0 °C clamped) while a satellite room is heating in AC_ONLY.
   */
  private async lowerRadiatorsForSatellite(satellite: VirtualThermostatDeviceContract): Promise<void> {
    const satId = satellite.getThermostatId();
    const radiatorIds = sanitizeDeviceIds(satellite.getBindings().heatingDeviceIds);
    if (radiatorIds.length === 0) return;

    const loweredMap = this.getLoweredRadiatorsMap();
    const alreadyLowered = new Set(loweredMap[satId] ?? []);
    const nextLowered: string[] = [];

    for (const deviceId of radiatorIds) {
      try {
        const device = await this.deps.gateway.getDevice(deviceId);
        if (!device || !device.capabilities.includes('target_temperature')) continue;

        const setback = clampTargetTemperature(
          SATELLITE_RADIATOR_SETBACK_C,
          device.capabilitiesObj?.target_temperature,
        );
        const currentTarget = device.capabilitiesObj?.target_temperature?.value;
        if (!alreadyLowered.has(deviceId) || currentTarget !== setback) {
          await this.deps.gateway.setCapabilityValue(deviceId, 'target_temperature', setback);
        }
        nextLowered.push(deviceId);
      } catch (err) {
        this.deps.logger.error(
          `[HeatPilot] Failed to lower radiator ${deviceId} for AC_ONLY satellite "${satellite.getName()}":`,
          err,
        );
      }
    }

    if (nextLowered.length > 0) {
      loweredMap[satId] = nextLowered;
      this.saveLoweredRadiatorsMap(loweredMap);
    }
  }

  /**
   * Restore smart radiator valves back to the satellite thermostat's normal target_temperature
   * when AC_ONLY ends (OFF, Shadow Mode, watchdog ERROR, or disable).
   */
  private async restoreLoweredRadiatorsForThermostat(thermostatId: string): Promise<void> {
    const loweredMap = this.getLoweredRadiatorsMap();
    const loweredIds = sanitizeDeviceIds(loweredMap[thermostatId]);
    if (loweredIds.length === 0) return;

    const thermostat = this.deps.getThermostats().find(
      (t) => t.getThermostatId() === thermostatId,
    );
    const targetTemp = thermostat?.getCapabilityValue('target_temperature');

    if (typeof targetTemp === 'number' && Number.isFinite(targetTemp)) {
      for (const deviceId of loweredIds) {
        try {
          const device = await this.deps.gateway.getDevice(deviceId);
          if (!device || !device.capabilities.includes('target_temperature')) continue;
          const clamped = clampTargetTemperature(
            targetTemp,
            device.capabilitiesObj?.target_temperature,
          );
          await this.deps.gateway.setCapabilityValue(deviceId, 'target_temperature', clamped);
        } catch (err) {
          this.deps.logger.error(
            `[HeatPilot] Failed to restore radiator ${deviceId} for thermostat ${thermostatId}:`,
            err,
          );
        }
      }
    }

    delete loweredMap[thermostatId];
    this.saveLoweredRadiatorsMap(loweredMap);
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
      if (this.isAnyAcActive()) {
        this.deps.logger.log('[HeatPilot] Watchdog triggered; turning off all active HeatPilot AC devices.');
        await this.turnOffAllActiveDevicesAndRestoreRadiators();
      }
      await this.applyErrorToActiveThermostats(reference, reason);
    }
  }

  private async applyErrorToActiveThermostats(
    reference: VirtualThermostatDeviceContract,
    reason: string,
  ): Promise<void> {
    const refId = reference.getThermostatId();
    const thermostats = this.deps.getThermostats();
    await Promise.allSettled(
      thermostats.map((t) => {
        const id = t.getThermostatId();
        const cfg = t.getHeatPilotConfig();
        const isAcSatellite = cfg.role === 'satellite' && this.getValidDualAcIds(t).length > 0;
        if (id === refId || isAcSatellite) {
          return t.setHeatPilotStatus('ERROR', reason);
        }
        return t.setHeatPilotStatus('DISABLED', '');
      }),
    );
    await this.recordModeAndTrigger('ERROR', reason, false, null);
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

  private async turnOffActiveAcForThermostat(thermostatId: string): Promise<void> {
    const ids = this.getActiveAcIdsForThermostat(thermostatId);
    if (ids.length > 0) {
      await this.turnOffDevices(ids);
    }
    this.setActiveAcIdsForThermostat(thermostatId, []);
  }

  private async turnOffAllActiveDevicesAndRestoreRadiators(): Promise<void> {
    const allIds = new Set<string>(this.getFlatActiveDeviceIds());
    const ref = this.getReferenceThermostats()[0];
    if (ref && this.isAnyAcActive()) {
      for (const id of ref.getHeatPilotConfig().dualAcDeviceIds) {
        allIds.add(id);
      }
    }

    await this.turnOffDevices(Array.from(allIds));

    const loweredMap = this.getLoweredRadiatorsMap();
    for (const thermostatId of Object.keys(loweredMap)) {
      await this.restoreLoweredRadiatorsForThermostat(thermostatId);
    }

    this.lastAppliedAcState.clear();
    this.clearAllActiveTracking();
  }

  private async turnOffDevices(deviceIds: string[]): Promise<void> {
    for (const deviceId of sanitizeDeviceIds(deviceIds)) {
      try {
        const device = await this.deps.gateway.getDevice(deviceId);
        if (device && device.capabilities.includes('onoff')) {
          await this.deps.gateway.setCapabilityValue(deviceId, 'onoff', false);
        }
      } catch (err) {
        this.deps.logger.error(`[HeatPilot] Failed to turn off AC device ${deviceId}:`, err);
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

  private isAnyAcActive(): boolean {
    if (this.deps.settings.get(SETTING_HEATPILOT_DUAL_ACTIVE) === true) {
      return true;
    }
    const map = this.getActiveAcMap();
    return Object.values(map).some((ids) => ids.length > 0);
  }

  private getFlatActiveDeviceIds(): string[] {
    const combined = new Set<string>(
      sanitizeDeviceIds(this.deps.settings.get(SETTING_HEATPILOT_ACTIVE_DUAL_IDS)),
    );
    for (const ids of Object.values(this.getActiveAcMap())) {
      for (const id of ids) {
        combined.add(id);
      }
    }
    return Array.from(combined);
  }

  private getActiveAcMap(): Record<string, string[]> {
    const raw = this.deps.settings.get(SETTING_HEATPILOT_ACTIVE_AC_MAP);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      // Backward compatibility: migrate legacy flat active DUAL IDs to reference thermostat if present
      const legacyActive = this.deps.settings.get(SETTING_HEATPILOT_DUAL_ACTIVE) === true;
      const legacyIds = sanitizeDeviceIds(this.deps.settings.get(SETTING_HEATPILOT_ACTIVE_DUAL_IDS));
      if (legacyActive && legacyIds.length > 0) {
        const ref = this.getReferenceThermostats()[0];
        if (ref) {
          return { [ref.getThermostatId()]: legacyIds };
        }
      }
      return {};
    }
    const result: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const ids = sanitizeDeviceIds(v);
      if (ids.length > 0) {
        result[k] = ids;
      }
    }
    return result;
  }

  private saveActiveAcMap(map: Record<string, string[]>): void {
    const clean: Record<string, string[]> = {};
    const flat: string[] = [];
    for (const [k, v] of Object.entries(map)) {
      const ids = sanitizeDeviceIds(v);
      if (ids.length > 0) {
        clean[k] = ids;
        flat.push(...ids);
      }
    }
    const uniqueFlat = sanitizeDeviceIds(flat);
    this.deps.settings.set(SETTING_HEATPILOT_ACTIVE_AC_MAP, clean);
    this.deps.settings.set(SETTING_HEATPILOT_DUAL_ACTIVE, uniqueFlat.length > 0);
    this.deps.settings.set(SETTING_HEATPILOT_ACTIVE_DUAL_IDS, uniqueFlat);
  }

  private getActiveAcIdsForThermostat(thermostatId: string): string[] {
    return this.getActiveAcMap()[thermostatId] ?? [];
  }

  private setActiveAcIdsForThermostat(thermostatId: string, deviceIds: string[]): void {
    const map = this.getActiveAcMap();
    const clean = sanitizeDeviceIds(deviceIds);
    if (clean.length === 0) {
      delete map[thermostatId];
    } else {
      map[thermostatId] = clean;
    }
    this.saveActiveAcMap(map);
  }

  private clearAllActiveTracking(): void {
    this.deps.settings.set(SETTING_HEATPILOT_ACTIVE_AC_MAP, {});
    this.deps.settings.set(SETTING_HEATPILOT_DUAL_ACTIVE, false);
    this.deps.settings.set(SETTING_HEATPILOT_ACTIVE_DUAL_IDS, []);
    this.deps.settings.set(SETTING_HEATPILOT_LOWERED_RADIATORS, {});
  }

  private getLoweredRadiatorsMap(): Record<string, string[]> {
    const raw = this.deps.settings.get(SETTING_HEATPILOT_LOWERED_RADIATORS);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const result: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const ids = sanitizeDeviceIds(v);
      if (ids.length > 0) {
        result[k] = ids;
      }
    }
    return result;
  }

  private saveLoweredRadiatorsMap(map: Record<string, string[]>): void {
    this.deps.settings.set(SETTING_HEATPILOT_LOWERED_RADIATORS, map);
  }

  private async ensureUserPresenceSubscription(): Promise<void> {
    if (this.destroyed || this.userPresenceHandle) return;
    if (typeof this.deps.subscribeToUserPresence !== 'function') return;

    const handle = await this.deps.subscribeToUserPresence(() => {
      if (this.destroyed) return;
      if (this.getSettings().homeStateSource === 'auto') {
        this.scheduleEvaluation();
      }
    });

    if (!handle) return;
    if (this.destroyed || this.getSettings().homeStateSource !== 'auto') {
      handle.destroy();
      return;
    }
    this.userPresenceHandle = handle;
  }

  private stopUserPresenceSubscription(): void {
    if (this.userPresenceHandle) {
      try {
        this.userPresenceHandle.destroy();
      } catch (err) {
        this.deps.logger.error('[HeatPilot] Error destroying user presence subscription:', err);
      }
      this.userPresenceHandle = null;
    }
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
