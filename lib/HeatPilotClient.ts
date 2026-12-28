import {
  CapabilityDescriptor,
  HeatPilotEvaluateRequest,
  HeatPilotEvaluateResponse,
  HeatPilotHealthResponse,
  HeatPilotOverrideMode,
  HeatPilotSatelliteDecision,
} from './types';

export const HEATPILOT_DEFAULT_URL = 'http://192.168.1.62:8090';
export const HEATPILOT_TIMEOUT_MS = 5000;

export class HeatPilotApiError extends Error {
  public readonly statusCode: number | null;
  public readonly isTimeout: boolean;

  constructor(message: string, statusCode: number | null = null, isTimeout = false) {
    super(message);
    this.name = 'HeatPilotApiError';
    this.statusCode = statusCode;
    this.isTimeout = isTimeout;
  }
}

/**
 * Normalize a HeatPilot base URL: trim whitespace, strip trailing slashes,
 * and ensure an http(s) scheme is used.
 */
export function normalizeHeatPilotUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new HeatPilotApiError('HeatPilot URL is empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HeatPilotApiError(`Invalid HeatPilot URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HeatPilotApiError(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return trimmed;
}

/**
 * Check whether a device's `thermostat_mode` capability explicitly supports `'heat'`.
 * Returns `false` if the device has no `thermostat_mode` capability or if its values
 * list excludes `'heat'`.
 */
export function supportsHeatThermostatMode(
  capabilities: string[],
  thermostatModeCap?: CapabilityDescriptor,
): boolean {
  if (!capabilities.includes('thermostat_mode')) {
    return false;
  }
  if (
    !thermostatModeCap?.values ||
    !Array.isArray(thermostatModeCap.values) ||
    thermostatModeCap.values.length === 0
  ) {
    return true;
  }
  return thermostatModeCap.values.some((entry) => entry.id === 'heat');
}

export interface HeatPilotHttpClient {
  checkHealth(baseUrl: string, timeoutMs?: number): Promise<HeatPilotHealthResponse>;
  evaluate(
    baseUrl: string,
    apiKey: string,
    payload: HeatPilotEvaluateRequest,
    timeoutMs?: number,
  ): Promise<HeatPilotEvaluateResponse>;
  setOverride(
    baseUrl: string,
    apiKey: string,
    mode: HeatPilotOverrideMode,
    durationMinutes?: number,
    timeoutMs?: number,
  ): Promise<void>;
}

type FetchLike = typeof fetch;

export class HeatPilotClient implements HeatPilotHttpClient {
  private readonly fetchFn: FetchLike;
  private readonly defaultTimeoutMs: number;

  constructor(fetchFn: FetchLike = globalThis.fetch, timeoutMs = HEATPILOT_TIMEOUT_MS) {
    this.fetchFn = fetchFn;
    this.defaultTimeoutMs = timeoutMs;
  }

  public async checkHealth(baseUrl: string, timeoutMs?: number): Promise<HeatPilotHealthResponse> {
    const normalized = normalizeHeatPilotUrl(baseUrl);
    const data = await this.requestJson(
      `${normalized}/health`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
      },
      timeoutMs,
    );

    if (!data || typeof data !== 'object' || typeof (data as Record<string, unknown>).status !== 'string') {
      throw new HeatPilotApiError('Invalid health response from HeatPilot.');
    }

    return data as HeatPilotHealthResponse;
  }

  public async evaluate(
    baseUrl: string,
    apiKey: string,
    payload: HeatPilotEvaluateRequest,
    timeoutMs?: number,
  ): Promise<HeatPilotEvaluateResponse> {
    const normalized = normalizeHeatPilotUrl(baseUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    const data = await this.requestJson(
      `${normalized}/api/v1/evaluate`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );

    const record = data as Record<string, unknown> | null;
    if (
      !record ||
      typeof record !== 'object' ||
      (record.mode !== 'DUAL' && record.mode !== 'OFF') ||
      typeof record.dry_run !== 'boolean'
    ) {
      throw new HeatPilotApiError('Invalid evaluation response from HeatPilot.');
    }

    const rawSatDecisions = Array.isArray(record.satellite_decisions)
      ? record.satellite_decisions
      : [];
    const satellite_decisions: HeatPilotSatelliteDecision[] = [];
    for (const entry of rawSatDecisions) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.name !== 'string' || !item.name) continue;
      if (item.mode !== 'AC_ONLY' && item.mode !== 'OFF') continue;
      satellite_decisions.push({
        name: item.name,
        mode: item.mode,
        raw_mode: typeof item.raw_mode === 'string' ? item.raw_mode : undefined,
        dwell_held: typeof item.dwell_held === 'boolean' ? item.dwell_held : undefined,
        reason_code: typeof item.reason_code === 'string' ? item.reason_code : undefined,
        reason: typeof item.reason === 'string' ? item.reason : '',
        ac_enabled: Boolean(item.ac_enabled),
        ac_target_c: typeof item.ac_target_c === 'number' && Number.isFinite(item.ac_target_c)
          ? item.ac_target_c
          : null,
        ac_fan_mode: typeof item.ac_fan_mode === 'string' ? item.ac_fan_mode : null,
      });
    }

    return {
      timestamp_utc: typeof record.timestamp_utc === 'string' ? record.timestamp_utc : new Date().toISOString(),
      dry_run: record.dry_run,
      mode: record.mode,
      raw_mode: typeof record.raw_mode === 'string' ? record.raw_mode : undefined,
      dwell_held: typeof record.dwell_held === 'boolean' ? record.dwell_held : undefined,
      reason_code: typeof record.reason_code === 'string' ? record.reason_code : undefined,
      reason: typeof record.reason === 'string' ? record.reason : '',
      ac_enabled: Boolean(record.ac_enabled),
      ac_target_c: typeof record.ac_target_c === 'number' && Number.isFinite(record.ac_target_c)
        ? record.ac_target_c
        : null,
      ac_target_offset_c: typeof record.ac_target_offset_c === 'number' ? record.ac_target_offset_c : undefined,
      ac_fan_mode: typeof record.ac_fan_mode === 'string' ? record.ac_fan_mode : null,
      blocking_room: typeof record.blocking_room === 'string' ? record.blocking_room : null,
      satellite_decisions,
      economics: record.economics && typeof record.economics === 'object'
        ? (record.economics as Record<string, unknown>)
        : undefined,
      stale: record.stale && typeof record.stale === 'object'
        ? (record.stale as { venuspilot?: boolean; weather?: boolean })
        : undefined,
    };
  }

  public async setOverride(
    baseUrl: string,
    apiKey: string,
    mode: HeatPilotOverrideMode,
    durationMinutes = 60,
    timeoutMs?: number,
  ): Promise<void> {
    const normalized = normalizeHeatPilotUrl(baseUrl);
    const clampedDuration = Math.max(5, Math.min(1440, Math.round(durationMinutes)));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    await this.requestJson(
      `${normalized}/api/v1/override`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mode,
          duration_minutes: clampedDuration,
        }),
      },
      timeoutMs,
    );
  }

  private async requestJson(url: string, init: RequestInit, timeoutMs?: number): Promise<unknown> {
    const effectiveTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.min(HEATPILOT_TIMEOUT_MS, Math.max(500, Math.round(timeoutMs)))
        : this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const response = await this.fetchFn(url, {
        ...init,
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          const text = await response.text();
          if (text) detail = text.slice(0, 160);
        } catch {
          // ignore body read errors
        }
        throw new HeatPilotApiError(
          detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`,
          response.status,
          false,
        );
      }

      try {
        return await response.json();
      } catch {
        throw new HeatPilotApiError('Invalid JSON response from HeatPilot.', response.status, false);
      }
    } catch (err: unknown) {
      if (err instanceof HeatPilotApiError) {
        throw err;
      }
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new HeatPilotApiError('timeout', null, true);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new HeatPilotApiError(message || 'Network error', null, false);
    } finally {
      clearTimeout(timer);
    }
  }
}
