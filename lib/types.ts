export type SeasonMode = 'heat' | 'cool';

export type HeatPilotRole = 'none' | 'reference' | 'satellite';

export type HeatPilotHomeState =
  | 'awake'
  | 'asleep'
  | 'away'
  | 'vacation'
  | 'wakker'
  | 'slapen'
  | 'afwezig'
  | 'vakantie';

export type HeatPilotHomeStateSource = 'auto' | 'manual';

export type HeatPilotMode =
  | 'DISABLED'
  | 'OFF'
  | 'DUAL'
  | 'AC_ONLY'
  | 'SHADOW_OFF'
  | 'SHADOW_DUAL'
  | 'SHADOW_AC_ONLY'
  | 'ERROR';

export type HeatPilotOverrideMode = 'DUAL' | 'OFF' | 'AUTO';

export interface HeatPilotSettings {
  enabled: boolean;
  url: string;
  apiKey: string;
  timeoutMs: number;
  pollIntervalMin: number;
  homeStateSource: HeatPilotHomeStateSource;
  homeState: HeatPilotHomeState;
}

export interface HomeyUserPresence {
  id: string;
  name: string;
  enabled: boolean;
  present: boolean | null;
  asleep: boolean | null;
}

export interface HeatPilotThermostatConfig {
  role: HeatPilotRole;
  dualAcDeviceIds: string[];
  fanCapability: string;
  fanQuietValue: string;
  satelliteActive: boolean;
}

export interface HeatPilotHealthResponse {
  status: string;
  dry_run: boolean;
  venuspilot?: { stale?: boolean; last_fetch_utc?: string | null };
  weather?: { stale?: boolean; last_fetch_utc?: string | null };
  last_evaluation_utc?: string | null;
}

export interface HeatPilotEvaluateRequest {
  home_state: HeatPilotHomeState;
  reference_room: {
    name: string;
    temp_c: number;
    target_c: number;
  };
  satellite_rooms: Array<{
    name: string;
    temp_c: number | null;
    target_c: number | null;
    active: boolean;
    has_ac: boolean;
  }>;
}

export interface HeatPilotSatelliteDecision {
  name: string;
  mode: 'AC_ONLY' | 'OFF';
  raw_mode?: string;
  dwell_held?: boolean;
  reason_code?: string;
  reason: string;
  ac_enabled: boolean;
  ac_target_c: number | null;
  ac_fan_mode?: string | null;
}

export interface HeatPilotEvaluateResponse {
  timestamp_utc: string;
  dry_run: boolean;
  mode: 'DUAL' | 'OFF';
  raw_mode?: string;
  dwell_held?: boolean;
  reason_code?: string;
  reason: string;
  ac_enabled: boolean;
  ac_target_c: number | null;
  ac_target_offset_c?: number;
  ac_fan_mode?: string | null;
  blocking_room: string | null;
  satellite_decisions: HeatPilotSatelliteDecision[];
  economics?: Record<string, unknown>;
  stale?: {
    venuspilot?: boolean;
    weather?: boolean;
  };
}

export interface HeatPilotStatusSnapshot {
  mode: HeatPilotMode;
  reason: string;
  reasonCode: string | null;
  dryRun: boolean | null;
  blockingRoom: string | null;
  homeStateSource: HeatPilotHomeStateSource;
  homeState: HeatPilotHomeState;
  lastSuccessAt: string | null;
  lastError: string | null;
  dualActiveByHeatPilot: boolean;
  consecutiveFailures: number;
}

export interface ThermostatBindings {
  heatingDeviceIds: string[];
  coolingDeviceIds: string[];
  sensorDeviceIds: string[];
}

export interface CapabilityDescriptor {
  id?: string;
  value?: unknown;
  min?: number;
  max?: number;
  step?: number;
  values?: Array<{ id: string; title?: Record<string, string> | string }>;
}

/**
 * Minimal normalized device representation decoupled from `homey-api`
 * so core thermostat logic can be cleanly unit-tested.
 */
export interface ClimateDeviceInfo {
  id: string;
  name: string;
  zoneId: string;
  zoneName: string;
  class: string;
  driverId: string;
  available: boolean;
  capabilities: string[];
  capabilitiesObj: Record<string, CapabilityDescriptor | undefined>;
  isClimateRelevant: boolean;
  supportsHeatMode?: boolean;
}

export interface ThermostatOverviewItem {
  deviceId: string;
  name: string;
  zoneName: string;
  targetTemperature: number | null;
  measureTemperature: number | null;
  onoff: boolean;
  bindings: ThermostatBindings;
  heatpilot: HeatPilotThermostatConfig;
  heatpilotMode: HeatPilotMode;
  heatpilotReason: string;
}

export interface AppOverviewPayload {
  seasonMode: SeasonMode;
  thermostats: ThermostatOverviewItem[];
  devices: ClimateDeviceInfo[];
  duplicateAssignments: Record<string, string[]>;
  heatpilot: {
    settings: HeatPilotSettings;
    status: HeatPilotStatusSnapshot;
  };
}

export interface DeviceCommandResult {
  deviceId: string;
  capabilityId: string;
  value: unknown;
  success: boolean;
  error?: string;
}

export interface Logger {
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface DeviceGateway {
  getDevice(deviceId: string): Promise<ClimateDeviceInfo | null>;
  setCapabilityValue(deviceId: string, capabilityId: string, value: unknown): Promise<void>;
}
