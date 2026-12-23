/**
 * Client for the WundaSmart Hub Switch local HTTP API.
 *
 * The hub exposes three CGI endpoints over plain HTTP on the LAN, all secured
 * with HTTP Basic Auth:
 *
 *   GET /syncvalues.cgi                  -> full state dump for every device
 *   GET /cmd.cgi?cmd=N&...               -> control commands (JSON response)
 *   GET /setregister.cgi?dev@reg=value   -> config registers (XML response)
 *
 * This is an UNOFFICIAL API, derived from observing the WundaSmart app and
 * from the prior art in tonyroberts/hawundasmart (MIT). Field names and
 * semantics can change with hub firmware, so everything here is defensive.
 */

export type DeviceType = 'HUB' | 'SENSOR' | 'TRV' | 'UFH' | 'ROOM' | 'UNKNOWN';

/** Keys that describe the device itself rather than its live state. */
const DEVICE_DEF_KEYS = new Set([
  'device_sn',
  'prod_sn',
  'device_name',
  'device_type',
  'eth_mac',
  'name',
  'id',
  'i',
]);

interface DeviceIdRanges {
  minSensorId: number;
  maxSensorId: number;
  minTrvId: number;
  maxTrvId: number;
  minUfhId: number;
  maxUfhId: number;
  minRoomId: number;
  maxRoomId: number;
}

/**
 * Device type is inferred from where its numeric id falls. The ranges differ
 * between hub hardware revisions.
 */
const DEVICE_ID_RANGES: Record<number, DeviceIdRanges> = {
  2: {
    minSensorId: 1,
    maxSensorId: 30,
    minTrvId: 31,
    maxTrvId: 79,
    minUfhId: 80,
    maxUfhId: 84,
    minRoomId: 100,
    maxRoomId: 119,
  },
  4: {
    minSensorId: 1,
    maxSensorId: 30,
    minTrvId: 31,
    maxTrvId: 89,
    minUfhId: 90,
    maxUfhId: 94,
    minRoomId: 121,
    maxRoomId: 150,
  },
};

export function getDeviceIdRanges(hwVersion: number): DeviceIdRanges {
  return DEVICE_ID_RANGES[Math.floor(hwVersion)] ?? DEVICE_ID_RANGES[4];
}

function deviceTypeFromId(deviceId: number, hwVersion: number): DeviceType {
  const r = getDeviceIdRanges(hwVersion);
  if (deviceId < r.minSensorId) {
    return 'HUB';
  }
  if (deviceId <= r.maxSensorId) {
    return 'SENSOR';
  }
  if (deviceId >= r.minTrvId && deviceId <= r.maxTrvId) {
    return 'TRV';
  }
  if (deviceId >= r.minUfhId && deviceId <= r.maxUfhId) {
    return 'UFH';
  }
  if (deviceId >= r.minRoomId && deviceId <= r.maxRoomId) {
    return 'ROOM';
  }
  return 'UNKNOWN';
}

/** Rooms and their paired sensor sit at a fixed offset from each other. */
export function sensorIdFromRoomId(roomId: number, hwVersion: number): number {
  const r = getDeviceIdRanges(hwVersion);
  return roomId - r.minRoomId + r.minSensorId;
}

/** Which room a TRV belongs to, if it reports one. */
export function roomIdFromTrv(device: WundaDevice): number | undefined {
  const raw = device.state.room_id;
  if (raw === undefined) {
    return undefined;
  }
  const r = getDeviceIdRanges(device.hwVersion);
  return parseInt(raw, 10) + r.minRoomId;
}

export interface WundaDevice {
  /** Stable unique id: "wunda.<hubSerial>.<deviceId>" */
  id: string;
  deviceId: number;
  deviceType: DeviceType;
  hwVersion: number;
  name?: string;
  /** Live values reported by the hub. All raw strings. */
  state: Record<string, string>;
  /** For rooms: the paired sensor's state, if one exists. */
  sensorState?: Record<string, string>;
}

export interface WundaSnapshot {
  hubSerial: string;
  hwVersion: number;
  devices: Map<number, WundaDevice>;
}

/** Rooms in a snapshot, excluding any whose name matches (case-insensitively) one in `excludeNames`. */
export function configuredRooms(snapshot: WundaSnapshot, excludeNames: readonly string[] = []): WundaDevice[] {
  const excluded = new Set(excludeNames.map((name) => name.toLowerCase()));
  return [...snapshot.devices.values()].filter(
    (device) => device.deviceType === 'ROOM' && device.name && !excluded.has(device.name.toLowerCase()),
  );
}

/**
 * Parse the body of syncvalues.cgi.
 *
 * One device per record. Each record is `field:value;field:value;...` with
 * URL-encoded values. The first two semicolon-separated fields are positional:
 *   [0] device id
 *   [1] last-update unix timestamp, or 0 when the slot is unused
 *
 * Records are separated by a BARE CARRIAGE RETURN (CR, 0x0D) with no line
 * feed. Splitting on \n alone returns one giant record and parses nothing,
 * so all three line endings are accepted here.
 */
export function parseSyncValues(body: string): WundaSnapshot {
  const devices = new Map<number, WundaDevice>();
  let hubSerial: string | undefined;
  let hwVersion = 0;

  for (const line of body.split(/\r\n|\r|\n/)) {
    if (!line.trim()) {
      continue;
    }

    const rawFields = line.split(';');
    const values: Record<string, string> = {};
    for (const field of rawFields) {
      const idx = field.indexOf(':');
      if (idx <= 0) {
        continue;
      }
      const key = field.slice(0, idx);
      const value = field.slice(idx + 1);
      if (value) {
        values[key] = safeDecode(value);
      }
    }

    hubSerial ??= values.device_sn;
    if (!hwVersion) {
      hwVersion = parseFloat(values.device_hard_version ?? '0') || 0;
    }

    // Slot not in use.
    if (parseInt(rawFields[1] ?? '0', 10) === 0) {
      continue;
    }

    const deviceId = parseInt(rawFields[0] ?? '', 10);
    if (Number.isNaN(deviceId)) {
      continue;
    }

    const deviceType = deviceTypeFromId(deviceId, hwVersion || 4);

    // Rooms that have never been configured report enable=255.
    if (deviceType === 'ROOM' && values.enable === '255') {
      continue;
    }

    let device = devices.get(deviceId);
    if (!device) {
      device = {
        id: '',
        deviceId,
        deviceType,
        hwVersion: hwVersion || 4,
        state: {},
      };
      devices.set(deviceId, device);
    }

    for (const [key, value] of Object.entries(values)) {
      if (DEVICE_DEF_KEYS.has(key)) {
        if (key === 'name' || key === 'device_name') {
          device.name = value;
        }
      } else {
        device.state[key] = value;
      }
    }
  }

  if (!hubSerial) {
    throw new Error('No device_sn in syncvalues.cgi response - is this a WundaSmart hub?');
  }
  if (!hwVersion) {
    throw new Error('No device_hard_version in syncvalues.cgi response');
  }

  // Second pass: give each device a stable id and attach sensor readings to rooms.
  for (const device of devices.values()) {
    device.id = `wunda.${hubSerial}.${device.deviceId}`;
    device.hwVersion = hwVersion;
    if (device.deviceType === 'ROOM') {
      const sensor = devices.get(sensorIdFromRoomId(device.deviceId, hwVersion));
      device.sensorState = sensor?.state ?? {};
    }
  }

  return { hubSerial, hwVersion, devices };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * cmd.cgi replies with a compact room summary reflecting post-command state.
 * Using it avoids an extra poll round-trip after every write.
 *
 *   i    room id            n    room name
 *   t    current temp       h    current humidity
 *   sp   set point          tp   temp_pre bitmask
 *   off  1 when off         nsp  next scheduled set point (-1 = none)
 *   nt   next change (unix epoch, 0 = none)
 *   err  error code
 */
export interface CommandRoomSummary {
  i: number;
  n?: string;
  t?: number;
  h?: number;
  sp?: number;
  tp?: number;
  off?: number;
  nsp?: number;
  nt?: number;
  err?: number;
}

export interface CommandResponse {
  rooms?: CommandRoomSummary[];
}

export interface WundaApiOptions {
  host: string;
  username: string;
  password: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  log?: (message: string) => void;
}

export class WundaApi {
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: WundaApiOptions) {
    const creds = `${options.username}:${options.password}`;
    this.authHeader = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.retries = options.retries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.log = options.log ?? (() => undefined);
  }

  /** Fetch and parse the full device state. */
  async getDevices(): Promise<WundaSnapshot> {
    const body = await this.request('/syncvalues.cgi');
    return parseSyncValues(body);
  }

  /** Fetch the unparsed syncvalues.cgi body, e.g. for capturing test fixtures. */
  async getRawSyncValues(): Promise<string> {
    return this.request('/syncvalues.cgi');
  }

  /**
   * Send a control command.
   *
   * Params with a `null` value are emitted as bare flags (e.g. `&prog`),
   * which the hub requires for some commands.
   */
  async sendCommand(params: Record<string, string | number | null>): Promise<CommandResponse> {
    const query = Object.entries(params)
      .map(([key, value]) => (value === null ? key : `${key}=${encodeURIComponent(String(value))}`))
      .join('&');

    const text = await this.request(`/cmd.cgi?${query}`);
    try {
      return JSON.parse(text) as CommandResponse;
    } catch {
      return {};
    }
  }

  /** Write a configuration register. Returns true when the hub reports ok. */
  async setRegister(deviceId: number | string, registerId: number | string, value: string | number): Promise<boolean> {
    const text = await this.request(`/setregister.cgi?${deviceId}@${registerId}=${value}`);
    // Response is XML like: <root status="ok" />
    return /status\s*=\s*"ok"/i.test(text);
  }

  // ---- Room / thermostat commands -------------------------------------------------

  /**
   * Manual override: hold this target temperature.
   *
   * `locktt` controls how long the override survives:
   *   1 -> indefinite hold (what the official app sends; sets temp_pre bit 0x01)
   *   0 -> hold only until the next scheduled set point change
   */
  async setRoomTemperature(roomId: number, temperature: number, hold = true): Promise<CommandResponse> {
    return this.sendCommand({
      cmd: 1,
      roomid: roomId,
      temp: temperature.toFixed(1),
      locktt: hold ? 1 : 0,
      time: 0,
    });
  }

  /**
   * Cancel any manual override and hand control back to the room's schedule.
   *
   * Uses the bare `prog` flag. Confirmed against a live hub (HW v4, fw
   * 1.1.2.0) from an indefinite HEAT hold, an indefinite OFF hold and a
   * schedule-bounded hold: each time the room clears `temp_pre` bits
   * 0x01/0x10 and immediately takes its current scheduled set point.
   *
   * Do NOT use `temp=-1.0&pre=0` for this: from any hold it leaves the room
   * OFF under a schedule-bounded hold (`temp_pre` 0x14, set point 0) until
   * the next schedule change, which may be the following morning.
   */
  async setRoomToProgram(roomId: number): Promise<CommandResponse> {
    return this.sendCommand({ cmd: 1, roomid: roomId, prog: null, locktt: 0, time: 0 });
  }

  /** Turn a room off by holding a set point of zero. */
  async setRoomOff(roomId: number): Promise<CommandResponse> {
    return this.setRoomTemperature(roomId, 0);
  }

  // ---- Holiday mode ---------------------------------------------------------------

  /**
   * End the hub's holiday mode and clear its dates, the way the official app
   * writes them. Rooms are released by the hub a few seconds later.
   */
  async endHoliday(): Promise<void> {
    for (const register of ['holiday_en', 'holiday_start', 'holiday_stop']) {
      const text = await this.request(`/setregister.cgi?device=0&${register}=0`);
      if (!/<cmd\s+status\s*=\s*"ok"/i.test(text)) {
        throw new Error(`Hub did not accept ${register}=0`);
      }
    }
  }

  // ---- Hot water commands ---------------------------------------------------------

  /** Boost hot water for the given number of seconds. Zero cancels the boost. */
  async setHotWaterBoost(seconds: number): Promise<void> {
    await this.sendCommand({ cmd: 3, hw_boost_time: Math.max(0, Math.round(seconds)) });
  }

  /** Force hot water off for the given number of seconds. */
  async setHotWaterOff(seconds: number): Promise<void> {
    await this.sendCommand({ cmd: 3, hw_off_time: Math.max(0, Math.round(seconds)) });
  }

  // ---- Transport ------------------------------------------------------------------

  private async request(path: string): Promise<string> {
    const url = `http://${this.options.host}${path}`;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: this.authHeader,
            // The official app sends a millisecond epoch here. Its purpose is
            // unconfirmed (most likely a cache-buster); mirroring it is cheap
            // and keeps requests indistinguishable from the app's.
            'Hub-Token': String(Date.now()),
            'User-Agent': 'homebridge-wundasmart',
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (response.status === 401) {
          // Credentials will not fix themselves; fail fast.
          throw new Error('WundaSmart hub rejected credentials (HTTP 401). Check username/password.');
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} from ${path}`);
        }
        return await response.text();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (lastError.message.includes('HTTP 401')) {
          throw lastError;
        }
        if (attempt < this.retries) {
          this.log(`Request to ${path} failed (attempt ${attempt}/${this.retries}): ${lastError.message}`);
          await delay(this.retryDelayMs);
        }
      }
    }

    throw lastError ?? new Error(`Request to ${path} failed`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- State decoding helpers ---------------------------------------------------------

/**
 * `temp_pre` bit flags observed on room state:
 *   0x01 manual override until next override
 *   0x04 set point is "off"
 *   0x10 a manual override is active
 *   0x20 heating demand
 *   0x80 adaptive start is active
 */
export const TEMP_PRE = {
  OVERRIDE_UNTIL_NEXT: 0x01,
  SETPOINT_OFF: 0x04,
  MANUAL_OVERRIDE: 0x10,
  DEMAND: 0x20,
  ADAPTIVE_START: 0x80,
} as const;

/**
 * `heat` bit flags observed on room state:
 *   0x01 heat is being delivered
 *   0x02 heating demand
 *   0x04 always set, meaning unknown
 */
export const HEAT = {
  DELIVERING: 0x01,
  DEMAND: 0x02,
} as const;

export type ThermostatMode = 'OFF' | 'HEAT' | 'AUTO';

/**
 * Derives the room's HomeKit target mode from temp_pre. Confirmed against a
 * live hub across all four combinations: an indefinite hold (locktt=1) sets
 * OVERRIDE_UNTIL_NEXT (0x01); a hold that expires at the next schedule
 * change (locktt=0) sets MANUAL_OVERRIDE (0x10) instead - so an override is
 * active whenever *either* bit is set, not just 0x01. Once an override is
 * active, SETPOINT_OFF (0x04) distinguishes a manual OFF hold from a manual
 * HEAT hold; without an active override, 0x04 alone just means the schedule
 * currently happens to want 0 (still AUTO).
 */
export function decodeTargetMode(tempPre: number): ThermostatMode {
  const overrideActive = (tempPre & (TEMP_PRE.OVERRIDE_UNTIL_NEXT | TEMP_PRE.MANUAL_OVERRIDE)) !== 0;
  if (!overrideActive) {
    return 'AUTO';
  }
  return (tempPre & TEMP_PRE.SETPOINT_OFF) !== 0 ? 'OFF' : 'HEAT';
}

/**
 * Hub `mode_state` while a holiday is running: 3 with hot water inactive
 * (`holiday_en` 2), 4 with it active (`holiday_en` 1). Normal operation is 1.
 */
const HOLIDAY_MODE_STATES = [3, 4];

/**
 * Whether the hub's own holiday mode is running right now. `holiday_en` alone
 * isn't enough: it is also set for a holiday that hasn't started or is over.
 */
export function isHolidayActive(snapshot: WundaSnapshot): boolean {
  const hub = snapshot.devices.get(0)?.state;
  return toInt(hub?.holiday_en) !== 0 && HOLIDAY_MODE_STATES.includes(toInt(hub?.mode_state));
}

/**
 * During a holiday the hub turns heating off, but rooms still report their
 * old set point with temp_pre 0x10, which would read as HEAT. Rewrite them to
 * look like rooms that are held off.
 */
export function showHolidayRoomsAsOff(snapshot: WundaSnapshot): void {
  if (!isHolidayActive(snapshot)) {
    return;
  }
  for (const device of snapshot.devices.values()) {
    if (device.deviceType === 'ROOM') {
      device.state.temp = '0.00';
      device.state.temp_pre = String(TEMP_PRE.OVERRIDE_UNTIL_NEXT | TEMP_PRE.SETPOINT_OFF);
    }
  }
}

export type RoomPreset = 't_hi' | 't_norm' | 't_lo' | 'off';

/**
 * Whether a room is currently at the given preset, for the preset switches.
 *
 * 'off' requires an explicit OFF override (what Away sends), so a schedule
 * that merely happens to be in an "off" slot doesn't read as Away.
 *
 * For a temperature preset, the room counts as soon as its set point equals
 * the preset value and it isn't held off, *whether or not an override is
 * active*. This matters because holding a room at exactly its current
 * scheduled temperature with locktt=0 makes the hub drop the override
 * (temp_pre falls back to AUTO). Requiring HEAT here made the Comfort switch
 * bounce straight back off whenever the schedule was already at comfort.
 */
export function roomIsAtPreset(state: Record<string, string>, preset: RoomPreset): boolean {
  const mode = decodeTargetMode(toInt(state.temp_pre));
  if (preset === 'off') {
    return mode === 'OFF';
  }
  if (mode === 'OFF') {
    return false;
  }
  const current = toFloat(state.temp);
  const target = toFloat(state[preset]);
  return current !== undefined && target !== undefined && target > 0 && Math.abs(current - target) < 0.05;
}

/**
 * The room state fields a cmd.cgi reply tells us, in syncvalues.cgi terms:
 * `sp` -> `temp` (set point), `tp` -> `temp_pre`. Missing fields are omitted
 * so they never overwrite polled state.
 */
export function roomStateFromSummary(summary: CommandRoomSummary): Record<string, string> {
  const fields: Record<string, string> = {};
  if (typeof summary.sp === 'number' && Number.isFinite(summary.sp)) {
    fields.temp = summary.sp.toFixed(2);
  }
  if (typeof summary.tp === 'number' && Number.isFinite(summary.tp)) {
    fields.temp_pre = String(summary.tp);
  }
  return fields;
}

/** Whether the room is actively delivering heat right now, per the `heat` bitmask. */
export function decodeCurrentlyHeating(heat: number): boolean {
  return (heat & HEAT.DELIVERING) !== 0;
}

export function toInt(value: string | undefined, fallback = 0): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

export function toFloat(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseFloat(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
