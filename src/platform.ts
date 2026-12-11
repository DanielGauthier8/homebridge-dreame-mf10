import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { DreameCloudClient, DreameMF10AuthError } from './api';
import { matterSupported, registerMatterAccessory, updateMatterStateForAccessory } from './matter';
import { type ActivePivotPreset, DreameMF10PlatformAccessory } from './platformAccessory';
import {
  DEFAULT_COUNTRY,
  DEFAULT_SCAN_INTERVAL,
  DISCOVERY_RETRY_BASE_MS,
  DISCOVERY_RETRY_MAX_MS,
  MAX_SCAN_INTERVAL,
  MIN_SCAN_INTERVAL,
  PLATFORM_NAME,
  PLUGIN_NAME,
  SUPPORTED_MODELS,
} from './settings';
import { type DreameDevice, type DreameMF10PlatformConfig, resolveDeviceName } from './types';

export class DreameMF10Platform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly activeAccessories: DreameMF10PlatformAccessory[] = [];
  private discoveryFailures = 0;
  private discoveryRetryTimer?: NodeJS.Timeout;
  private shuttingDown = false;
  // Created on first discovery and kept, so repeated wrong-password logins are counted
  // across retries and the client can stop logging in (see MAX_LOGIN_REJECTIONS).
  private client?: DreameCloudClient;

  constructor(
    public readonly log: Logging,
    public readonly config: DreameMF10PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service;

    if (!this.config || !this.config.username || !this.config.password) {
      this.log.warn('Dreame MF10 credentials not configured yet. Enter your Dreamehome email/phone and password in the Homebridge UI.');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      void this.runDiscovery();
    });

    this.api.on('shutdown', () => {
      this.shuttingDown = true;
      if (this.discoveryRetryTimer) {
        clearTimeout(this.discoveryRetryTimer);
        this.discoveryRetryTimer = undefined;
      }
      for (const accessory of this.activeAccessories) {
        accessory.stop();
      }
    });
  }

  /**
   * Run discovery, retrying with exponential backoff if the Dreame cloud is
   * unreachable or rejects the login. Never rejects.
   */
  private async runDiscovery(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    try {
      await this.discoverDevices();
      this.discoveryFailures = 0;
    } catch (error) {
      if (error instanceof DreameMF10AuthError && this.client?.loginBlocked) {
        // Retrying can't help until the user fixes the credentials, and every retry
        // would be another rejected login at Dreame.
        this.log.error('Dreame MF10: %s', error.message);
        return;
      }
      this.discoveryFailures += 1;
      const delayMs = Math.min(
        DISCOVERY_RETRY_MAX_MS,
        DISCOVERY_RETRY_BASE_MS * 2 ** (this.discoveryFailures - 1),
      );
      const message = error instanceof Error ? error.message : String(error);
      this.log.error(
        'Dreame MF10 discovery failed (%s). Check your Dreamehome credentials and region. Retrying in %ds.',
        message,
        Math.round(delayMs / 1000),
      );
      if (!this.shuttingDown) {
        this.discoveryRetryTimer = setTimeout(() => {
          this.discoveryRetryTimer = undefined;
          void this.runDiscovery();
        }, delayMs);
      }
    }
  }

  public configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  public isSupportedDevice(device: DreameDevice): boolean {
    const allowList = this.config.devices ?? [];
    if (allowList.length > 0 && !allowList.includes(String(device.did))) {
      return false;
    }

    const model = device.model ?? device.subModel ?? '';
    return SUPPORTED_MODELS.has(model);
  }

  private async discoverDevices(): Promise<void> {
    if (!this.config.username || !this.config.password) {
      this.log.warn('Dreame MF10 credentials not configured yet. Enter your Dreamehome email/phone and password in the Homebridge UI.');
      return;
    }

    this.client ??= new DreameCloudClient(
      this.config.username,
      this.config.password,
      this.config.country ?? DEFAULT_COUNTRY,
    );
    const client = this.client;
    // Login and the device list are the only steps allowed to throw: nothing has been
    // set up yet, so runDiscovery() can safely retry the whole thing.
    await client.login();
    const allDevices = await client.getDevices();

    if (!allDevices.length) {
      // An empty list is far more likely a transient cloud hiccup than every fan being
      // removed from the account. Keep cached accessories so HomeKit automations survive.
      this.log.warn(
        'Dreamehome returned no devices for this account. Keeping %d cached accessory(ies); '
        + 'remove them manually in Homebridge settings if the fan really was removed.',
        this.accessories.size,
      );
      return;
    }

    for (const device of allDevices) {
      if (!this.isSupportedDevice(device)) {
        this.log.debug(
          'Skipping Dreame device %s (model %s, id %s)',
          resolveDeviceName(device),
          device.model ?? device.subModel ?? 'unknown',
          String(device.did),
        );
      }
    }

    const devices = allDevices.filter(device => this.isSupportedDevice(device));
    const discoveredUuids = new Set<string>();

    if (!devices.length) {
      this.log.warn('No supported Dreame MF10 fan (dreame.fan.u2519) found on this account.');
    }

    const wantsMatter = this.config.enableMatter === true;
    const enabledMatter = wantsMatter && matterSupported(this.api);
    if (wantsMatter && !enabledMatter) {
      this.log.info('Matter is not enabled for this Homebridge bridge; HAP support will still run.');
    }

    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(`dreame-mf10:${String(device.did)}`);
      discoveredUuids.add(uuid);
      try {
        await this.setupDevice(client, device, enabledMatter);
      } catch (error) {
        // One broken device must not stop the others from being set up.
        this.log.error(
          'Failed to set up Dreame MF10 %s (%s): %s',
          resolveDeviceName(device),
          String(device.did),
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    // Remove cached HAP accessories that are no longer on the account or allow-list
    for (const [uuid, cachedAccessory] of this.accessories.entries()) {
      if (!discoveredUuids.has(uuid)) {
        this.log.info('Removing stale cached accessory: %s', cachedAccessory.displayName);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cachedAccessory]);
        this.accessories.delete(uuid);
      }
    }
  }

  private async setupDevice(
    client: DreameCloudClient,
    device: DreameDevice,
    enabledMatter: boolean,
  ): Promise<void> {
    const uuid = this.api.hap.uuid.generate(`dreame-mf10:${String(device.did)}`);
    const existingAccessory = this.accessories.get(uuid);
    const accessory = existingAccessory ?? new this.api.platformAccessory(this.deviceName(device), uuid);

    accessory.context.device = device;

    let matterUuid: string | undefined;
    const mf10Accessory = new DreameMF10PlatformAccessory(
      this.log,
      this.api,
      client,
      accessory,
      device,
      {
        scanInterval: this.scanInterval,
        exposeModeSwitches: this.config.exposeModeSwitches !== false,
        exposeRotationSwitch: this.config.exposeRotationSwitch !== false,
        exposeAmbientLightSwitch: this.config.exposeAmbientLightSwitch !== false,
        exposeKeyToneSwitch: this.config.exposeKeyToneSwitch !== false,
        enabledPivotPresets: this.enabledPivotPresets,
        temperatureUnit: this.config.temperatureUnit ?? 'auto',
      },
      async state => {
        if (matterUuid) {
          await updateMatterStateForAccessory(this.api, device, state);
        }
      },
    );
    this.activeAccessories.push(mf10Accessory);

    if (this.config.enableHap !== false) {
      if (!existingAccessory) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
    } else if (existingAccessory) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }

    await mf10Accessory.start();

    if (enabledMatter) {
      try {
        matterUuid = await registerMatterAccessory(
          this.log,
          this.api,
          PLUGIN_NAME,
          PLATFORM_NAME,
          device,
          mf10Accessory,
        );
      } catch (error) {
        this.log.error(
          'Matter registration failed for %s; HomeKit (HAP) control is unaffected: %s',
          this.deviceName(device),
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    this.log.info('Configured Dreame MF10 accessory: %s (%s)', this.deviceName(device), String(device.did));
  }

  private get enabledPivotPresets(): ReadonlySet<ActivePivotPreset> {
    const set = new Set<ActivePivotPreset>();
    if (this.config.exposePivotSwitches === false) {
      return set;
    }
    if (this.config.exposePivotLeft !== false) {
      set.add('left');
    }
    if (this.config.exposePivotRight !== false) {
      set.add('right');
    }
    if (this.config.exposePivotBoth !== false) {
      set.add('both');
    }
    if (this.config.exposePivotBothSync !== false) {
      set.add('both_sync');
    }
    if (this.config.exposePivotBothStaggered !== false) {
      set.add('both_staggered');
    }
    return set;
  }

  private get scanInterval(): number {
    const configured = Number(this.config.scanInterval ?? DEFAULT_SCAN_INTERVAL);
    if (Number.isNaN(configured)) {
      return DEFAULT_SCAN_INTERVAL;
    }
    return Math.max(MIN_SCAN_INTERVAL, Math.min(MAX_SCAN_INTERVAL, configured));
  }

  private deviceName(device: DreameDevice): string {
    return resolveDeviceName(device);
  }
}
