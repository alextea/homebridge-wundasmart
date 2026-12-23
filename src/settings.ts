import type { PlatformConfig } from 'homebridge';

/**
 * Must match the "name" in package.json.
 */
export const PLUGIN_NAME = 'homebridge-wundasmart';

/**
 * Must match the "pluginAlias" in config.schema.json.
 */
export const PLATFORM_NAME = 'WundaSmart';

/** Preset temperatures to write to one room, in degrees C. Unset presets are left alone. */
export interface RoomPresetTemperatures {
  /** Room name, as shown in the WundaSmart app. */
  room?: string;
  comfort?: number;
  eco?: number;
  reduced?: number;
}

export interface WundaPlatformConfig extends PlatformConfig {
  /** IP address or hostname of the WundaSmart Hub Switch. */
  host?: string;
  /** Local Basic Auth username for the Hub Switch. */
  username?: string;
  /** Local Basic Auth password for the Hub Switch. */
  password?: string;
  /** How often to poll the hub, in seconds. */
  pollInterval?: number;
  /** Per-request timeout, in milliseconds. */
  requestTimeout?: number;
  /** Expose the hot water circuit as a switch. Auto-detected when unset. */
  exposeHotWater?: boolean;
  /** How long a hot water "on" lasts, in minutes. */
  hotWaterBoostMinutes?: number;
  /** Expose an "Away" switch that turns every configured room off indefinitely. */
  exposeAway?: boolean;
  /** Expose Comfort/Eco/Reduced switches, each holding every configured room at that preset until the next schedule change. */
  exposePresetSwitches?: boolean;
  /** Expose battery level / low battery for TRVs and thermostats. */
  exposeBatteries?: boolean;
  /** Rooms to skip, by name. */
  excludeRooms?: string[];
  /** Preset temperatures to write to the hub, per room, whenever they change here. */
  presetTemperatures?: RoomPresetTemperatures[];
}

export const DEFAULTS = {
  pollInterval: 60,
  requestTimeout: 5000,
  hotWaterBoostMinutes: 60,
  exposeBatteries: true,
  exposeAway: true,
  exposePresetSwitches: true,
} as const;

/** HomeKit thermostat bounds. WundaSmart reports 0 for "off", which we clamp. */
export const MIN_TEMP = 5;
export const MAX_TEMP = 32;
export const TEMP_STEP = 0.5;
