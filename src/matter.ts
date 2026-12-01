import type { API, Logging } from 'homebridge';

import { type DreameMF10PlatformAccessory, PIVOT_SWITCH_DEFINITIONS } from './platformAccessory';
import {
  currentBladeOscillationPreset,
  MF10_MODE_AI,
  MF10_MODE_MANUAL,
  MF10_POWER_ON,
  MF10_SPEED_MAX,
  MF10_SPEED_MIN,
  MODEL_MF10,
} from './settings';
import { type DreameDevice, type MF10State, resolveDeviceName } from './types';

interface MatterPartRegistration {
  id: string;
  displayName: string;
  deviceType: unknown;
  clusters: Record<string, unknown>;
  handlers?: Record<string, Record<string, (...args: never[]) => Promise<void>>>;
}

interface MatterRegistration {
  UUID: string;
  displayName: string;
  deviceType: unknown;
  manufacturer: string;
  model: string;
  serialNumber: string;
  context: Record<string, unknown>;
  clusters: Record<string, unknown>;
  parts?: MatterPartRegistration[];
  handlers?: Record<string, Record<string, (...args: never[]) => Promise<void>>>;
}

interface MatterApiFacade {
  uuid: { generate(value: string): string };
  deviceTypes: Record<string, unknown>;
  registerPlatformAccessories(pluginName: string, platformName: string, accessories: MatterRegistration[]): Promise<void>;
  updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>, partId?: string): Promise<void>;
  getAccessoryState(uuid: string, cluster: string, partId?: string): Promise<Record<string, unknown> | undefined>;
}

// Matter FanControl.FanMode values
const MATTER_FAN_MODE_OFF = 0;
const MATTER_FAN_MODE_LOW = 1;
const MATTER_FAN_MODE_MEDIUM = 2;
const MATTER_FAN_MODE_HIGH = 3;
const MATTER_FAN_MODE_ON = 4; // deprecated in the Matter spec; treated as High
const MATTER_FAN_MODE_AUTO = 5;

// Matter FanControl.FanModeSequence 4 = OffHighAuto: controllers offer Off, High and Auto.
// Speed itself is controlled through percentSetting.
const MATTER_FAN_MODE_SEQUENCE_OFF_HIGH_AUTO = 4;

// Manual speeds (1-10) used when a controller picks a named fan mode.
const MATTER_LOW_SPEED = 3;
const MATTER_MEDIUM_SPEED = 6;

export function matterSupported(api: API): boolean {
  return Boolean(api.isMatterAvailable?.() && api.isMatterEnabled?.() && api.matter);
}

export async function registerMatterAccessory(
  log: Logging,
  api: API,
  pluginName: string,
  platformName: string,
  device: DreameDevice,
  hapAccessory: DreameMF10PlatformAccessory,
): Promise<string | undefined> {
  if (!matterSupported(api)) {
    return undefined;
  }

  const matter = api.matter as unknown as MatterApiFacade;
  const did = String(device.did);
  const uuid = matter.uuid.generate(`dreame-mf10:${did}`);
  const displayName = resolveDeviceName(device);
  const model = device.model ?? device.subModel ?? MODEL_MF10;

  const accessory: MatterRegistration = {
    UUID: uuid,
    displayName,
    deviceType: matter.deviceTypes.Fan,
    manufacturer: 'Dreame',
    model,
    serialNumber: did,
    context: { did },
    clusters: fanMatterClusters(hapAccessory.getState()),
    parts: buildMatterParts(log, matter, uuid, hapAccessory),
    handlers: {
      onOff: {
        on: async () => {
          await hapAccessory.setPower(true);
          await updateMatterState(log, matter, uuid, hapAccessory.getState());
        },
        off: async () => {
          await hapAccessory.setPower(false);
          await updateMatterState(log, matter, uuid, hapAccessory.getState());
        },
      },
      fanControl: {
        fanModeChange: async (request: unknown) => {
          const fanMode = Number((request as { fanMode?: number }).fanMode);
          if (fanMode === MATTER_FAN_MODE_OFF) {
            await hapAccessory.setPower(false);
          } else if (fanMode === MATTER_FAN_MODE_AUTO) {
            await hapAccessory.setMode(MF10_MODE_AI);
          } else if (fanMode === MATTER_FAN_MODE_LOW) {
            await hapAccessory.setManualSpeed(MATTER_LOW_SPEED);
          } else if (fanMode === MATTER_FAN_MODE_MEDIUM) {
            await hapAccessory.setManualSpeed(MATTER_MEDIUM_SPEED);
          } else if (fanMode === MATTER_FAN_MODE_HIGH || fanMode === MATTER_FAN_MODE_ON) {
            await hapAccessory.setManualSpeed(MF10_SPEED_MAX);
          } else {
            await hapAccessory.setMode(MF10_MODE_MANUAL);
          }
          await updateMatterState(log, matter, uuid, hapAccessory.getState());
        },
        percentSettingChange: async (request: unknown) => {
          const percent = Number((request as { percentSetting?: number | null }).percentSetting ?? 0);
          if (percent <= 0) {
            await hapAccessory.setPower(false);
          } else {
            const speed = Math.max(MF10_SPEED_MIN, Math.min(MF10_SPEED_MAX, Math.round(percent / 10)));
            await hapAccessory.setManualSpeed(speed);
          }
          await updateMatterState(log, matter, uuid, hapAccessory.getState());
        },
      },
    },
  };

  await matter.registerPlatformAccessories(pluginName, platformName, [accessory]);
  const ready = await waitForMatterAccessory(matter, uuid);
  if (!ready) {
    log.warn('Matter accessory %s was not visible after registration; Matter updates are disabled for now.', displayName);
    return undefined;
  }

  log.info('Registered Matter accessory for %s', displayName);
  return uuid;
}

export async function updateMatterStateForAccessory(
  api: API,
  device: DreameDevice,
  state: MF10State,
): Promise<void> {
  if (!matterSupported(api)) {
    return;
  }
  const matter = api.matter as unknown as MatterApiFacade;
  await updateMatterState(
    undefined,
    matter,
    matter.uuid.generate(`dreame-mf10:${String(device.did)}`),
    state,
  );
}

export function mf10StateToMatterFanMode(state: MF10State): number {
  if (state.power !== MF10_POWER_ON) {
    return MATTER_FAN_MODE_OFF;
  }
  if (state.mode === MF10_MODE_AI) {
    return MATTER_FAN_MODE_AUTO;
  }
  // OffHighAuto only allows Off/High/Auto; the actual speed is in percentSetting.
  return MATTER_FAN_MODE_HIGH;
}

function fanMatterClusters(state: MF10State): Record<string, unknown> {
  const isOn = state.power === MF10_POWER_ON;
  const percent = isOn ? Math.max(10, Math.min(100, (state.fanSpeed ?? MF10_SPEED_MIN) * 10)) : 0;

  return {
    onOff: {
      onOff: isOn,
    },
    fanControl: {
      fanMode: mf10StateToMatterFanMode(state),
      fanModeSequence: MATTER_FAN_MODE_SEQUENCE_OFF_HIGH_AUTO,
      percentSetting: percent,
      percentCurrent: percent,
    },
  };
}

function buildMatterParts(
  log: Logging,
  matter: MatterApiFacade,
  uuid: string,
  hapAccessory: DreameMF10PlatformAccessory,
): MatterPartRegistration[] {
  const state = hapAccessory.getState();
  const parts: MatterPartRegistration[] = [];

  if (matter.deviceTypes.TemperatureSensor) {
    parts.push({
      id: 'temperature',
      displayName: 'Temperature',
      deviceType: matter.deviceTypes.TemperatureSensor,
      clusters: {
        temperatureMeasurement: {
          measuredValue: typeof state.temperature === 'number' ? Math.round(state.temperature * 100) : null,
        },
      },
    });
  }

  const switchDeviceType = matter.deviceTypes.OnOffPlugInUnit;
  if (switchDeviceType) {
    parts.push({
      id: 'base-rotation',
      displayName: '270° Base Rotation',
      deviceType: switchDeviceType,
      clusters: {
        onOff: { onOff: state.deviceRotation === 1 },
      },
      handlers: {
        onOff: {
          on: async () => {
            await hapAccessory.setDeviceRotation(true);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
          off: async () => {
            await hapAccessory.setDeviceRotation(false);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
        },
      },
    });

    const activePivot = currentBladeOscillationPreset(state);
    const enabledPivots = hapAccessory.getEnabledPivotPresets();
    for (const def of PIVOT_SWITCH_DEFINITIONS) {
      if (!enabledPivots.has(def.preset)) {
        continue;
      }
      parts.push({
        id: def.subtype,
        displayName: def.label,
        deviceType: switchDeviceType,
        clusters: {
          onOff: { onOff: activePivot === def.preset },
        },
        handlers: {
          onOff: {
            on: async () => {
              await hapAccessory.setBladeOscillationPreset(def.preset);
              await updateMatterState(log, matter, uuid, hapAccessory.getState());
            },
            off: async () => {
              if (hapAccessory.getCurrentPivotPreset() === def.preset) {
                await hapAccessory.setBladeOscillationPreset('off');
                await updateMatterState(log, matter, uuid, hapAccessory.getState());
              }
            },
          },
        },
      });
    }

    parts.push({
      id: 'ambient-light',
      displayName: 'Ambient Light',
      deviceType: switchDeviceType,
      clusters: {
        onOff: { onOff: state.ambientLight === 1 },
      },
      handlers: {
        onOff: {
          on: async () => {
            await hapAccessory.setAmbientLight(true);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
          off: async () => {
            await hapAccessory.setAmbientLight(false);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
        },
      },
    });

    parts.push({
      id: 'key-tone',
      displayName: 'Key Press Tone',
      deviceType: switchDeviceType,
      clusters: {
        onOff: { onOff: state.keyTone === 1 },
      },
      handlers: {
        onOff: {
          on: async () => {
            await hapAccessory.setKeyTone(true);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
          off: async () => {
            await hapAccessory.setKeyTone(false);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
        },
      },
    });

    parts.push({
      id: 'child-lock',
      displayName: 'Child Lock',
      deviceType: switchDeviceType,
      clusters: {
        onOff: { onOff: state.childLock === 1 },
      },
      handlers: {
        onOff: {
          on: async () => {
            await hapAccessory.setChildLock(true);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
          off: async () => {
            await hapAccessory.setChildLock(false);
            await updateMatterState(log, matter, uuid, hapAccessory.getState());
          },
        },
      },
    });
  }

  return parts;
}

function stateToMatterUpdates(state: MF10State): Array<[string, Record<string, unknown>, string?]> {
  const isOn = state.power === MF10_POWER_ON;
  const percent = isOn ? Math.max(10, Math.min(100, (state.fanSpeed ?? MF10_SPEED_MIN) * 10)) : 0;
  const activePivot = currentBladeOscillationPreset(state);

  const updates: Array<[string, Record<string, unknown>, string?]> = [
    ['onOff', { onOff: isOn }],
    ['fanControl', {
      fanMode: mf10StateToMatterFanMode(state),
      percentSetting: percent,
      percentCurrent: percent,
    }],
    ['temperatureMeasurement', {
      measuredValue: typeof state.temperature === 'number' ? Math.round(state.temperature * 100) : null,
    }, 'temperature'],
    ['onOff', { onOff: state.deviceRotation === 1 }, 'base-rotation'],
    ['onOff', { onOff: state.ambientLight === 1 }, 'ambient-light'],
    ['onOff', { onOff: state.keyTone === 1 }, 'key-tone'],
    ['onOff', { onOff: state.childLock === 1 }, 'child-lock'],
  ];

  for (const def of PIVOT_SWITCH_DEFINITIONS) {
    updates.push(['onOff', { onOff: activePivot === def.preset }, def.subtype]);
  }

  return updates;
}

async function waitForMatterAccessory(matter: MatterApiFacade, uuid: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const state = await matter.getAccessoryState(uuid, 'fanControl');
      if (state) {
        return true;
      }
    } catch {
      // Homebridge may still be attaching the endpoint.
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return false;
}

async function updateMatterState(
  log: Logging | undefined,
  matter: MatterApiFacade,
  uuid: string,
  state: MF10State,
): Promise<void> {
  for (const [cluster, attributes, partId] of stateToMatterUpdates(state)) {
    try {
      await matter.updateAccessoryState(uuid, cluster, attributes, partId);
    } catch (error) {
      log?.debug('Matter state update skipped for %s/%s: %s', uuid, cluster, String(error));
    }
  }
}
