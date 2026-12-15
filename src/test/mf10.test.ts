import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import { DreameCloudClient, DreameMF10AuthError, describeDreameMessage, MAX_LOGIN_REJECTIONS, type FetchLike } from '../api';
import { mf10StateToMatterFanMode } from '../matter';
import { DreameMF10Platform } from '../platform';
import { DreameMF10PlatformAccessory } from '../platformAccessory';
import {
  currentBladeOscillationPreset,
  MF10_MODE_AI,
  MF10_MODE_MANUAL,
  MF10_MODE_NATURAL,
  MF10_POWER_OFF,
  MF10_POWER_ON,
  MODEL_MF10,
  normalizeTemperatureCelsius,
} from '../settings';
import { type DreameDevice, resolveDeviceName } from '../types';

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function createMockFetch(
  handler: (req: RecordedRequest) => { status?: number; body: unknown },
): { fetchImpl: FetchLike; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];

  const fetchImpl: FetchLike = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const body = init?.body ? String(init.body) : '';
    const recorded: RecordedRequest = { url, headers, body };
    requests.push(recorded);

    const res = handler(recorded);
    const status = res.status ?? 200;
    const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);

    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
    } as Response;
  }) as FetchLike;

  return { fetchImpl, requests };
}

test('DreameCloudClient login hashes password with Dreame salt and stores token', async () => {
  const { fetchImpl, requests } = createMockFetch(() => ({
    body: {
      access_token: 'tok-123',
      refresh_token: 'ref-456',
      tenant_id: '000001',
      expires_in: 3600,
    },
  }));

  const client = new DreameCloudClient('user@example.com', 'secret123', 'us', fetchImpl);
  await client.login();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://us.iot.dreame.tech:13267/dreame-auth/oauth/token');
  const expectedHash = crypto.createHash('md5').update('secret123RAylYC%fmSKp7%Tq').digest('hex');
  assert.ok(requests[0].body.includes(`password=${expectedHash}`));
  assert.ok(requests[0].body.includes('username=user%40example.com'));
  assert.equal(requests[0].headers['authorization'], 'Basic ZHJlYW1lX2FwcHYxOkFQXmR2QHpAU1FZVnhOODg=');
});

test('DreameCloudClient discovers dreame.fan.u2519 and reads fw1043 batch state', async () => {
  const { fetchImpl, requests } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', refresh_token: 'ref-456', expires_in: 3600 } };
    }
    if (req.url.endsWith('/dreame-user-iot/iotuserbind/device/listV2')) {
      return {
        body: {
          code: 0,
          success: true,
          data: {
            page: {
              records: [
                {
                  did: '100001',
                  model: MODEL_MF10,
                  bindDomain: 'us1.iot.dreame.tech',
                  customName: 'Bedroom Fan',
                  mac: 'AA:BB:CC:DD:EE:FF',
                },
                {
                  did: '100002',
                  model: 'dreame.airp.u2513',
                  customName: 'Living Room Purifier',
                },
              ],
            },
          },
        },
      };
    }
    if (req.url.includes('/dreame-iot-com-us1/device/sendCommand')) {
      return {
        body: {
          code: 0,
          success: true,
          data: {
            result: [
              // Deliberately out of order + one non-zero item to verify (siid, piid) matching
              { siid: 3, piid: 2, code: 0, value: 23 },
              { siid: 2, piid: 1, code: 0, value: MF10_POWER_ON },
              { siid: 2, piid: 3, code: 0, value: MF10_MODE_NATURAL },
              { siid: 2, piid: 4, code: 0, value: 6 },
              { siid: 2, piid: 7, code: 0, value: 1 },
              { siid: 2, piid: 8, code: 0, value: 3 },
              { siid: 2, piid: 9, code: 0, value: 1 },
              { siid: 2, piid: 12, code: 0, value: 0 },
              { siid: 6, piid: 10, code: 0, value: 1 },
              { siid: 6, piid: 12, code: 0, value: 1 },
              { siid: 6, piid: 7, code: 80001, value: null },
            ],
          },
        },
      };
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });

  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);
  const devices = await client.getDevices();
  assert.equal(devices.length, 2);

  // Verify platform filter only accepts dreame.fan.u2519
  const fakeApi = {
    hap: { Service: {} },
    on: () => {},
  } as unknown as ConstructorParameters<typeof DreameMF10Platform>[2];
  const fakeLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as unknown as ConstructorParameters<typeof DreameMF10Platform>[0];
  const platform = new DreameMF10Platform(fakeLog, { platform: 'DreameMF10', name: 'Dreame MF10' }, fakeApi);
  const supported = devices.filter((d: DreameDevice) => platform.isSupportedDevice(d));
  assert.equal(supported.length, 1);
  assert.equal(supported[0].model, MODEL_MF10);

  const state = await client.readState('100001', 'us1.iot.dreame.tech');
  assert.deepEqual(state, {
    temperature: 23,
    power: MF10_POWER_ON,
    mode: MF10_MODE_NATURAL,
    fanSpeed: 6,
    deviceRotation: 1,
    bladeOscillation: 3,
    syncOscillation: 1,
    staggeredOscillation: 0,
    childLock: 1,
    ambientLight: 1,
  });

  // Single batch get_properties call (login + listV2 + 1 sendCommand = 3 total)
  assert.equal(requests.length, 3);
});

test('DreameCloudClient sends safe power action, manual speed, rotation, blade oscillation, and child lock', async () => {
  const sentCommands: Array<{ method: string; params: unknown }> = [];
  const { fetchImpl } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', expires_in: 3600 } };
    }
    const parsed = JSON.parse(req.body) as { data: { method: string; params: unknown } };
    sentCommands.push({ method: parsed.data.method, params: parsed.data.params });
    if (parsed.data.method === 'action') {
      return { body: { code: 0, success: true, data: { result: { code: 0 } } } };
    }
    const propCount = Array.isArray(parsed.data.params) ? parsed.data.params.length : 1;
    return {
      body: {
        code: 0,
        success: true,
        data: { result: Array.from({ length: propCount }, () => ({ code: 0 })) },
      },
    };
  });

  const client = new DreameCloudClient('user@example.com', 'pass', 'eu', fetchImpl);
  await client.setPower('100001', true, 'eu1.iot.dreame.tech');
  await client.setPower('100001', false, 'eu1.iot.dreame.tech');
  await client.setManualSpeed('100001', 7, 'eu1.iot.dreame.tech');
  await client.setDeviceRotation('100001', true, 'eu1.iot.dreame.tech');
  await client.setBladeOscillation('100001', 'both_sync', 'eu1.iot.dreame.tech');
  await client.setChildLock('100001', true, 'eu1.iot.dreame.tech');
  await client.setAmbientLight('100001', true, 'eu1.iot.dreame.tech');
  await client.setAmbientLight('100001', false, 'eu1.iot.dreame.tech');

  // Verify power ON/OFF action ALWAYS includes non-empty `in` array (never WiFi reset)
  assert.deepEqual(sentCommands[0], {
    method: 'action',
    params: { did: '100001', siid: 2, aiid: 1, in: [{ piid: 1, value: 1 }] },
  });
  assert.deepEqual(sentCommands[1], {
    method: 'action',
    params: { did: '100001', siid: 2, aiid: 1, in: [{ piid: 1, value: 0 }] },
  });

  // Verify manual speed switches to mode=3 and sets fan_speed=7
  assert.deepEqual(sentCommands[2], {
    method: 'set_properties',
    params: [
      { did: '100001', siid: 2, piid: 3, value: MF10_MODE_MANUAL },
      { did: '100001', siid: 2, piid: 4, value: 7 },
    ],
  });

  // Verify 270° base rotation (2,7)
  assert.deepEqual(sentCommands[3], {
    method: 'set_properties',
    params: [{ did: '100001', siid: 2, piid: 7, value: 1 }],
  });

  // Verify blade oscillation coherent write (2,8)=3, (2,9)=1, (2,12)=0
  assert.deepEqual(sentCommands[4], {
    method: 'set_properties',
    params: [
      { did: '100001', siid: 2, piid: 8, value: 3 },
      { did: '100001', siid: 2, piid: 9, value: 1 },
      { did: '100001', siid: 2, piid: 12, value: 0 },
    ],
  });

  // Verify child lock (6,10)
  assert.deepEqual(sentCommands[5], {
    method: 'set_properties',
    params: [{ did: '100001', siid: 6, piid: 10, value: 1 }],
  });

  // Verify ambient light (6,12)
  assert.deepEqual(sentCommands[6], {
    method: 'set_properties',
    params: [{ did: '100001', siid: 6, piid: 12, value: 1 }],
  });
  assert.deepEqual(sentCommands[7], {
    method: 'set_properties',
    params: [{ did: '100001', siid: 6, piid: 12, value: 0 }],
  });
});

test('DreameCloudClient retries once after HTTP 401 by re-logging in', async () => {
  let commandCalls = 0;
  let loginCalls = 0;
  const { fetchImpl } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      loginCalls += 1;
      return { body: { access_token: `tok-${loginCalls}`, expires_in: 3600 } };
    }
    commandCalls += 1;
    if (commandCalls === 1) {
      return { status: 401, body: { error: 'unauthorized' } };
    }
    return {
      body: {
        code: 0,
        success: true,
        data: { result: [{ siid: 2, piid: 1, code: 0, value: MF10_POWER_ON }] },
      },
    };
  });

  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);
  const state = await client.readState('100001', 'us1.iot.dreame.tech');
  assert.equal(loginCalls, 2);
  assert.equal(commandCalls, 2);
  assert.equal(state.power, MF10_POWER_ON);
});

test('mf10StateToMatterFanMode maps power and AI/manual modes correctly', () => {
  assert.equal(mf10StateToMatterFanMode({ power: MF10_POWER_OFF, mode: MF10_MODE_AI }), 0);
  assert.equal(mf10StateToMatterFanMode({ power: MF10_POWER_ON, mode: MF10_MODE_AI }), 5);
  // Non-AI modes report High (3): the fan declares the OffHighAuto sequence and On (4) is deprecated.
  assert.equal(mf10StateToMatterFanMode({ power: MF10_POWER_ON, mode: MF10_MODE_MANUAL }), 3);
  assert.equal(mf10StateToMatterFanMode({ power: MF10_POWER_ON, mode: MF10_MODE_NATURAL }), 3);
});

test('resolveDeviceName skips empty or whitespace-only names', () => {
  assert.equal(
    resolveDeviceName({ did: '1', customName: '', displayName: '   ', name: 'Office Fan' }),
    'Office Fan',
  );
  assert.equal(
    resolveDeviceName({ did: '2', customName: '', name: '' }),
    'Dreame MF10',
  );
  assert.equal(
    resolveDeviceName({ did: '3', customName: '  Bedroom MF10  ' }),
    'Bedroom MF10',
  );
});

test('currentBladeOscillationPreset decodes all 6 blade pivot states accurately', () => {
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 0, syncOscillation: 0, staggeredOscillation: 0 }), 'off');
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 1, syncOscillation: 0, staggeredOscillation: 0 }), 'left');
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 2, syncOscillation: 0, staggeredOscillation: 0 }), 'right');
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 3, syncOscillation: 0, staggeredOscillation: 0 }), 'both');
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 3, syncOscillation: 1, staggeredOscillation: 0 }), 'both_sync');
  assert.equal(currentBladeOscillationPreset({ bladeOscillation: 3, syncOscillation: 0, staggeredOscillation: 1 }), 'both_staggered');
});

test('normalizeTemperatureCelsius converts Fahrenheit readings to Celsius', () => {
  assert.equal(normalizeTemperatureCelsius(74, 'auto'), 23.3);
  assert.equal(normalizeTemperatureCelsius(23, 'auto'), 23);
  assert.equal(normalizeTemperatureCelsius(74, 'fahrenheit'), 23.3);
  assert.equal(normalizeTemperatureCelsius(74, 'celsius'), 74);
  assert.equal(normalizeTemperatureCelsius(undefined, 'auto'), undefined);
});

test('DreameCloudClient treats empty data with code=0 as success and serializes concurrent writes', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;

  const fetchImpl: FetchLike = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/dreame-auth/oauth/token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'tok-123', expires_in: 3600 }),
      } as Response;
    }

    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise(resolve => setTimeout(resolve, 15));
    inFlight -= 1;

    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code: 0, success: true, data: '' }),
    } as Response;
  }) as FetchLike;

  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);
  await Promise.all([
    client.setPower('100001', true, 'us1.iot.dreame.tech'),
    client.setManualSpeed('100001', 5, 'us1.iot.dreame.tech'),
  ]);

  assert.equal(maxConcurrent, 1);
});

test('DreameMF10Platform bails out cleanly in constructor when credentials are missing', () => {
  let registeredEvents = 0;
  const fakeApi = {
    hap: { Service: {} },
    on: () => {
      registeredEvents += 1;
    },
  } as unknown as ConstructorParameters<typeof DreameMF10Platform>[2];
  const warnings: string[] = [];
  const fakeLog = {
    info: () => {},
    warn: (msg: string) => warnings.push(msg),
    error: () => {},
    debug: () => {},
  } as unknown as ConstructorParameters<typeof DreameMF10Platform>[0];

  new DreameMF10Platform(fakeLog, { platform: 'DreameMF10', name: 'Dreame MF10' }, fakeApi);
  assert.equal(registeredEvents, 0);
  assert.equal(warnings.length, 1);
});

test('DreameCloudClient.getDevices throws on a malformed device list instead of returning []', async () => {
  const { fetchImpl } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', expires_in: 3600 } };
    }
    return { body: { code: 0, success: true, data: { somethingElse: true } } };
  });

  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);
  await assert.rejects(client.getDevices(), /Unexpected device list response/);
});

function createRecordingLog() {
  const lines: Record<'info' | 'warn' | 'error' | 'debug', string[]> = { info: [], warn: [], error: [], debug: [] };
  const log = {
    info: (msg: string) => lines.info.push(msg),
    warn: (msg: string) => lines.warn.push(msg),
    error: (msg: string) => lines.error.push(msg),
    debug: (msg: string) => lines.debug.push(msg),
  };
  return { log, lines };
}

test('DreameMF10PlatformAccessory keeps polling when the fan is unreachable and logs only once', async () => {
  let failing = true;
  let reads = 0;
  const fakeClient = {
    readState: async () => {
      reads += 1;
      if (failing) {
        throw new Error('HTTP 503');
      }
      return { power: MF10_POWER_ON, fanSpeed: 4 };
    },
  } as unknown as DreameCloudClient;

  const hapAccessory = new hap.Accessory('Test Fan', hap.uuid.generate('test-fan'));
  const fakeApi = { hap } as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[1];
  const { log, lines } = createRecordingLog();

  const accessory = new DreameMF10PlatformAccessory(
    log as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[0],
    fakeApi,
    fakeClient,
    hapAccessory as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[3],
    { did: '100001', model: MODEL_MF10, customName: 'Test Fan' },
    {
      scanInterval: 300,
      unreachableWarnAfterMs: 0, // warn on the first failure, to test the warn-once behavior
      exposeModeSwitches: true,
      exposeRotationSwitch: true,
      exposeAmbientLightSwitch: true,
      exposeKeyToneSwitch: true,
      enabledPivotPresets: new Set(),
      temperatureUnit: 'auto',
    },
  );

  try {
    await accessory.start(); // must not throw even though the first read fails
    await accessory.start(); // a second failed poll goes to debug, not warn
    assert.equal(reads, 2);
    assert.equal(accessory.isReachable(), false);
    assert.equal(lines.warn.length, 1);
    assert.equal(lines.debug.length, 1);

    failing = false;
    await accessory.start();
    assert.equal(accessory.isReachable(), true);
    assert.equal(lines.info.length, 1);
    assert.equal(accessory.getState().fanSpeed, 4);
  } finally {
    accessory.stop();
  }
});

function createFakePlatformApi() {
  const handlers = new Map<string, () => void>();
  const unregistered: string[] = [];
  const api = {
    hap,
    on: (event: string, cb: () => void) => handlers.set(event, cb),
    unregisterPlatformAccessories: (_p: string, _n: string, accessories: Array<{ UUID: string }>) => {
      unregistered.push(...accessories.map(a => a.UUID));
    },
    registerPlatformAccessories: () => {},
    updatePlatformAccessories: () => {},
  };
  return { api: api as unknown as ConstructorParameters<typeof DreameMF10Platform>[2], handlers, unregistered };
}

async function withMockGlobalFetch(
  handler: (url: string) => { status?: number; body: unknown },
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    const res = handler(url);
    const status = res.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(res.body) } as Response;
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('DreameMF10Platform keeps cached accessories when Dreamehome returns an empty device list', async () => {
  const { api, handlers, unregistered } = createFakePlatformApi();
  const { log, lines } = createRecordingLog();
  const platform = new DreameMF10Platform(
    log as unknown as ConstructorParameters<typeof DreameMF10Platform>[0],
    { platform: 'DreameMF10', username: 'user@example.com', password: 'pass', country: 'us' },
    api,
  );
  platform.configureAccessory({ UUID: 'cached-uuid', displayName: 'Bedroom Fan' } as never);

  await withMockGlobalFetch(url => {
    if (url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', expires_in: 3600 } };
    }
    return { body: { code: 0, success: true, data: { page: { records: [] } } } };
  }, async () => {
    await (platform as unknown as { runDiscovery(): Promise<void> }).runDiscovery();
  });

  handlers.get('shutdown')?.();
  assert.deepEqual(unregistered, []);
  assert.equal(lines.warn.length, 1);
  assert.equal(lines.error.length, 0);
});

test('DreameMF10Platform schedules a discovery retry on failure and cancels it on shutdown', async () => {
  const { api, handlers } = createFakePlatformApi();
  const { log, lines } = createRecordingLog();
  const platform = new DreameMF10Platform(
    log as unknown as ConstructorParameters<typeof DreameMF10Platform>[0],
    { platform: 'DreameMF10', username: 'user@example.com', password: 'wrong', country: 'us' },
    api,
  );

  await withMockGlobalFetch(() => ({ status: 401, body: { error: 'invalid_grant' } }), async () => {
    // Must resolve, not reject, even though login fails.
    await (platform as unknown as { runDiscovery(): Promise<void> }).runDiscovery();
  });

  const internals = platform as unknown as { discoveryRetryTimer?: NodeJS.Timeout; discoveryFailures: number };
  assert.equal(lines.error.length, 1);
  assert.equal(internals.discoveryFailures, 1);
  assert.ok(internals.discoveryRetryTimer, 'expected a retry to be scheduled');

  handlers.get('shutdown')?.();
  assert.equal(internals.discoveryRetryTimer, undefined);
});

test('DreameCloudClient reads key press tone on its own: 1 = on, code 80001 = off', async () => {
  let keyToneResponse: unknown = { code: 0, success: true, data: { result: [{ siid: 6, piid: 7, code: 0, value: 1 }] } };
  const { fetchImpl, requests } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', expires_in: 3600 } };
    }
    return { body: keyToneResponse };
  });
  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);

  assert.equal(await client.readKeyTone('100001', 'us1.iot.dreame.tech'), 1);
  const sent = JSON.parse(requests[requests.length - 1].body) as { data: { method: string; params: unknown[] } };
  assert.equal(sent.data.method, 'get_properties');
  assert.deepEqual(sent.data.params, [{ did: '100001', siid: 6, piid: 7 }]);

  // Whole request rejected with 80001 -> tone is off
  keyToneResponse = { code: 80001, success: false, msg: 'property unavailable' };
  assert.equal(await client.readKeyTone('100001', 'us1.iot.dreame.tech'), 0);

  // Item-level 80001 -> tone is off
  keyToneResponse = { code: 0, success: true, data: { result: [{ siid: 6, piid: 7, code: 80001 }] } };
  assert.equal(await client.readKeyTone('100001', 'us1.iot.dreame.tech'), 0);

  // Any other failure is not treated as "off"
  keyToneResponse = { code: 10001, success: false, msg: 'other error' };
  await assert.rejects(client.readKeyTone('100001', 'us1.iot.dreame.tech'), /code=10001/);
});

test('DreameCloudClient never puts the key press tone in the main status batch, and writes it as (6,7)', async () => {
  const { fetchImpl, requests } = createMockFetch(req => {
    if (req.url.endsWith('/dreame-auth/oauth/token')) {
      return { body: { access_token: 'tok-123', expires_in: 3600 } };
    }
    return { body: { code: 0, success: true, data: { result: [{ siid: 6, piid: 7, code: 0 }] } } };
  });
  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);

  await client.readState('100001');
  const batch = JSON.parse(requests[requests.length - 1].body) as { data: { params: Array<{ siid: number; piid: number }> } };
  assert.ok(!batch.data.params.some(p => p.siid === 6 && p.piid === 7), 'key tone must not be in the batch');

  await client.setKeyTone('100001', false);
  const write = JSON.parse(requests[requests.length - 1].body) as { data: { method: string; params: unknown[] } };
  assert.equal(write.data.method, 'set_properties');
  assert.deepEqual(write.data.params, [{ did: '100001', siid: 6, piid: 7, value: 0 }]);
});

test('DreameMF10PlatformAccessory shows key tone state and a failed tone read does not mark the fan unreachable', async () => {
  let keyTone: number | Error = 1;
  const fakeClient = {
    readState: async () => ({ power: MF10_POWER_ON, fanSpeed: 4 }),
    readKeyTone: async () => {
      if (keyTone instanceof Error) {
        throw keyTone;
      }
      return keyTone;
    },
  } as unknown as DreameCloudClient;

  const hapAccessory = new hap.Accessory('Tone Fan', hap.uuid.generate('tone-fan'));
  const { log, lines } = createRecordingLog();
  const accessory = new DreameMF10PlatformAccessory(
    log as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[0],
    { hap } as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[1],
    fakeClient,
    hapAccessory as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[3],
    { did: '100001', model: MODEL_MF10, customName: 'Tone Fan' },
    {
      scanInterval: 300,
      exposeModeSwitches: false,
      exposeRotationSwitch: false,
      exposeAmbientLightSwitch: false,
      exposeKeyToneSwitch: true,
      enabledPivotPresets: new Set(),
      temperatureUnit: 'auto',
    },
  );

  try {
    await accessory.start();
    const toneSwitch = hapAccessory.getServiceById(hap.Service.Switch, 'key-tone');
    assert.ok(toneSwitch, 'expected a Key Press Tone switch');
    assert.equal(toneSwitch.getCharacteristic(hap.Characteristic.On).value, true);

    keyTone = 0;
    await accessory.start();
    assert.equal(toneSwitch.getCharacteristic(hap.Characteristic.On).value, false);

    keyTone = new Error('HTTP 503');
    await accessory.start();
    assert.equal(accessory.isReachable(), true);
    assert.equal(lines.warn.length, 0);
    assert.equal(accessory.getState().keyTone, 0, 'keeps the last known value');
  } finally {
    accessory.stop();
  }
});

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function createWriteTestAccessory(fakeClient: DreameCloudClient, name: string) {
  const hapAccessory = new hap.Accessory(name, hap.uuid.generate(name));
  const { log, lines } = createRecordingLog();
  const accessory = new DreameMF10PlatformAccessory(
    log as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[0],
    { hap } as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[1],
    fakeClient,
    hapAccessory as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[3],
    { did: '100001', model: MODEL_MF10, customName: name },
    {
      scanInterval: 300,
      exposeModeSwitches: false,
      exposeRotationSwitch: false,
      exposeAmbientLightSwitch: true,
      exposeKeyToneSwitch: false,
      enabledPivotPresets: new Set(),
      temperatureUnit: 'auto',
    },
  );
  const fan = hapAccessory.getService(hap.Service.Fanv2)!;
  const light = hapAccessory.getServiceById(hap.Service.Switch, 'ambient-light')!;
  return { accessory, fan, light, lines };
}

test('HomeKit writes return at once while the slow cloud command finishes in the background', async () => {
  const pending = deferred();
  const fakeClient = {
    readState: async () => ({ power: MF10_POWER_OFF, ambientLight: 0 }),
    readKeyTone: async () => undefined,
    setPower: () => pending.promise,
  } as unknown as DreameCloudClient;
  const { accessory, fan, lines } = createWriteTestAccessory(fakeClient, 'Slow Fan');

  try {
    await accessory.start();
    let answered = false;
    void fan.getCharacteristic(hap.Characteristic.Active)
      .handleSetRequest(hap.Characteristic.Active.ACTIVE)
      .then(() => {
        answered = true;
      });
    await settle();
    assert.equal(answered, true, 'HomeKit must not wait for the cloud');
    assert.equal(accessory.getState().power, MF10_POWER_ON);

    // A poll that lands before the fan has applied the command must not flip the tile back.
    await accessory.refresh();
    assert.equal(accessory.getState().power, MF10_POWER_ON);

    pending.resolve();
    await settle();
    assert.equal(accessory.getState().power, MF10_POWER_ON);
    assert.equal(lines.warn.length, 0);
  } finally {
    accessory.stop();
  }
});

test('A failed background write is logged and puts back only the value it changed', async () => {
  const power = deferred();
  const light = deferred();
  const fakeClient = {
    readState: async () => ({ power: MF10_POWER_OFF, ambientLight: 0 }),
    readKeyTone: async () => undefined,
    setPower: () => power.promise,
    setAmbientLight: () => light.promise,
  } as unknown as DreameCloudClient;
  const { accessory, fan, light: lightSwitch, lines } = createWriteTestAccessory(fakeClient, 'Flaky Fan');

  try {
    await accessory.start();
    await fan.getCharacteristic(hap.Characteristic.Active).handleSetRequest(hap.Characteristic.Active.ACTIVE);
    await lightSwitch.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);

    power.reject(new Error('Dreame request failed (code=80001): the fan did not respond in time'));
    light.resolve();
    await settle();

    assert.equal(lines.warn.length, 1);
    assert.equal(accessory.getState().power, MF10_POWER_OFF, 'failed power write is reverted');
    assert.equal(fan.getCharacteristic(hap.Characteristic.Active).value, hap.Characteristic.Active.INACTIVE);
    assert.equal(accessory.getState().ambientLight, 1, 'successful light write is kept');
  } finally {
    accessory.stop();
  }
});

test('Dragging the speed slider sends only the last value, without making HomeKit wait', async () => {
  const speeds: number[] = [];
  const fakeClient = {
    readState: async () => ({ power: MF10_POWER_ON, mode: MF10_MODE_MANUAL, fanSpeed: 2 }),
    readKeyTone: async () => undefined,
    setManualSpeed: async (_did: string, speed: number) => {
      speeds.push(speed);
    },
  } as unknown as DreameCloudClient;
  const { accessory, fan } = createWriteTestAccessory(fakeClient, 'Slider Fan');

  try {
    await accessory.start();
    const speed = fan.getCharacteristic(hap.Characteristic.RotationSpeed);
    await speed.handleSetRequest(30);
    await speed.handleSetRequest(50);
    await speed.handleSetRequest(70);
    assert.deepEqual(speeds, []);
    await new Promise(resolve => setTimeout(resolve, 300));
    await settle();
    assert.deepEqual(speeds, [7]);
    assert.equal(accessory.getState().fanSpeed, 7);
  } finally {
    accessory.stop();
  }
});

test('describeDreameMessage gives the Chinese offline error an English message', () => {
  assert.equal(
    describeDreameMessage(80001, '设备可能不在线，指令发送超时。'),
    'the fan did not respond in time (it may be offline or have a weak Wi-Fi signal)',
  );
  assert.equal(describeDreameMessage(80001, 'property unavailable'), 'property unavailable');
  assert.match(describeDreameMessage(10007, '未知错误'), /original message: 未知错误/);
  assert.equal(describeDreameMessage(1, undefined), '');
});

function createPollTestAccessory(fakeClient: DreameCloudClient, unreachableWarnAfterMs?: number) {
  const hapAccessory = new hap.Accessory('Poll Fan', hap.uuid.generate(`poll-fan-${String(unreachableWarnAfterMs)}`));
  const { log, lines } = createRecordingLog();
  const accessory = new DreameMF10PlatformAccessory(
    log as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[0],
    { hap } as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[1],
    fakeClient,
    hapAccessory as unknown as ConstructorParameters<typeof DreameMF10PlatformAccessory>[3],
    { did: '100001', model: MODEL_MF10, customName: 'Poll Fan' },
    {
      scanInterval: 300,
      unreachableWarnAfterMs,
      exposeModeSwitches: false,
      exposeRotationSwitch: false,
      exposeAmbientLightSwitch: false,
      exposeKeyToneSwitch: false,
      enabledPivotPresets: new Set(),
      temperatureUnit: 'auto',
    },
  );
  return { accessory, lines, hapAccessory };
}

test('Temperature is never faked as 0 °C (32 °F) when the fan has not reported one', async () => {
  let reading: Record<string, number> | undefined;
  const fakeClient = {
    readState: async () => {
      if (!reading) {
        throw new Error('Dreame request failed (code=80001): the fan did not respond in time');
      }
      return reading;
    },
    readKeyTone: async () => undefined,
  } as unknown as DreameCloudClient;
  const { accessory, hapAccessory } = createPollTestAccessory(fakeClient);
  const temperature = hapAccessory.getService(hap.Service.TemperatureSensor)!
    .getCharacteristic(hap.Characteristic.CurrentTemperature);

  try {
    // Offline since startup: HomeKit gets "No Response", not 0 °C.
    await accessory.start();
    // hap-nodejs turns a thrown HapStatusError into its numeric status.
    await assert.rejects(temperature.handleGetRequest(), (status: unknown) =>
      status === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(temperature.value, 0, 'the characteristic was never updated with a placeholder');

    // First real reading (72 °F in auto mode).
    reading = { power: MF10_POWER_ON, temperature: 72 };
    await accessory.start();
    assert.equal(Number(temperature.value).toFixed(1), '22.2');
    assert.equal(Number(await temperature.handleGetRequest()).toFixed(1), '22.2');

    // The fan drops offline again: keep showing the last real reading.
    reading = undefined;
    await accessory.start();
    assert.equal(accessory.isReachable(), false);
    assert.equal(Number(temperature.value).toFixed(1), '22.2');
    assert.equal(Number(await temperature.handleGetRequest()).toFixed(1), '22.2');
  } finally {
    accessory.stop();
  }
});

test('A brief outage is logged at debug level only', async () => {
  let failing = true;
  const fakeClient = {
    readState: async () => {
      if (failing) {
        throw new Error('Dreame request failed (code=80001): the fan did not respond in time');
      }
      return { power: MF10_POWER_ON, fanSpeed: 4 };
    },
    readKeyTone: async () => undefined,
  } as unknown as DreameCloudClient;
  const { accessory, lines } = createPollTestAccessory(fakeClient); // default: warn after 3 minutes

  try {
    await accessory.start();
    await accessory.start();
    assert.equal(accessory.isReachable(), false);
    failing = false;
    await accessory.start();
    assert.equal(accessory.isReachable(), true);
    assert.equal(lines.warn.length, 0);
    assert.equal(lines.info.length, 0, 'no "reachable again" for an outage that was never reported');
    assert.equal(lines.debug.length, 3);
  } finally {
    accessory.stop();
  }
});

test('A longer outage logs one warning, then an info message when the fan is back', async () => {
  let failing = true;
  const fakeClient = {
    readState: async () => {
      if (failing) {
        throw new Error('HTTP 503');
      }
      return { power: MF10_POWER_ON, fanSpeed: 4 };
    },
    readKeyTone: async () => undefined,
  } as unknown as DreameCloudClient;
  const { accessory, lines } = createPollTestAccessory(fakeClient, 40);

  try {
    await accessory.start();
    assert.equal(lines.warn.length, 0);
    await new Promise(resolve => setTimeout(resolve, 60));
    await accessory.start();
    await accessory.start();
    assert.equal(lines.warn.length, 1);
    failing = false;
    await accessory.start();
    assert.equal(lines.info.length, 1);
  } finally {
    accessory.stop();
  }
});

test('A rejected login is reported straight away, without waiting for the outage delay', async () => {
  const fakeClient = {
    readState: async () => {
      throw new DreameMF10AuthError('Dreamehome rejected the email/phone or password (attempt 1 of 3)', 400);
    },
  } as unknown as DreameCloudClient;
  const { accessory, lines } = createPollTestAccessory(fakeClient);

  try {
    await accessory.start();
    assert.equal(lines.warn.length, 1);
  } finally {
    accessory.stop();
  }
});

test('DreameCloudClient stops logging in after Dreamehome rejects the password three times', async () => {
  let ok = false;
  const { fetchImpl, requests } = createMockFetch(() => ok
    ? { body: { access_token: 'tok', expires_in: 3600 } }
    : { status: 400, body: { error: 'invalid_user', error_description: 'username or password error' } });
  const client = new DreameCloudClient('user@example.com', 'wrong', 'us', fetchImpl);

  for (let attempt = 1; attempt < MAX_LOGIN_REJECTIONS; attempt += 1) {
    await assert.rejects(client.login(), (error: Error) =>
      error instanceof DreameMF10AuthError && error.message.includes(`attempt ${attempt} of ${MAX_LOGIN_REJECTIONS}`));
    assert.equal(client.loginBlocked, false);
  }
  await assert.rejects(client.login(), /stopped trying to log in/);
  assert.equal(client.loginBlocked, true);
  assert.equal(requests.length, MAX_LOGIN_REJECTIONS);

  // Once blocked, Dreame's login is not contacted again, even if it would now succeed.
  ok = true;
  await assert.rejects(client.login(), /stopped trying to log in/);
  await assert.rejects(client.readState('100001'), /stopped trying to log in/);
  assert.equal(requests.length, MAX_LOGIN_REJECTIONS);
});

test('DreameCloudClient keeps retrying logins on network and server errors', async () => {
  let status = 503;
  const { fetchImpl, requests } = createMockFetch(() => status === 200
    ? { body: { access_token: 'tok', expires_in: 3600 } }
    : { status, body: 'Service Unavailable' });
  const client = new DreameCloudClient('user@example.com', 'pass', 'us', fetchImpl);

  for (let i = 0; i < MAX_LOGIN_REJECTIONS + 2; i += 1) {
    await assert.rejects(client.login(), (error: Error) => !(error instanceof DreameMF10AuthError));
  }
  assert.equal(client.loginBlocked, false);
  status = 200;
  await client.login();
  assert.equal(requests.length, MAX_LOGIN_REJECTIONS + 3);
});

test('DreameMF10Platform stops retrying discovery once the password has been rejected three times', async () => {
  const { api, handlers } = createFakePlatformApi();
  const { log, lines } = createRecordingLog();
  const platform = new DreameMF10Platform(
    log as unknown as ConstructorParameters<typeof DreameMF10Platform>[0],
    { platform: 'DreameMF10', username: 'user@example.com', password: 'wrong', country: 'us' },
    api,
  );
  const internals = platform as unknown as { runDiscovery(): Promise<void>; discoveryRetryTimer?: NodeJS.Timeout };
  let logins = 0;

  await withMockGlobalFetch(() => {
    logins += 1;
    return { status: 400, body: { error: 'invalid_user', error_description: 'username or password error' } };
  }, async () => {
    for (let attempt = 1; attempt <= MAX_LOGIN_REJECTIONS; attempt += 1) {
      clearTimeout(internals.discoveryRetryTimer); // run the retries now instead of waiting
      internals.discoveryRetryTimer = undefined;
      await internals.runDiscovery();
    }
  });

  try {
    assert.equal(logins, MAX_LOGIN_REJECTIONS);
    assert.equal(internals.discoveryRetryTimer, undefined, 'no further retry is scheduled');
    assert.equal(lines.error.length, MAX_LOGIN_REJECTIONS);
  } finally {
    handlers.get('shutdown')?.();
  }
});
