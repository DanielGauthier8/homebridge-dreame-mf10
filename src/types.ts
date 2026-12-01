import type { PlatformConfig } from 'homebridge';

import type { TemperatureUnitMode } from './settings';

export interface DreameMF10PlatformConfig extends PlatformConfig {
  username?: string;
  password?: string;
  country?: string;
  scanInterval?: number;
  enableHap?: boolean;
  enableMatter?: boolean;
  exposeModeSwitches?: boolean;
  exposeRotationSwitch?: boolean;
  exposeAmbientLightSwitch?: boolean;
  exposeKeyToneSwitch?: boolean;
  exposePivotSwitches?: boolean;
  exposePivotLeft?: boolean;
  exposePivotRight?: boolean;
  exposePivotBoth?: boolean;
  exposePivotBothSync?: boolean;
  exposePivotBothStaggered?: boolean;
  temperatureUnit?: TemperatureUnitMode;
  devices?: string[];
}

export interface DreameDevice {
  did: string | number;
  bindDomain?: string;
  customName?: string;
  displayName?: string;
  name?: string;
  model?: string;
  subModel?: string;
  mac?: string;
  categoryPath?: string;
  deviceInfo?: {
    displayName?: string;
  };
}

export interface MF10State {
  power?: number;
  mode?: number;
  fanSpeed?: number;
  deviceRotation?: number;
  bladeOscillation?: number;
  syncOscillation?: number;
  staggeredOscillation?: number;
  temperature?: number;
  childLock?: number;
  ambientLight?: number;
  keyTone?: number;
}

export function resolveDeviceName(device: DreameDevice): string {
  const candidates = [
    device.customName,
    device.displayName,
    device.deviceInfo?.displayName,
    device.name,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return 'Dreame MF10';
}
