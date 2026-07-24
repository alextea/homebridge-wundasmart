import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { DEFAULTS, PLATFORM_NAME, PLUGIN_NAME, type WundaPlatformConfig } from './settings.js';
import { configuredRooms, WundaApi, type WundaDevice, type WundaSnapshot } from './wundaApi.js';
import { WundaThermostatAccessory } from './thermostatAccessory.js';
import { WundaHotWaterAccessory } from './waterHeaterAccessory.js';
import { WundaPresetSwitchAccessory, type PresetSwitchDefinition } from './presetSwitchAccessory.js';

type AccessoryHandler = WundaThermostatAccessory | WundaHotWaterAccessory | WundaPresetSwitchAccessory;

/**
 * "Away" and the three WundaSmart room presets, each exposed as a Switch
 * that holds every configured room at one preset temperature. idSuffix keeps
 * Away's existing accessory identity stable (it shipped before this list
 * existed); the others are new, so their id doesn't need to match anything.
 */
const PRESET_SWITCH_DEFINITIONS: Array<
  PresetSwitchDefinition & { idSuffix: string; enabled: (config: WundaPlatformConfig) => boolean }
> = [
  {
    idSuffix: 'away',
    name: 'Away',
    presetField: 't_lo',
    hold: true,
    fallbackTemp: 16,
    enabled: (config) => config.exposeAway ?? DEFAULTS.exposeAway,
  },
  {
    idSuffix: 'preset.comfort',
    name: 'Comfort',
    presetField: 't_hi',
    hold: false,
    fallbackTemp: 21,
    enabled: (config) => config.exposePresetSwitches ?? DEFAULTS.exposePresetSwitches,
  },
  {
    idSuffix: 'preset.eco',
    name: 'Eco',
    presetField: 't_norm',
    hold: false,
    fallbackTemp: 19,
    enabled: (config) => config.exposePresetSwitches ?? DEFAULTS.exposePresetSwitches,
  },
  {
    idSuffix: 'preset.reduced',
    name: 'Reduced',
    presetField: 't_lo',
    hold: false,
    fallbackTemp: 17,
    enabled: (config) => config.exposePresetSwitches ?? DEFAULTS.exposePresetSwitches,
  },
];

export class WundaSmartPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  /** Accessories restored from disk on startup. */
  public readonly cachedAccessories: PlatformAccessory[] = [];

  private readonly handlers = new Map<string, AccessoryHandler>();
  private readonly config: WundaPlatformConfig;
  private api_: WundaApi | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private snapshot: WundaSnapshot | undefined;

  constructor(
    public readonly log: Logging,
    config: WundaPlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.config = config;

    if (!config.host || !config.username || !config.password) {
      this.log.error(
        'Missing required configuration. Set "host", "username" and "password" for the WundaSmart platform.',
      );
      return;
    }

    this.api_ = new WundaApi({
      host: config.host,
      username: config.username,
      password: config.password,
      timeoutMs: config.requestTimeout ?? DEFAULTS.requestTimeout,
      log: (message) => this.log.debug(message),
    });

    this.api.on('didFinishLaunching', () => {
      void this.start();
    });

    this.api.on('shutdown', () => {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
      }
    });
  }

  /** Called by Homebridge for each accessory restored from cache. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.debug(`Restoring cached accessory: ${accessory.displayName}`);
    this.cachedAccessories.push(accessory);
  }

  public get client(): WundaApi {
    if (!this.api_) {
      throw new Error('WundaSmart API client is not configured');
    }
    return this.api_;
  }

  private async start(): Promise<void> {
    if (!this.api_) {
      return;
    }

    await this.refresh();

    const intervalSeconds = Math.max(15, this.config.pollInterval ?? DEFAULTS.pollInterval);
    this.pollTimer = setInterval(() => {
      void this.refresh();
    }, intervalSeconds * 1000);

    this.log.info(`Polling WundaSmart hub at ${this.config.host} every ${intervalSeconds}s`);
  }

  /** Poll the hub, then sync accessories and push new state to HomeKit. */
  public async refresh(): Promise<void> {
    try {
      this.snapshot = await this.client.getDevices();
    } catch (error) {
      this.log.warn(`Failed to poll WundaSmart hub: ${(error as Error).message}`);
      return;
    }

    this.syncAccessories(this.snapshot);

    for (const handler of this.handlers.values()) {
      const device = this.snapshot.devices.get(handler.deviceId);
      if (device) {
        handler.update(device, this.snapshot);
      }
    }
  }

  /** Register newly discovered rooms, and remove any that have disappeared. */
  private syncAccessories(snapshot: WundaSnapshot): void {
    const seen = new Set<string>();

    const rooms = configuredRooms(snapshot, this.config.excludeRooms ?? []);

    for (const room of rooms) {
      seen.add(room.id);
      this.registerAccessory(room, room.name!, (accessory) => new WundaThermostatAccessory(this, accessory, room));
    }

    const hub = [...snapshot.devices.values()].find((device) => device.deviceType === 'HUB');

    // hw_mode_state is present on every hub whether or not a hot water circuit
    // is actually wired up, so it cannot be used for detection on its own.
    // hw_app_cfg reflects whether hot water is configured. When the user has
    // not expressed a preference, follow that; an explicit setting always wins.
    const hotWaterConfigured = hub?.state.hw_app_cfg === '1' || hub?.state.dhw_en === '1';
    const exposeHotWater = this.config.exposeHotWater ?? hotWaterConfigured;

    if (exposeHotWater && hub) {
      seen.add(hub.id);
      this.registerAccessory(hub, 'Hot Water', (accessory) => new WundaHotWaterAccessory(this, accessory, hub));
    }

    if (hub) {
      for (const definition of PRESET_SWITCH_DEFINITIONS) {
        if (!definition.enabled(this.config)) {
          continue;
        }
        // No single physical device backs a preset switch - reuse the hub's
        // numeric deviceId (so the refresh loop's snapshot lookup always
        // resolves) but give it its own stable id for its own identity.
        const presetDevice: WundaDevice = { ...hub, id: `${hub.id}.${definition.idSuffix}` };
        seen.add(presetDevice.id);
        this.registerAccessory(presetDevice, definition.name, (accessory) =>
          new WundaPresetSwitchAccessory(this, accessory, presetDevice, definition),
        );
      }
    }

    // Drop accessories that are no longer present on the hub.
    const stale = this.cachedAccessories.filter((accessory) => !seen.has(accessory.context.deviceUniqueId));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const accessory of stale) {
        this.log.info(`Removing stale accessory: ${accessory.displayName}`);
        this.handlers.delete(accessory.context.deviceUniqueId);
        const index = this.cachedAccessories.indexOf(accessory);
        if (index >= 0) {
          this.cachedAccessories.splice(index, 1);
        }
      }
    }
  }

  private registerAccessory(
    device: WundaDevice,
    displayName: string,
    factory: (accessory: PlatformAccessory) => AccessoryHandler,
  ): void {
    if (this.handlers.has(device.id)) {
      return;
    }

    const uuid = this.api.hap.uuid.generate(device.id);
    const existing = this.cachedAccessories.find((accessory) => accessory.UUID === uuid);

    if (existing) {
      existing.context.deviceUniqueId = device.id;
      existing.displayName = displayName;
      this.handlers.set(device.id, factory(existing));
      this.api.updatePlatformAccessories([existing]);
      this.log.debug(`Reconnected accessory: ${displayName}`);
      return;
    }

    this.log.info(`Adding new accessory: ${displayName}`);
    const accessory = new this.api.platformAccessory(displayName, uuid);
    accessory.context.deviceUniqueId = device.id;
    this.cachedAccessories.push(accessory);
    this.handlers.set(device.id, factory(accessory));
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
  }

  /** Latest polled snapshot, if any. */
  public get latest(): WundaSnapshot | undefined {
    return this.snapshot;
  }

  public get pluginConfig(): WundaPlatformConfig {
    return this.config;
  }
}
