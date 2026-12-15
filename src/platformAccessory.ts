import type {
  API,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { DreameCloudClient, DreameMF10AuthError } from './api';
import {
  type BladeOscillationPreset,
  currentBladeOscillationPreset,
  MF10_MODE_AI,
  MF10_MODE_MANUAL,
  MF10_MODE_NATURAL,
  MF10_MODE_POWERFUL,
  MF10_MODE_SLEEP,
  MF10_OSC_TO_PROPS,
  MF10_POWER_OFF,
  MF10_POWER_ON,
  MF10_SPEED_MAX,
  MF10_SPEED_MIN,
  MODEL_MF10,
  normalizeTemperatureCelsius,
  type TemperatureUnitMode,
} from './settings';
import { type DreameDevice, type MF10State, resolveDeviceName } from './types';

const OPTIMISTIC_HOLD_MS = 5000;
const SPEED_DEBOUNCE_MS = 250;
// The Dreame cloud often fails a status read or two while the fan is briefly out of
// reach. Only warn once the fan has been unreachable for this long.
export const UNREACHABLE_WARN_AFTER_MS = 3 * 60_000;

interface OptimisticEntry {
  value: number;
  expiresAt: number;
}

export type ActivePivotPreset = Exclude<BladeOscillationPreset, 'off'>;

export interface MF10AccessoryOptions {
  scanInterval: number;
  /** How long the fan must stay unreachable before a warning is logged. Defaults to UNREACHABLE_WARN_AFTER_MS. */
  unreachableWarnAfterMs?: number;
  exposeModeSwitches: boolean;
  exposeRotationSwitch: boolean;
  exposeAmbientLightSwitch: boolean;
  exposeKeyToneSwitch: boolean;
  enabledPivotPresets: ReadonlySet<ActivePivotPreset>;
  temperatureUnit: TemperatureUnitMode;
}

export interface PivotSwitchDefinition {
  preset: ActivePivotPreset;
  label: string;
  subtype: string;
}

export const PIVOT_SWITCH_DEFINITIONS: readonly PivotSwitchDefinition[] = [
  { preset: 'left', label: 'Pivot Left Blade', subtype: 'pivot-left' },
  { preset: 'right', label: 'Pivot Right Blade', subtype: 'pivot-right' },
  { preset: 'both', label: 'Pivot Both Independent', subtype: 'pivot-both' },
  { preset: 'both_sync', label: 'Pivot Both Synchronized', subtype: 'pivot-both-sync' },
  { preset: 'both_staggered', label: 'Pivot Both Staggered', subtype: 'pivot-both-staggered' },
];

export class DreameMF10PlatformAccessory {
  private readonly Service;
  private readonly Characteristic;
  private readonly informationService: Service;
  private readonly fanService: Service;
  private readonly temperatureService: Service;
  private rotationSwitchService?: Service;
  private ambientLightSwitchService?: Service;
  private keyToneSwitchService?: Service;
  private readonly pivotSwitches = new Map<ActivePivotPreset, Service>();
  private readonly modeSwitches = new Map<number, Service>();

  private state: MF10State = {};
  private readonly optimistic = new Map<keyof MF10State, OptimisticEntry>();
  private pollTimer?: NodeJS.Timeout;
  private pollInFlight = false;
  private unreachable = false;
  private unreachableSince = 0;
  private unreachableWarned = false;
  private speedDebounceTimer?: NodeJS.Timeout;

  constructor(
    private readonly log: Logging,
    private readonly api: API,
    private readonly client: DreameCloudClient,
    private readonly accessory: PlatformAccessory,
    private readonly device: DreameDevice,
    private readonly options: MF10AccessoryOptions,
    private readonly stateUpdated?: (state: MF10State) => void | Promise<void>,
  ) {
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;

    this.informationService = this.accessory.getService(this.Service.AccessoryInformation)
      ?? this.accessory.addService(this.Service.AccessoryInformation);

    this.fanService = this.accessory.getService(this.Service.Fanv2)
      ?? this.accessory.addService(this.Service.Fanv2, this.name);

    this.temperatureService = this.accessory.getService(this.Service.TemperatureSensor)
      ?? this.accessory.addService(this.Service.TemperatureSensor, `${this.name} Temperature`);

    // Remove the single blade-oscillation switch left in the cache by early pre-release builds
    const legacyBladeSwitch = this.accessory.getServiceById(this.Service.Switch, 'blade-oscillation');
    if (legacyBladeSwitch) {
      this.accessory.removeService(legacyBladeSwitch);
    }

    this.configureInformation();
    this.configureFanService();
    this.configureTemperatureService();
    this.configureRotationSwitch();
    this.configureAmbientLightSwitch();
    this.configureKeyToneSwitch();
    this.configurePivotSwitches();
    this.configureModeSwitches();
  }

  /**
   * Start polling. Never throws: if the fan or the Dreame cloud is unreachable,
   * the failure is logged and polling keeps retrying on the normal interval.
   */
  public async start(): Promise<void> {
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.poll();
      }, this.options.scanInterval * 1000);
    }
    await this.poll();
  }

  public isReachable(): boolean {
    return !this.unreachable;
  }

  private async poll(): Promise<void> {
    if (this.pollInFlight) {
      return;
    }
    this.pollInFlight = true;
    try {
      await this.refresh();
      if (this.unreachable) {
        if (this.unreachableWarned) {
          this.log.info('%s is reachable again.', this.name);
        } else {
          this.log.debug('%s is reachable again after a brief outage.', this.name);
        }
        this.unreachable = false;
        this.unreachableWarned = false;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = Date.now();
      if (!this.unreachable) {
        this.unreachable = true;
        this.unreachableSince = now;
      }
      const warnAfterMs = this.options.unreachableWarnAfterMs ?? UNREACHABLE_WARN_AFTER_MS;
      // A rejected login won't fix itself, so say so straight away.
      const shouldWarn = error instanceof DreameMF10AuthError || now - this.unreachableSince >= warnAfterMs;
      if (!this.unreachableWarned && shouldWarn) {
        this.unreachableWarned = true;
        const minutes = Math.round((now - this.unreachableSince) / 60_000);
        this.log.warn(
          '%s: could not read fan status%s (%s). Retrying every %ds; repeat failures are logged at debug level.',
          this.name,
          minutes >= 1 ? ` for ${minutes} minute${minutes === 1 ? '' : 's'}` : '',
          message,
          this.options.scanInterval,
        );
      } else {
        this.log.debug('%s: fan status unavailable: %s', this.name, message);
      }
    } finally {
      this.pollInFlight = false;
    }
  }


  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.speedDebounceTimer) {
      clearTimeout(this.speedDebounceTimer);
      this.speedDebounceTimer = undefined;
    }
  }

  public getState(): MF10State {
    return { ...this.state };
  }

  public isPowerOn(): boolean {
    return this.state.power === MF10_POWER_ON;
  }

  public getCurrentPivotPreset(): BladeOscillationPreset {
    return currentBladeOscillationPreset(this.state);
  }

  public async setPower(on: boolean): Promise<void> {
    const targetPower = on ? MF10_POWER_ON : MF10_POWER_OFF;
    this.applyOptimistic({ power: targetPower });
    await this.client.setPower(this.did, on, this.host);
  }

  public async setManualSpeed(speed: number): Promise<void> {
    const clamped = Math.max(MF10_SPEED_MIN, Math.min(MF10_SPEED_MAX, Math.round(speed)));
    const wasOff = !this.isPowerOn();
    this.applyOptimistic({
      power: MF10_POWER_ON,
      mode: MF10_MODE_MANUAL,
      fanSpeed: clamped,
    });
    if (wasOff) {
      await this.client.setPower(this.did, true, this.host);
    }
    await this.client.setManualSpeed(this.did, clamped, this.host);
  }

  public async setMode(mode: number): Promise<void> {
    const wasOff = !this.isPowerOn();
    this.applyOptimistic({
      power: MF10_POWER_ON,
      mode,
    });
    if (wasOff) {
      await this.client.setPower(this.did, true, this.host);
    }
    await this.client.setMode(this.did, mode, this.host);
  }

  public async setDeviceRotation(enabled: boolean): Promise<void> {
    this.applyOptimistic({ deviceRotation: enabled ? 1 : 0 });
    await this.client.setDeviceRotation(this.did, enabled, this.host);
  }

  public async setBladeOscillationPreset(preset: BladeOscillationPreset): Promise<void> {
    const [blade, sync, staggered] = MF10_OSC_TO_PROPS[preset];
    this.applyOptimistic({
      bladeOscillation: blade,
      syncOscillation: sync,
      staggeredOscillation: staggered,
    });
    await this.client.setBladeOscillation(this.did, preset, this.host);
  }

  public async setChildLock(enabled: boolean): Promise<void> {
    this.applyOptimistic({ childLock: enabled ? 1 : 0 });
    await this.client.setChildLock(this.did, enabled, this.host);
  }

  public async setAmbientLight(enabled: boolean): Promise<void> {
    this.applyOptimistic({ ambientLight: enabled ? 1 : 0 });
    await this.client.setAmbientLight(this.did, enabled, this.host);
  }

  public async setKeyTone(enabled: boolean): Promise<void> {
    this.applyOptimistic({ keyTone: enabled ? 1 : 0 });
    await this.client.setKeyTone(this.did, enabled, this.host);
  }

  public getEnabledPivotPresets(): ReadonlySet<ActivePivotPreset> {
    return this.options.enabledPivotPresets;
  }

  public async refresh(): Promise<void> {
    const polled = await this.client.readState(this.did, this.host);
    // The key tone needs its own request (see MF10_KEY_TONE_PROPERTY). It only runs once the
    // main poll has succeeded, so the device is online and code=80001 really means "tone off".
    // A failure here must not mark the whole fan unreachable.
    try {
      const keyTone = await this.client.readKeyTone(this.did, this.host);
      if (keyTone !== undefined) {
        polled.keyTone = keyTone;
      }
    } catch (error) {
      this.log.debug('%s: could not read key press tone: %s', this.name, error instanceof Error ? error.message : String(error));
    }
    if (typeof polled.temperature === 'number') {
      polled.temperature = normalizeTemperatureCelsius(polled.temperature, this.options.temperatureUnit);
    }
    const now = Date.now();
    const merged: MF10State = { ...this.state, ...polled };

    for (const [key, entry] of this.optimistic.entries()) {
      if (polled[key] === entry.value || now >= entry.expiresAt) {
        this.optimistic.delete(key);
      } else {
        merged[key] = entry.value;
      }
    }

    this.state = merged;
    this.updateHapState();
  }

  private applyOptimistic(patch: Partial<MF10State>): void {
    const expiresAt = Date.now() + OPTIMISTIC_HOLD_MS;
    for (const [key, value] of Object.entries(patch) as Array<[keyof MF10State, number | undefined]>) {
      if (typeof value === 'number') {
        this.optimistic.set(key, { value, expiresAt });
        this.state = { ...this.state, [key]: value };
      }
    }
    this.updateHapState();
  }

  /**
   * Dragging the speed slider sends a burst of values; only the last one is sent to the fan.
   * Returns at once, like runHapWrite.
   */
  private scheduleDebouncedSpeed(percentage: number): void {
    if (this.speedDebounceTimer) {
      clearTimeout(this.speedDebounceTimer);
    }

    this.speedDebounceTimer = setTimeout(() => {
      this.speedDebounceTimer = undefined;
      this.runHapWrite('RotationSpeed', () => percentage <= 0
        ? this.setPower(false)
        : this.setManualSpeed(Math.max(MF10_SPEED_MIN, Math.min(MF10_SPEED_MAX, Math.round(percentage / 10)))));
    }, SPEED_DEBOUNCE_MS);
  }

  private configureInformation(): void {
    this.informationService
      .setCharacteristic(this.Characteristic.Manufacturer, 'Dreame')
      .setCharacteristic(this.Characteristic.Model, this.model)
      .setCharacteristic(this.Characteristic.Name, this.name)
      .setCharacteristic(this.Characteristic.SerialNumber, this.did);

    if (this.device.mac) {
      this.informationService.setCharacteristic(this.Characteristic.HardwareRevision, this.device.mac);
    }
  }

  private configureFanService(): void {
    this.fanService.setPrimaryService(true);
    this.applyServiceName(this.fanService, this.name);

    this.fanService.getCharacteristic(this.Characteristic.Active)
      .onGet(() => this.isPowerOn()
        ? this.Characteristic.Active.ACTIVE
        : this.Characteristic.Active.INACTIVE)
      .onSet(value => this.runHapWrite('Active', async () => {
        await this.setPower(value === this.Characteristic.Active.ACTIVE);
      }));

    this.fanService.getCharacteristic(this.Characteristic.CurrentFanState)
      .onGet(() => this.isPowerOn()
        ? this.Characteristic.CurrentFanState.BLOWING_AIR
        : this.Characteristic.CurrentFanState.INACTIVE);

    this.fanService.getCharacteristic(this.Characteristic.TargetFanState)
      .onGet(() => this.state.mode === MF10_MODE_AI
        ? this.Characteristic.TargetFanState.AUTO
        : this.Characteristic.TargetFanState.MANUAL)
      .onSet(value => this.runHapWrite('TargetFanState', async () => {
        const mode = value === this.Characteristic.TargetFanState.AUTO
          ? MF10_MODE_AI
          : MF10_MODE_MANUAL;
        await this.setMode(mode);
      }));

    this.fanService.getCharacteristic(this.Characteristic.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: 10 })
      .onGet(() => this.rotationSpeedPercent())
      .onSet(value => {
        this.scheduleDebouncedSpeed(Number(value));
      });

    // 270° base rotation mapped to standard Fanv2 SwingMode
    this.fanService.getCharacteristic(this.Characteristic.SwingMode)
      .onGet(() => this.state.deviceRotation === 1
        ? this.Characteristic.SwingMode.SWING_ENABLED
        : this.Characteristic.SwingMode.SWING_DISABLED)
      .onSet(value => this.runHapWrite('SwingMode', async () => {
        await this.setDeviceRotation(value === this.Characteristic.SwingMode.SWING_ENABLED);
      }));

    this.fanService.getCharacteristic(this.Characteristic.LockPhysicalControls)
      .onGet(() => this.state.childLock === 1
        ? this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
        : this.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED)
      .onSet(value => this.runHapWrite('LockPhysicalControls', async () => {
        await this.setChildLock(value === this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED);
      }));
  }

  private configureTemperatureService(): void {
    this.applyServiceName(this.temperatureService, `${this.name} Temperature`);
    this.temperatureService.getCharacteristic(this.Characteristic.CurrentTemperature)
      .onGet(() => {
        // Never report a made-up value: 0 °C shows as 32 °F in the Home app.
        // While the fan is offline the last real reading stays in this.state.
        if (typeof this.state.temperature !== 'number') {
          throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return this.state.temperature;
      });
  }

  private configureRotationSwitch(): void {
    const existing = this.accessory.getServiceById(this.Service.Switch, 'base-rotation');
    if (!this.options.exposeRotationSwitch) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }

    const svc = existing ?? this.accessory.addService(this.Service.Switch, 'Base Rotation', 'base-rotation');
    this.applyServiceName(svc, 'Base Rotation');
    svc.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.state.deviceRotation === 1)
      .onSet(value => this.runHapWrite('Base Rotation', async () => {
        await this.setDeviceRotation(Boolean(value));
      }));
    this.rotationSwitchService = svc;
  }

  private configureAmbientLightSwitch(): void {
    const existing = this.accessory.getServiceById(this.Service.Switch, 'ambient-light');
    if (!this.options.exposeAmbientLightSwitch) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }

    const svc = existing ?? this.accessory.addService(this.Service.Switch, 'Ambient Light', 'ambient-light');
    this.applyServiceName(svc, 'Ambient Light');
    svc.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.state.ambientLight === 1)
      .onSet(value => this.runHapWrite('Ambient Light', async () => {
        await this.setAmbientLight(Boolean(value));
      }));
    this.ambientLightSwitchService = svc;
  }

  private configureKeyToneSwitch(): void {
    const existing = this.accessory.getServiceById(this.Service.Switch, 'key-tone');
    if (!this.options.exposeKeyToneSwitch) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }

    const svc = existing ?? this.accessory.addService(this.Service.Switch, 'Key Press Tone', 'key-tone');
    this.applyServiceName(svc, 'Key Press Tone');
    svc.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.state.keyTone === 1)
      .onSet(value => this.runHapWrite('Key Press Tone', async () => {
        await this.setKeyTone(Boolean(value));
      }));
    this.keyToneSwitchService = svc;
  }

  private configurePivotSwitches(): void {
    for (const def of PIVOT_SWITCH_DEFINITIONS) {
      const existing = this.accessory.getServiceById(this.Service.Switch, def.subtype);
      if (!this.options.enabledPivotPresets.has(def.preset)) {
        if (existing) {
          this.accessory.removeService(existing);
        }
        continue;
      }

      const svc = existing ?? this.accessory.addService(this.Service.Switch, def.label, def.subtype);
      this.applyServiceName(svc, def.label);
      svc.getCharacteristic(this.Characteristic.On)
        .onGet(() => this.getCurrentPivotPreset() === def.preset)
        .onSet(value => this.runHapWrite(def.label, async () => {
          if (value) {
            await this.setBladeOscillationPreset(def.preset);
          } else if (this.getCurrentPivotPreset() === def.preset) {
            await this.setBladeOscillationPreset('off');
          }
        }));
      this.pivotSwitches.set(def.preset, svc);
    }
  }

  private configureModeSwitches(): void {
    const modeDefinitions: Array<{ mode: number; label: string; subtype: string }> = [
      { mode: MF10_MODE_NATURAL, label: 'Natural Mode', subtype: 'mode-natural' },
      { mode: MF10_MODE_SLEEP, label: 'Sleep Mode', subtype: 'mode-sleep' },
      { mode: MF10_MODE_POWERFUL, label: 'Powerful Mode', subtype: 'mode-powerful' },
    ];

    for (const def of modeDefinitions) {
      const existing = this.accessory.getServiceById(this.Service.Switch, def.subtype);
      if (!this.options.exposeModeSwitches) {
        if (existing) {
          this.accessory.removeService(existing);
        }
        continue;
      }

      const svc = existing ?? this.accessory.addService(this.Service.Switch, def.label, def.subtype);
      this.applyServiceName(svc, def.label);
      svc.getCharacteristic(this.Characteristic.On)
        .onGet(() => this.isPowerOn() && this.state.mode === def.mode)
        .onSet(value => this.runHapWrite(def.label, async () => {
          if (value) {
            await this.setMode(def.mode);
          } else if (this.state.mode === def.mode) {
            await this.setMode(MF10_MODE_MANUAL);
          }
        }));
      this.modeSwitches.set(def.mode, svc);
    }
  }

  /**
   * Run a HomeKit write without making HomeKit wait for it. The Dreame cloud often takes
   * several seconds to relay a command, and Homebridge flags any handler slower than 3s.
   * The set* methods apply their new state synchronously before their first await, so the
   * tile updates at once; the cloud write finishes in the background. If it fails, the
   * failure is logged and only the values this write changed are put back.
   * Returns nothing on purpose: HomeKit would wait on a returned promise.
   */
  private runHapWrite(label: string, fn: () => Promise<void>): void {
    void this.trackWrite(label, fn);
  }

  /** The background part of runHapWrite. The returned promise never rejects. */
  private trackWrite(label: string, fn: () => Promise<void>): Promise<void> {
    const before = { ...this.state };
    const write = fn();

    // Hold the new values for as long as the write is in flight, so a poll that lands
    // before the fan has applied the command doesn't flip the tile back and forth.
    const applied = new Map<keyof MF10State, OptimisticEntry>();
    for (const [key, entry] of this.optimistic.entries()) {
      if (entry.value !== before[key]) {
        entry.expiresAt = Number.POSITIVE_INFINITY;
        applied.set(key, entry);
      }
    }

    return write.then(
      () => {
        for (const [key, entry] of applied) {
          if (this.optimistic.get(key) === entry) {
            entry.expiresAt = Date.now() + OPTIMISTIC_HOLD_MS;
          }
        }
      },
      error => {
        this.log.warn('MF10 command "%s" failed: %s', label, error instanceof Error ? error.message : String(error));
        let reverted = false;
        for (const [key, entry] of applied) {
          // Leave it alone if a newer write has replaced this value since.
          if (this.optimistic.get(key) === entry) {
            this.optimistic.delete(key);
            this.state = { ...this.state, [key]: before[key] };
            reverted = true;
          }
        }
        if (reverted) {
          this.updateHapState();
        }
      },
    );
  }

  private applyServiceName(service: Service, label: string): void {
    service.displayName = label;
    service.setCharacteristic(this.Characteristic.Name, label);
    if (!service.testCharacteristic(this.Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(this.Characteristic.ConfiguredName);
      service.setCharacteristic(this.Characteristic.ConfiguredName, label);
    } else {
      const current = service.getCharacteristic(this.Characteristic.ConfiguredName).value;
      if (!current || (label !== this.name && current === this.name)) {
        service.setCharacteristic(this.Characteristic.ConfiguredName, label);
      }
    }
  }

  private rotationSpeedPercent(): number {
    if (!this.isPowerOn()) {
      return 0;
    }
    const speed = this.state.fanSpeed ?? MF10_SPEED_MIN;
    return Math.max(10, Math.min(100, speed * 10));
  }

  private updateHapState(): void {
    const active = this.isPowerOn();
    const activePivot = this.getCurrentPivotPreset();

    this.fanService.updateCharacteristic(
      this.Characteristic.Active,
      active ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE,
    );
    this.fanService.updateCharacteristic(
      this.Characteristic.CurrentFanState,
      active
        ? this.Characteristic.CurrentFanState.BLOWING_AIR
        : this.Characteristic.CurrentFanState.INACTIVE,
    );
    this.fanService.updateCharacteristic(
      this.Characteristic.TargetFanState,
      this.state.mode === MF10_MODE_AI
        ? this.Characteristic.TargetFanState.AUTO
        : this.Characteristic.TargetFanState.MANUAL,
    );
    this.fanService.updateCharacteristic(
      this.Characteristic.RotationSpeed,
      this.rotationSpeedPercent(),
    );
    this.fanService.updateCharacteristic(
      this.Characteristic.SwingMode,
      this.state.deviceRotation === 1
        ? this.Characteristic.SwingMode.SWING_ENABLED
        : this.Characteristic.SwingMode.SWING_DISABLED,
    );
    this.fanService.updateCharacteristic(
      this.Characteristic.LockPhysicalControls,
      this.state.childLock === 1
        ? this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
        : this.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED,
    );

    if (typeof this.state.temperature === 'number') {
      this.temperatureService.updateCharacteristic(
        this.Characteristic.CurrentTemperature,
        this.state.temperature,
      );
    }

    if (this.rotationSwitchService) {
      this.rotationSwitchService.updateCharacteristic(
        this.Characteristic.On,
        this.state.deviceRotation === 1,
      );
    }

    if (this.ambientLightSwitchService) {
      this.ambientLightSwitchService.updateCharacteristic(
        this.Characteristic.On,
        this.state.ambientLight === 1,
      );
    }

    if (this.keyToneSwitchService) {
      this.keyToneSwitchService.updateCharacteristic(
        this.Characteristic.On,
        this.state.keyTone === 1,
      );
    }

    for (const [preset, svc] of this.pivotSwitches.entries()) {
      svc.updateCharacteristic(this.Characteristic.On, activePivot === preset);
    }

    for (const [mode, svc] of this.modeSwitches.entries()) {
      svc.updateCharacteristic(this.Characteristic.On, active && this.state.mode === mode);
    }

    void this.stateUpdated?.(this.getState());
  }

  private get did(): string {
    return String(this.device.did);
  }

  private get host(): string | undefined {
    return this.device.bindDomain;
  }

  private get name(): string {
    return resolveDeviceName(this.device);
  }

  private get model(): string {
    return this.device.model ?? this.device.subModel ?? MODEL_MF10;
  }
}
