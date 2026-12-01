export const PLATFORM_NAME = 'DreameMF10';
export const PLUGIN_NAME = 'homebridge-dreame-mf10';

export const MODEL_MF10 = 'dreame.fan.u2519';
export const SUPPORTED_MODELS = new Set([MODEL_MF10]);

// Must match the "country" default in config.schema.json.
export const DEFAULT_COUNTRY = 'us';
export const DEFAULT_SCAN_INTERVAL = 15;
export const MIN_SCAN_INTERVAL = 5;
export const MAX_SCAN_INTERVAL = 300;

// Discovery retry backoff: 30s, 60s, 120s, ... capped at 10 minutes.
export const DISCOVERY_RETRY_BASE_MS = 30_000;
export const DISCOVERY_RETRY_MAX_MS = 600_000;

export const MF10_POWER_ON = 1;
export const MF10_POWER_OFF = 2;

export const MF10_SPEED_MIN = 1;
export const MF10_SPEED_MAX = 10;

// Fan airflow modes (siid=2, piid=3) — validated fw1043
export const MF10_MODE_AI = 0;
export const MF10_MODE_POWERFUL = 1;
export const MF10_MODE_SLEEP = 2;
export const MF10_MODE_MANUAL = 3;
export const MF10_MODE_NATURAL = 7;

export const MF10_MODE_NAMES: Record<number, string> = {
  [MF10_MODE_AI]: 'ai',
  [MF10_MODE_POWERFUL]: 'powerful',
  [MF10_MODE_SLEEP]: 'sleep',
  [MF10_MODE_MANUAL]: 'manual',
  [MF10_MODE_NATURAL]: 'natural',
};

// Blade oscillation enum values (siid=2, piid=8) — validated fw1043
export const MF10_BLADE_OSC_NONE = 0;
export const MF10_BLADE_OSC_LEFT = 1;
export const MF10_BLADE_OSC_RIGHT = 2;
export const MF10_BLADE_OSC_BOTH = 3;

export type BladeOscillationPreset =
  | 'off'
  | 'left'
  | 'right'
  | 'both'
  | 'both_sync'
  | 'both_staggered';

export const MF10_OSC_TO_PROPS: Record<BladeOscillationPreset, [number, number, number]> = {
  off: [MF10_BLADE_OSC_NONE, 0, 0],
  left: [MF10_BLADE_OSC_LEFT, 0, 0],
  right: [MF10_BLADE_OSC_RIGHT, 0, 0],
  both: [MF10_BLADE_OSC_BOTH, 0, 0],
  both_sync: [MF10_BLADE_OSC_BOTH, 1, 0],
  both_staggered: [MF10_BLADE_OSC_BOTH, 0, 1],
};

export type TemperatureUnitMode = 'auto' | 'celsius' | 'fahrenheit';

/**
 * Convert raw MF10 ambient temperature property (3,2) to Celsius for HAP/Matter.
 * HomeKit and Matter always expect Celsius; some MF10 units (e.g. US region or
 * Dreamehome app set to °F) report the raw integer in Fahrenheit (e.g. 74 -> 23.3°C).
 */
export function normalizeTemperatureCelsius(
  raw: number | undefined,
  unit: TemperatureUnitMode = 'auto',
): number | undefined {
  if (typeof raw !== 'number' || Number.isNaN(raw)) {
    return undefined;
  }
  const isFahrenheit = unit === 'fahrenheit' || (unit === 'auto' && raw > 45);
  if (isFahrenheit) {
    return Math.round(((raw - 32) * 5 / 9) * 10) / 10;
  }
  return raw;
}

export function currentBladeOscillationPreset(state: {
  bladeOscillation?: number;
  syncOscillation?: number;
  staggeredOscillation?: number;
}): BladeOscillationPreset {
  const blade = state.bladeOscillation ?? MF10_BLADE_OSC_NONE;
  if (blade === MF10_BLADE_OSC_LEFT) {
    return 'left';
  }
  if (blade === MF10_BLADE_OSC_RIGHT) {
    return 'right';
  }
  if (blade === MF10_BLADE_OSC_BOTH) {
    if (state.syncOscillation === 1) {
      return 'both_sync';
    }
    if (state.staggeredOscillation === 1) {
      return 'both_staggered';
    }
    return 'both';
  }
  return 'off';
}

// Canonical validated MIoT property map for dreame.fan.u2519 (fw1043 / plugin 116).
// Do NOT add unvalidated (siid, piid) pairs: Dreame rejects the entire batch with code=80001.
export const MF10_PROPERTIES = {
  power: [2, 1],               // int: 1=ON, 2=OFF (read-only; use action siid=2 aiid=1 to toggle)
  mode: [2, 3],                // int: 0=AI, 1=Powerful, 2=Sleep, 3=Manual, 7=Natural
  fanSpeed: [2, 4],            // int: 1-10 (honored in Manual mode)
  deviceRotation: [2, 7],      // int: 0=off, 1=on (270° base rotation)
  bladeOscillation: [2, 8],    // int: 0=none, 1=left, 2=right, 3=both
  syncOscillation: [2, 9],     // int: 0=off, 1=on
  staggeredOscillation: [2, 12], // int: 0=off, 1=on
  temperature: [3, 2],         // int: ambient sensor (read-only; °C or °F depending on device)
  childLock: [6, 10],          // int: 0=off, 1=on
  ambientLight: [6, 12],       // int: 0=off, 1=on (ambient LED light)
} as const;

export type MF10PropertyKey = keyof typeof MF10_PROPERTIES;

// Key press tone (siid=6, piid=7). Deliberately NOT in MF10_PROPERTIES: on fw1043+ a read
// answers 1 when the tone is on but fails with code=80001 when it is off, and one failing
// item makes Dreame reject the whole batch. It is read on its own after the main poll.
export const MF10_KEY_TONE_PROPERTY = [6, 7] as const;

// Dreame cloud code returned when a property can't be read (also used for "tone off" above).
export const DREAME_CODE_PROPERTY_UNAVAILABLE = 80001;
