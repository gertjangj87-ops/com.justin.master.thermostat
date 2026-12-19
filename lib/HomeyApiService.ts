import Homey from 'homey';
import { HomeyAPI } from 'homey-api';
import {
  CapabilityDescriptor,
  ClimateDeviceInfo,
  DeviceGateway,
  Logger,
} from './types';
import { isClimateRelevantDevice, isOwnAppDevice } from './ThermostatController';

export interface CapabilitySubscriptionHandle {
  destroy(): void;
}

interface RawHomeyApiDevice {
  id: string;
  name: string;
  zone: string;
  data?: { id?: string };
  class?: string;
  virtualClass?: string | null;
  driverId?: string;
  driverUri?: string;
  available?: boolean;
  capabilities?: string[];
  capabilitiesObj?: Record<string, CapabilityDescriptor | undefined>;
  makeCapabilityInstance?: (
    capabilityId: string,
    listener: (value: unknown) => void,
  ) => CapabilitySubscriptionHandle;
}

interface RawHomeyZone {
  id: string;
  name: string;
}

/**
 * Shared singleton wrapper around `HomeyAPI.createAppAPI()` (requires `homey:manager:api`).
 * Centralizes device/zone discovery, capability writes, and realtime sensor subscriptions.
 */
export class HomeyApiService implements DeviceGateway {
  private readonly homey: Homey.Homey;
  private readonly logger: Logger;
  private readonly appId: string;
  // Typed loosely as ReturnType<typeof HomeyAPI.createAppAPI> resolved instance to avoid
  // minor version drift between `homey-api` minor releases while remaining strictly typed externally.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private api: any | null = null;
  private initPromise: Promise<void> | null = null;
  private zonesCache: { map: Map<string, string>; expiresAt: number } | null = null;

  constructor(homey: Homey.Homey, logger: Logger, appId = 'com.virtualthermostat.climate') {
    this.homey = homey;
    this.logger = logger;
    this.appId = appId;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.api) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.api = await HomeyAPI.createAppAPI({
          homey: this.homey,
        });
        this.logger.log('[HomeyApiService] HomeyAPI initialized via createAppAPI');
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  public async getZonesMap(forceRefresh = false): Promise<Map<string, string>> {
    await this.ensureInitialized();
    const now = Date.now();
    if (!forceRefresh && this.zonesCache && now < this.zonesCache.expiresAt) {
      return this.zonesCache.map;
    }

    const rawZones = (await this.api.zones.getZones()) as Record<string, RawHomeyZone>;
    const map = new Map<string, string>();
    for (const zone of Object.values(rawZones)) {
      if (zone && zone.id) {
        map.set(zone.id, zone.name || 'Unknown Zone');
      }
    }
    this.zonesCache = { map, expiresAt: now + 30_000 };
    return map;
  }

  /**
   * Return all selectable Homey devices (excluding this app's own virtual devices to prevent loops),
   * enriched with zone names and sorted by zone name then device name.
   */
  public async listSelectableDevices(): Promise<ClimateDeviceInfo[]> {
    await this.ensureInitialized();
    const [rawDevices, zonesMap] = await Promise.all([
      this.api.devices.getDevices() as Promise<Record<string, RawHomeyApiDevice>>,
      this.getZonesMap(true),
    ]);

    const result: ClimateDeviceInfo[] = [];
    const rawList = Object.values(rawDevices || {});

    for (const raw of rawList) {
      if (!raw || !raw.id) continue;
      const driverRef = raw.driverId || '';
      if (isOwnAppDevice(driverRef, this.appId)) {
        continue;
      }

      const normalized = this.normalizeDevice(raw, zonesMap, false);
      result.push(normalized);
    }

    const climateCount = result.filter((d) => d.isClimateRelevant).length;
    this.logger.log(
      `[HomeyApiService] Discovered ${result.length} selectable device(s) (${climateCount} climate-relevant, ${rawList.length} total in Homey).`,
    );

    result.sort((a, b) => {
      const zoneCompare = a.zoneName.localeCompare(b.zoneName);
      if (zoneCompare !== 0) return zoneCompare;
      return a.name.localeCompare(b.name);
    });

    return result;
  }

  public async getDevice(deviceId: string): Promise<ClimateDeviceInfo | null> {
    await this.ensureInitialized();
    try {
      const [raw, zonesMap] = await Promise.all([
        this.api.devices.getDevice({ id: deviceId }) as Promise<RawHomeyApiDevice>,
        this.getZonesMap(),
      ]);
      if (!raw || !raw.id) return null;
      return this.normalizeDevice(raw, zonesMap, true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[HomeyApiService] Could not fetch device ${deviceId}: ${message}`);
      return null;
    }
  }

  public async getDeviceZoneName(deviceId: string): Promise<string> {
    const device = await this.getDevice(deviceId);
    return device?.zoneName || 'Unknown Zone';
  }

  /**
   * Map this app's own device `data.id` values to their current Homey zone names
   * for display in the App Settings overview.
   */
  public async getOwnDeviceZoneNames(): Promise<Map<string, string>> {
    await this.ensureInitialized();
    const [rawDevices, zonesMap] = await Promise.all([
      this.api.devices.getDevices() as Promise<Record<string, RawHomeyApiDevice>>,
      this.getZonesMap(true),
    ]);

    const result = new Map<string, string>();
    for (const raw of Object.values(rawDevices)) {
      if (!raw) continue;
      const driverRef = raw.driverId || '';
      if (!isOwnAppDevice(driverRef, this.appId)) continue;
      const dataId = raw.data?.id;
      if (dataId) {
        result.set(dataId, zonesMap.get(raw.zone) || 'Unassigned');
      }
    }
    return result;
  }

  public async setCapabilityValue(
    deviceId: string,
    capabilityId: string,
    value: unknown,
  ): Promise<void> {
    await this.ensureInitialized();
    await this.api.devices.setCapabilityValue({
      deviceId,
      capabilityId,
      value,
    });
  }

  /**
   * Subscribe to realtime capability updates on an external Homey device.
   * Caller MUST invoke `.destroy()` on the returned handle during cleanup to prevent memory leaks.
   */
  public async subscribeToCapability(
    deviceId: string,
    capabilityId: string,
    onChange: (value: unknown) => void,
  ): Promise<{ currentValue: unknown; handle: CapabilitySubscriptionHandle } | null> {
    await this.ensureInitialized();
    try {
      const raw = (await this.api.devices.getDevice({ id: deviceId })) as RawHomeyApiDevice;
      if (!raw || !raw.capabilities?.includes(capabilityId)) {
        return null;
      }
      if (typeof raw.makeCapabilityInstance !== 'function') {
        return null;
      }

      const currentValue = raw.capabilitiesObj?.[capabilityId]?.value;
      const handle = raw.makeCapabilityInstance(capabilityId, onChange);
      return { currentValue, handle };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[HomeyApiService] Failed to subscribe to ${capabilityId} on device ${deviceId}: ${message}`,
      );
      return null;
    }
  }

  private normalizeDevice(
    raw: RawHomeyApiDevice,
    zonesMap: Map<string, string>,
    includeCapabilityDetails = false,
  ): ClimateDeviceInfo {
    const deviceClass = raw.virtualClass || raw.class || 'other';
    const rawCapsObj = raw.capabilitiesObj || {};
    const capabilities = Array.isArray(raw.capabilities) && raw.capabilities.length > 0
      ? [...raw.capabilities]
      : Object.keys(rawCapsObj);
    const driverId = raw.driverId || '';
    const name = raw.name || raw.id;

    // Keep UI payloads compact & pure JSON; only clone needed capability metadata when controlling a device
    const capabilitiesObj: Record<string, CapabilityDescriptor | undefined> = {};
    if (includeCapabilityDetails) {
      for (const capId of ['target_temperature', 'thermostat_mode', 'onoff', 'measure_temperature']) {
        const desc = rawCapsObj[capId];
        if (!desc) continue;
        capabilitiesObj[capId] = {
          id: capId,
          value: desc.value,
          min: desc.min,
          max: desc.max,
          step: desc.step,
          values: Array.isArray(desc.values)
            ? desc.values.map((v) => ({ id: v.id }))
            : undefined,
        };
      }
    }

    return {
      id: raw.id,
      name,
      zoneId: raw.zone || '',
      zoneName: zonesMap.get(raw.zone) || 'Unassigned',
      class: deviceClass,
      driverId,
      available: raw.available !== false,
      capabilities,
      capabilitiesObj,
      isClimateRelevant: isClimateRelevantDevice(deviceClass, capabilities, name),
    };
  }
}
