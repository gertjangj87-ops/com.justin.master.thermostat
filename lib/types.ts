export type SeasonMode = 'heat' | 'cool';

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
}

export interface ThermostatOverviewItem {
  deviceId: string;
  name: string;
  zoneName: string;
  targetTemperature: number | null;
  measureTemperature: number | null;
  onoff: boolean;
  bindings: ThermostatBindings;
}

export interface AppOverviewPayload {
  seasonMode: SeasonMode;
  thermostats: ThermostatOverviewItem[];
  devices: ClimateDeviceInfo[];
  duplicateAssignments: Record<string, string[]>;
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
