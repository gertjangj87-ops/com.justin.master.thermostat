import Homey from 'homey';
import { HomeyAPI } from 'homey-api';
import {
  CapabilityDescriptor,
  ClimateDeviceInfo,
  DeviceGateway,
  HomeyUserPresence,
  Logger,
} from './types';
import { isClimateRelevantDevice, isOwnAppDevice } from './ThermostatController';
import { supportsHeatThermostatMode } from './HeatPilotClient';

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

interface RawHomeyUser {
  id: string;
  name?: string | null;
  enabled?: boolean;
  present?: boolean | null;
  asleep?: boolean | null;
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

  constructor(homey: Homey.Homey, logger: Logger, appId = 'com.venuspilot.master.thermostat') {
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

  public destroy(): void {
    if (this.api && typeof this.api.destroy === 'function') {
      try {
        this.api.destroy();
      } catch (err) {
        this.logger.error('[HomeyApiService] Error destroying HomeyAPI instance:', err);
      }
    }
    this.api = null;
    this.initPromise = null;
    this.zonesCache = null;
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
   * Fetch all devices and zones in a single pass, returning selectable external devices,
   * own-app device zone names (keyed by `data.id` and Homey device `id`), and own-app device IDs.
   */
  public async listSelectableDevicesAndOwnZones(): Promise<{
    devices: ClimateDeviceInfo[];
    ownZoneNames: Map<string, string>;
    ownDeviceIds: Set<string>;
  }> {
    await this.ensureInitialized();
    const [rawDevices, zonesMap] = await Promise.all([
      this.api.devices.getDevices() as Promise<Record<string, RawHomeyApiDevice>>,
      this.getZonesMap(true),
    ]);

    const devices: ClimateDeviceInfo[] = [];
    const ownZoneNames = new Map<string, string>();
    const ownDeviceIds = new Set<string>();
    const rawList = Object.values(rawDevices || {});

    for (const raw of rawList) {
      if (!raw || !raw.id) continue;
      const driverRef = raw.driverId || '';
      if (isOwnAppDevice(driverRef, this.appId)) {
        ownDeviceIds.add(raw.id);
        const zoneName = zonesMap.get(raw.zone) || 'Unassigned';
        ownZoneNames.set(raw.id, zoneName);
        const dataId = raw.data?.id;
        if (dataId) {
          ownDeviceIds.add(dataId);
          ownZoneNames.set(dataId, zoneName);
        }
        continue;
      }

      devices.push(this.normalizeDevice(raw, zonesMap, false));
    }

    const climateCount = devices.filter((d) => d.isClimateRelevant).length;
    this.logger.log(
      `[HomeyApiService] Discovered ${devices.length} selectable device(s) (${climateCount} climate-relevant, ${rawList.length} total in Homey).`,
    );

    devices.sort((a, b) => {
      const zoneCompare = a.zoneName.localeCompare(b.zoneName);
      if (zoneCompare !== 0) return zoneCompare;
      return a.name.localeCompare(b.name);
    });

    return { devices, ownZoneNames, ownDeviceIds };
  }

  /**
   * Return all selectable Homey devices (excluding this app's own virtual devices to prevent loops),
   * enriched with zone names and sorted by zone name then device name.
   */
  public async listSelectableDevices(): Promise<ClimateDeviceInfo[]> {
    const { devices } = await this.listSelectableDevicesAndOwnZones();
    return devices;
  }

  /**
   * Return all device IDs (Homey IDs and `data.id`s) belonging to this app.
   */
  public async getOwnDeviceIds(): Promise<Set<string>> {
    await this.ensureInitialized();
    const rawDevices = (await this.api.devices.getDevices()) as Record<string, RawHomeyApiDevice>;
    const ownIds = new Set<string>();
    for (const raw of Object.values(rawDevices || {})) {
      if (!raw || !raw.id) continue;
      if (!isOwnAppDevice(raw.driverId || '', this.appId)) continue;
      ownIds.add(raw.id);
      if (raw.data?.id) {
        ownIds.add(raw.data.id);
      }
    }
    return ownIds;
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

  public async getUsersPresence(): Promise<HomeyUserPresence[]> {
    await this.ensureInitialized();
    if (!this.api?.users || typeof this.api.users.getUsers !== 'function') {
      return [];
    }
    const rawUsers = (await this.api.users.getUsers()) as Record<string, RawHomeyUser>;
    return Object.values(rawUsers || {})
      .filter((u): u is RawHomeyUser => Boolean(u && u.id))
      .map((u) => ({
        id: u.id,
        name: u.name || u.id,
        enabled: u.enabled !== false,
        present: typeof u.present === 'boolean' ? u.present : null,
        asleep: typeof u.asleep === 'boolean' ? u.asleep : null,
      }));
  }

  public async subscribeToUserPresence(
    onChange: () => void,
  ): Promise<CapabilitySubscriptionHandle | null> {
    await this.ensureInitialized();
    const usersMgr = this.api?.users;
    if (!usersMgr || typeof usersMgr.on !== 'function') {
      return null;
    }
    try {
      if (typeof usersMgr.connect === 'function') {
        await usersMgr.connect();
      }
      const listener = () => onChange();
      usersMgr.on('user.update', listener);
      return {
        destroy: () => {
          try {
            if (typeof usersMgr.off === 'function') {
              usersMgr.off('user.update', listener);
            } else if (typeof usersMgr.removeListener === 'function') {
              usersMgr.removeListener('user.update', listener);
            }
          } catch (err) {
            this.logger.error('[HomeyApiService] Error removing user.update listener:', err);
          }
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[HomeyApiService] Failed to subscribe to user presence updates: ${message}`);
      return null;
    }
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
      supportsHeatMode: supportsHeatThermostatMode(capabilities, rawCapsObj.thermostat_mode),
    };
  }
}
