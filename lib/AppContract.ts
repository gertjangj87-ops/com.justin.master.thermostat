import { HomeyApiService } from './HomeyApiService';
import { ThermostatController } from './ThermostatController';
import { AppOverviewPayload, SeasonMode, ThermostatBindings } from './types';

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
}
