import crypto from 'node:crypto';

import {
  type BladeOscillationPreset,
  DEFAULT_COUNTRY,
  DREAME_CODE_PROPERTY_UNAVAILABLE,
  MF10_KEY_TONE_PROPERTY,
  MF10_MODE_MANUAL,
  MF10_OSC_TO_PROPS,
  MF10_PROPERTIES,
  type MF10PropertyKey,
  MF10_SPEED_MAX,
  MF10_SPEED_MIN,
} from './settings';
import type { DreameDevice, MF10State } from './types';

// Static constants identifying the Dreamehome mobile app to the cloud API.
const DREAME_SALT = 'RAylYC%fmSKp7%Tq';
const DREAME_USER_AGENT = 'Dreame_Smarthome/2.1.9 (iPhone; iOS 18.4.1; Scale/3.00)';
const DREAME_AUTH_BASIC = 'Basic ZHJlYW1lX2FwcHYxOkFQXmR2QHpAU1FZVnhOODg=';
const DREAME_TENANT_ID = '000000';
const DREAME_RLC = '1c80b3787b2266776bcdc481f37d8fa42ba10a30af81a6df-1';

const REQUEST_TIMEOUT_MS = 15000;

const CJK_PATTERN = /[㐀-鿿]/;

/**
 * Dreame's cloud answers some errors only in Chinese, e.g. code 80001
 * "设备可能不在线，指令发送超时。" ("the device may be offline; sending the command timed out").
 * Give those an English message so Homebridge logs are readable.
 */
export function describeDreameMessage(code: number | undefined, msg: string | undefined): string {
  const text = msg ?? '';
  if (!CJK_PATTERN.test(text)) {
    return text;
  }
  if (code === DREAME_CODE_PROPERTY_UNAVAILABLE) {
    return 'the fan did not respond in time (it may be offline or have a weak Wi-Fi signal)';
  }
  return `Dreamehome cloud error (original message: ${text})`;
}
const TOKEN_REFRESH_MARGIN_MS = 120_000;

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  uid?: string;
  tenant_id?: string;
  expires_in?: number;
}

interface DreameResponse {
  code?: number;
  success?: boolean;
  msg?: string;
  data?: unknown;
}

interface DeviceListData {
  page?: {
    records?: DreameDevice[];
  };
}

interface PropertyResponse {
  code?: number;
  siid?: number;
  piid?: number;
  value?: unknown;
}

export type FetchLike = typeof fetch;

export class DreameMF10ApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly dreameCode?: number,
  ) {
    super(message);
    this.name = 'DreameMF10ApiError';
  }
}

/** Dreamehome refused the email/phone and password (as opposed to a network or server problem). */
export class DreameMF10AuthError extends DreameMF10ApiError {
  constructor(message: string, statusCode?: number) {
    super(message, statusCode);
    this.name = 'DreameMF10AuthError';
  }
}

// Stop logging in after this many rejected attempts in a row, so a wrong password
// doesn't hit Dreame's login endpoint forever. Restarting Homebridge resets it.
export const MAX_LOGIN_REJECTIONS = 3;

// How the token endpoint answers a wrong email/phone or password, e.g.
// HTTP 400 {"error":"invalid_user","error_description":"username or password error"}
const CREDENTIALS_REJECTED_PATTERN = /invalid_user|invalid_grant|username or password|bad credentials/i;

function isCredentialsRejection(error: unknown): error is DreameMF10ApiError {
  return error instanceof DreameMF10ApiError
    && (error.statusCode === 400 || error.statusCode === 401)
    && CREDENTIALS_REJECTED_PATTERN.test(error.message);
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return undefined;
}

const SIID_PIID_TO_KEY = new Map<string, MF10PropertyKey>(
  (Object.entries(MF10_PROPERTIES) as Array<[MF10PropertyKey, readonly [number, number]]>).map(
    ([key, [siid, piid]]) => [`${siid}:${piid}`, key],
  ),
);

const POLL_PROPERTIES = (
  Object.values(MF10_PROPERTIES) as Array<readonly [number, number]>
).map(([siid, piid]) => ({ siid, piid }));

export class DreameCloudClient {
  private readonly sessionHeaders: Record<string, string>;
  private readonly fetchImpl: FetchLike;
  private accessToken?: string;
  private refreshToken?: string;
  private tenantId = DREAME_TENANT_ID;
  private tokenExpire = 0;
  private authPromise?: Promise<void>;
  private commandQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly country = DEFAULT_COUNTRY,
    fetchImpl: FetchLike = fetch,
  ) {
    this.fetchImpl = fetchImpl;
    this.sessionHeaders = {
      'User-Agent': DREAME_USER_AGENT,
      'Accept': '*/*',
    };
  }

  public get apiUrl(): string {
    return `https://${this.country}.iot.dreame.tech:13267`;
  }

  private loginRejections = 0;

  /** True once Dreamehome has rejected the credentials MAX_LOGIN_REJECTIONS times in a row. */
  public get loginBlocked(): boolean {
    return this.loginRejections >= MAX_LOGIN_REJECTIONS;
  }

  public async login(): Promise<void> {
    const blockedError = () => new DreameMF10AuthError(
      `Dreamehome rejected the email/phone or password ${MAX_LOGIN_REJECTIONS} times, so the plugin stopped trying to log in. `
      + 'Correct them in the plugin settings and restart Homebridge.',
    );
    if (this.loginBlocked) {
      throw blockedError();
    }

    try {
      await this.requestLogin();
      this.loginRejections = 0;
    } catch (error) {
      if (isCredentialsRejection(error)) {
        this.loginRejections += 1;
        if (this.loginBlocked) {
          throw blockedError();
        }
        throw new DreameMF10AuthError(
          `Dreamehome rejected the email/phone or password (attempt ${this.loginRejections} of ${MAX_LOGIN_REJECTIONS})`,
          error.statusCode,
        );
      }
      throw error;
    }
  }

  private async requestLogin(): Promise<void> {
    const passwordHash = crypto
      .createHash('md5')
      .update(`${this.password}${DREAME_SALT}`)
      .digest('hex');

    const body = new URLSearchParams({
      platform: 'IOS',
      scope: 'all',
      grant_type: 'password',
      username: this.username,
      password: passwordHash,
      type: 'account',
    });

    const headers: Record<string, string> = {
      ...this.sessionHeaders,
      'Authorization': DREAME_AUTH_BASIC,
      'Tenant-Id': DREAME_TENANT_ID,
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (this.country === 'cn') {
      headers['Dreame-Rlc'] = DREAME_RLC;
    }

    const response = await this.fetchJson<TokenResponse>(
      `${this.apiUrl}/dreame-auth/oauth/token`,
      {
        method: 'POST',
        headers,
        body,
      },
    );

    if (!response.access_token) {
      throw new DreameMF10ApiError('Dreame login failed: missing access_token');
    }

    this.accessToken = response.access_token;
    this.refreshToken = response.refresh_token;
    this.tenantId = response.tenant_id || DREAME_TENANT_ID;
    this.tokenExpire = Date.now() + (response.expires_in ?? 3600) * 1000 - TOKEN_REFRESH_MARGIN_MS;
  }

  public async getDevices(): Promise<DreameDevice[]> {
    await this.ensureToken();
    const response = await this.fetchDreame<DeviceListData>(
      '/dreame-user-iot/iotuserbind/device/listV2',
      {},
    );
    const records = response?.page?.records;
    if (!Array.isArray(records)) {
      // Treat a malformed response as a failure (and retry) rather than as "no devices",
      // which would otherwise cause cached accessories to be removed.
      throw new DreameMF10ApiError('Unexpected device list response from Dreamehome cloud');
    }
    return records;
  }

  public async readState(did: string, host?: string): Promise<MF10State> {
    const params = POLL_PROPERTIES.map(({ siid, piid }) => ({ did, siid, piid }));
    const result = await this.sendCommand(did, 'get_properties', params, host);

    const state: MF10State = {};
    if (!Array.isArray(result)) {
      return state;
    }

    // Match returned items by (siid, piid) rather than array index (fw1043 relay may omit/reorder).
    for (const candidate of result) {
      if (!candidate || typeof candidate !== 'object') {
        continue;
      }
      const item = candidate as PropertyResponse;
      if (item.code !== 0 || typeof item.siid !== 'number' || typeof item.piid !== 'number') {
        continue;
      }
      const key = SIID_PIID_TO_KEY.get(`${item.siid}:${item.piid}`);
      if (!key) {
        continue;
      }
      const value = coerceNumber(item.value);
      if (value !== undefined) {
        state[key] = value;
      }
    }

    return state;
  }

  /**
   * Read the key press tone on its own (see MF10_KEY_TONE_PROPERTY).
   * Returns 1 (on), 0 (off, reported by the cloud as code=80001) or undefined when the
   * answer doesn't say either. Other errors (network, auth) are thrown.
   */
  public async readKeyTone(did: string, host?: string): Promise<number | undefined> {
    const [siid, piid] = MF10_KEY_TONE_PROPERTY;
    let result: unknown;
    try {
      result = await this.sendCommand(did, 'get_properties', [{ did, siid, piid }], host);
    } catch (error) {
      if (error instanceof DreameMF10ApiError && error.dreameCode === DREAME_CODE_PROPERTY_UNAVAILABLE) {
        return 0;
      }
      throw error;
    }

    if (!Array.isArray(result)) {
      return undefined;
    }
    const item = result.find(candidate => candidate && typeof candidate === 'object'
      && (candidate as PropertyResponse).siid === siid
      && (candidate as PropertyResponse).piid === piid) as PropertyResponse | undefined;
    if (!item) {
      return undefined;
    }
    if (item.code === DREAME_CODE_PROPERTY_UNAVAILABLE) {
      return 0;
    }
    if (item.code !== 0) {
      return undefined;
    }
    const value = coerceNumber(item.value);
    return value === undefined ? undefined : (value === 1 ? 1 : 0);
  }

  /**
   * Turn the MF10 fan on or off via MiOT action siid=2, aiid=1.
   *
   * Power property (2,1) is read-only. The input array MUST contain
   * `[{ piid: 1, value: 1 | 0 }]` — sending an empty `in: []` resets the device WiFi.
   */
  public async setPower(did: string, on: boolean, host?: string): Promise<void> {
    const result = await this.sendCommand(did, 'action', {
      did,
      siid: 2,
      aiid: 1,
      in: [{ piid: 1, value: on ? 1 : 0 }],
    }, host);

    if (!this.isSuccessResult(result)) {
      throw new DreameMF10ApiError(`Power command failed: ${JSON.stringify(result)}`);
    }
  }

  /**
   * Set manual fan speed (1-10). MF10 only honors fan_speed (2,4) in MANUAL mode (3),
   * so we set mode=3 and fan_speed together.
   */
  public async setManualSpeed(did: string, speed: number, host?: string): Promise<void> {
    const clamped = Math.max(MF10_SPEED_MIN, Math.min(MF10_SPEED_MAX, Math.round(speed)));
    await this.setProperties(did, [
      { siid: MF10_PROPERTIES.mode[0], piid: MF10_PROPERTIES.mode[1], value: MF10_MODE_MANUAL },
      { siid: MF10_PROPERTIES.fanSpeed[0], piid: MF10_PROPERTIES.fanSpeed[1], value: clamped },
    ], host);
  }

  public async setMode(did: string, mode: number, host?: string): Promise<void> {
    await this.setProperties(did, [
      { siid: MF10_PROPERTIES.mode[0], piid: MF10_PROPERTIES.mode[1], value: mode },
    ], host);
  }

  public async setDeviceRotation(did: string, enabled: boolean, host?: string): Promise<void> {
    await this.setProperties(did, [
      {
        siid: MF10_PROPERTIES.deviceRotation[0],
        piid: MF10_PROPERTIES.deviceRotation[1],
        value: enabled ? 1 : 0,
      },
    ], host);
  }

  public async setBladeOscillation(
    did: string,
    preset: BladeOscillationPreset,
    host?: string,
  ): Promise<void> {
    const [blade, sync, staggered] = MF10_OSC_TO_PROPS[preset];
    await this.setProperties(did, [
      { siid: MF10_PROPERTIES.bladeOscillation[0], piid: MF10_PROPERTIES.bladeOscillation[1], value: blade },
      { siid: MF10_PROPERTIES.syncOscillation[0], piid: MF10_PROPERTIES.syncOscillation[1], value: sync },
      { siid: MF10_PROPERTIES.staggeredOscillation[0], piid: MF10_PROPERTIES.staggeredOscillation[1], value: staggered },
    ], host);
  }

  public async setChildLock(did: string, enabled: boolean, host?: string): Promise<void> {
    await this.setProperties(did, [
      {
        siid: MF10_PROPERTIES.childLock[0],
        piid: MF10_PROPERTIES.childLock[1],
        value: enabled ? 1 : 0,
      },
    ], host);
  }

  public async setAmbientLight(did: string, enabled: boolean, host?: string): Promise<void> {
    await this.setProperties(did, [
      {
        siid: MF10_PROPERTIES.ambientLight[0],
        piid: MF10_PROPERTIES.ambientLight[1],
        value: enabled ? 1 : 0,
      },
    ], host);
  }

  public async setKeyTone(did: string, enabled: boolean, host?: string): Promise<void> {
    await this.setProperties(did, [
      {
        siid: MF10_KEY_TONE_PROPERTY[0],
        piid: MF10_KEY_TONE_PROPERTY[1],
        value: enabled ? 1 : 0,
      },
    ], host);
  }

  private async setProperties(
    did: string,
    properties: Array<{ siid: number; piid: number; value: unknown }>,
    host?: string,
  ): Promise<void> {
    const result = await this.sendCommand(
      did,
      'set_properties',
      properties.map(property => ({ did, ...property })),
      host,
    );

    if (Array.isArray(result)) {
      const ok = result.every(item => item && typeof item === 'object' && (item as { code?: number }).code === 0);
      if (!ok) {
        throw new DreameMF10ApiError(`Property write failed: ${JSON.stringify(result)}`);
      }
      return;
    }

    if (!this.isSuccessResult(result)) {
      throw new DreameMF10ApiError(`Property write failed: ${JSON.stringify(result)}`);
    }
  }

  private sendCommand(did: string, method: string, params: unknown, host?: string): Promise<unknown> {
    // Serialize cloud RPC calls: Dreame's relay drops/returns empty payloads when
    // multiple commands (e.g. HomeKit Active + RotationSpeed) hit the device concurrently.
    const next = this.commandQueue
      .catch(() => undefined)
      .then(() => this.sendCommandNow(did, method, params, host));
    this.commandQueue = next;
    return next;
  }

  private async sendCommandNow(did: string, method: string, params: unknown, host?: string): Promise<unknown> {
    await this.ensureToken();
    const hostPrefix = host ? `-${host.split('.')[0]}` : '';
    const response = await this.fetchDreame<unknown>(
      `/dreame-iot-com${hostPrefix}/device/sendCommand`,
      {
        did,
        id: 1,
        data: {
          did,
          id: 1,
          method,
          params,
        },
      },
    );

    if (response && typeof response === 'object' && 'result' in response) {
      return (response as { result: unknown }).result;
    }
    return response;
  }

  private async ensureToken(): Promise<void> {
    if (this.accessToken && Date.now() <= this.tokenExpire) {
      return;
    }

    if (!this.authPromise) {
      this.authPromise = this.refreshOrLogin().finally(() => {
        this.authPromise = undefined;
      });
    }
    await this.authPromise;
  }

  private async refreshOrLogin(): Promise<void> {
    if (!this.accessToken || !this.refreshToken) {
      await this.login();
      return;
    }

    const body = new URLSearchParams({
      platform: 'IOS',
      scope: 'all',
      grant_type: 'refresh_token',
      refresh_token: this.refreshToken,
    });

    try {
      const response = await this.fetchJson<TokenResponse>(
        `${this.apiUrl}/dreame-auth/oauth/token`,
        {
          method: 'POST',
          headers: {
            ...this.sessionHeaders,
            'Authorization': DREAME_AUTH_BASIC,
            'Tenant-Id': this.tenantId,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        },
      );

      if (!response.access_token) {
        await this.login();
        return;
      }

      this.accessToken = response.access_token;
      this.refreshToken = response.refresh_token ?? this.refreshToken;
      this.tokenExpire = Date.now() + (response.expires_in ?? 3600) * 1000 - TOKEN_REFRESH_MARGIN_MS;
    } catch {
      await this.login();
    }
  }

  private async fetchDreame<T>(path: string, payload: unknown, retryOn401 = true): Promise<T> {
    const headers: Record<string, string> = {
      ...this.sessionHeaders,
      'Authorization': DREAME_AUTH_BASIC,
      'Tenant-Id': this.tenantId,
      'Dreame-Auth': this.accessToken ?? '',
      'Content-Type': 'application/json',
    };
    if (this.country === 'cn') {
      headers['Dreame-Rlc'] = DREAME_RLC;
    }

    let response: DreameResponse;
    try {
      response = await this.fetchJson<DreameResponse>(
        `${this.apiUrl}${path}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        },
      );
    } catch (error) {
      if (retryOn401 && error instanceof DreameMF10ApiError && error.statusCode === 401) {
        await this.login();
        return this.fetchDreame<T>(path, payload, false);
      }
      throw error;
    }

    if (response.code !== 0 && !response.success) {
      throw new DreameMF10ApiError(
        `Dreame request failed (code=${String(response.code)}): ${describeDreameMessage(response.code, response.msg)}`,
        undefined,
        response.code,
      );
    }

    if (response.data && typeof response.data === 'object' && 'result' in response.data) {
      return (response.data as { result: T }).result;
    }

    const isEmptyData = response.data === undefined || response.data === null || response.data === '';
    if (isEmptyData && (response.code === 0 || response.success)) {
      return { code: 0 } as T;
    }

    return response.data as T;
  }

  private async fetchJson<T>(url: string, init: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        throw new DreameMF10ApiError(`HTTP ${response.status}: ${text.slice(0, 200)}`, response.status);
      }

      return JSON.parse(text) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  private isSuccessResult(result: unknown): boolean {
    return Boolean(result && typeof result === 'object' && (result as { code?: number }).code === 0);
  }
}
