import crypto from 'crypto';
import Homey from 'homey';
import type PairSession from 'homey/lib/PairSession';
import {
  SeasonalThermostatAppContract,
  VirtualThermostatDeviceContract,
} from '../../lib/AppContract';
import { sanitizeBindings } from '../../lib/ThermostatController';
import { ThermostatBindings } from '../../lib/types';

class VirtualThermostatDriver extends Homey.Driver {
  public async onInit(): Promise<void> {
    this.log('VirtualThermostatDriver initialized');
  }

  private getApp(): SeasonalThermostatAppContract {
    return this.homey.app as unknown as SeasonalThermostatAppContract;
  }

  private translate(key: string, fallback: string): string {
    const translated = this.homey.__(key);
    return translated && translated !== key ? translated : fallback;
  }

  public async onPair(session: PairSession): Promise<void> {
    this.log('VirtualThermostatDriver onPair started');
    const app = this.getApp();

    const buildPairContext = async () => {
      const devices = await app.homeyApiService.listSelectableDevices();
      const ctx = {
        mode: 'pair',
        seasonMode: app.getSeasonMode(),
        devices,
        bindings: {
          heatingDeviceIds: [],
          coolingDeviceIds: [],
          sensorDeviceIds: [],
        } satisfies ThermostatBindings,
      };
      this.log(
        `Providing pair context with ${devices.length} selectable device(s) (${JSON.stringify(ctx).length} bytes)`,
      );
      return ctx;
    };

    session.setHandler('showView', async (viewId: string) => {
      this.log(`Pair view shown: ${viewId}`);
    });

    session.setHandler('get_pair_context', async () => {
      this.log('Pair handler get_pair_context invoked');
      return buildPairContext();
    });

    session.setHandler(
      'prepare_device',
      async (payload: { name?: string; bindings?: Partial<ThermostatBindings> }) => {
        const name = (payload?.name || '').trim();
        if (!name) {
          throw new Error(
            this.translate('pair.validationNameRequired', 'Please enter a thermostat name.'),
          );
        }

        let ownIds = new Set<string>();
        try {
          ownIds = await app.homeyApiService.getOwnDeviceIds();
        } catch (err) {
          this.error('Could not fetch own-app device IDs during pairing:', err);
        }

        const bindings = sanitizeBindings(payload?.bindings, ownIds);
        const id = crypto.randomUUID();
        this.log(`Prepared virtual thermostat "${name}" (${id})`, JSON.stringify(bindings));

        return {
          name,
          data: { id },
          store: {
            bindings,
          },
        };
      },
    );
  }

  public async onRepair(session: PairSession, device: Homey.Device): Promise<void> {
    this.log(`VirtualThermostatDriver onRepair started for "${device.getName()}"`);
    const app = this.getApp();
    const thermostat = device as unknown as VirtualThermostatDeviceContract;

    const buildRepairContext = async () => {
      const devices = await app.homeyApiService.listSelectableDevices();
      this.log(`Providing repair context with ${devices.length} selectable device(s)`);
      return {
        mode: 'repair',
        deviceName: device.getName(),
        seasonMode: app.getSeasonMode(),
        devices,
        bindings: thermostat.getBindings(),
      };
    };

    session.setHandler('showView', async (viewId: string) => {
      this.log(`Repair view shown: ${viewId}`);
    });

    session.setHandler('get_repair_context', async () => {
      this.log('Repair handler get_repair_context invoked');
      return buildRepairContext();
    });

    session.setHandler(
      'save_bindings',
      async (payload: { bindings?: Partial<ThermostatBindings> }) => {
        const updated = await app.updateThermostatBindings(
          thermostat.getThermostatId(),
          payload?.bindings || {},
        );
        return { bindings: updated };
      },
    );
  }
}

module.exports = VirtualThermostatDriver;
