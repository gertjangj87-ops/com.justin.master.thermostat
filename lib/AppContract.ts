import { HomeyApiService } from './HomeyApiService';
import { ThermostatController } from './ThermostatController';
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
} from './types';

export interface VirtualThermostatDeviceContract {
  getThermostatId(): string;
  getId(): string;
  getName(): string;
  getBindings(): ThermostatBindings;
  updateBindings(
    bindings: Partial<ThermostatBindings>,
    extraExcludeIds?: Set<string>,
  ): Promise<ThermostatBindings>;
  syncSeasonMode(mode: SeasonMode, resetOnOff?: boolean): Promise<void>;
  getCapabilityValue(capabilityId: string): unknown;
  getHeatPilotConfig(): HeatPilotThermostatConfig;
  updateHeatPilotConfig(config: Partial<HeatPilotThermostatConfig>): Promise<HeatPilotThermostatConfig>;
  setHeatPilotStatus(mode: HeatPilotMode, reason: string): Promise<void>;
}

export interface SeasonSwitchDeviceContract {
  syncSeasonMode(mode: SeasonMode): Promise<void>;
}

export interface SeasonalThermostatAppContract {
  readonly homeyApiService: HomeyApiService;
  readonly controller: ThermostatController;
  getSeasonMode(): SeasonMode;
  setSeasonMode(mode: SeasonMode): Promise<SeasonMode>;
  getOverviewPayload(): Promise<AppOverviewPayload>;
  updateThermostatBindings(
    thermostatId: string,
    bindings: Partial<ThermostatBindings>,
  ): Promise<ThermostatBindings>;
  getHeatPilotSettings(): HeatPilotSettings;
  updateHeatPilotSettings(partial: Partial<HeatPilotSettings>): Promise<HeatPilotSettings>;
  setHeatPilotHomeState(state: HeatPilotHomeState | 'auto'): Promise<HeatPilotHomeState>;
  setHeatPilotOverride(mode: HeatPilotOverrideMode, durationMinutes?: number): Promise<void>;
  testHeatPilotConnection(urlOverride?: string): Promise<HeatPilotHealthResponse>;
  updateThermostatHeatPilotConfig(
    thermostatId: string,
    config: Partial<HeatPilotThermostatConfig>,
  ): Promise<HeatPilotThermostatConfig>;
  hasOtherReferenceThermostat(excludeThermostatId: string): boolean;
  notifyHeatPilotStateChanged(reason?: string): void;
  notifyDualDevicesRemoved(deviceIds: string[]): Promise<void>;
}
