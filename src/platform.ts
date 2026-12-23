import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { DEFAULTS, PLATFORM_NAME, PLUGIN_NAME, type WundaPlatformConfig } from './settings.js';
import {
  configuredRooms,
  isHolidayActive,
  roomStateFromSummary,
  showHolidayRoomsAsOff,
  WundaApi,
  type CommandResponse,
  type WundaDevice,
  type WundaSnapshot,
} from './wundaApi.js';
import { WundaThermostatAccessory } from './thermostatAccessory.js';
import { planPresetWrites, type AppliedPresets } from './presetTemperatures.js';
import { WundaHotWaterAccessory } from './waterHeaterAccessory.js';
import { WundaPresetSwitchAccessory, type PresetSwitchDefinition } from './presetSwitchAccessory.js';

type AccessoryHandler = WundaThermostatAccessory | WundaHotWaterAccessory | WundaPresetSwitchAccessory;

/**
 * How long a cmd.cgi reply's room state outranks a poll that disagrees with
 * it. Without this, the re-poll straight after a write could push the hub's
 * not-yet-updated set point back to HomeKit and snap the dial back to its
 * old value until the next regular poll.
 */
const WRITE_GRACE_MS = 60_000;

/** Polls on which to try writing preset temperatures before giving up until the next restart. */
const PRESET_WRITE_ATTEMPTS = 3;

/**
 * "Away" and the three WundaSmart room presets, each exposed as a Switch
 * that holds every configured room at one preset temperature (or off, for
 * Away). idSuffix keeps Away's existing accessory identity stable (it
 * shipped before this list existed); the others are new, so their id
 * doesn't need to match anything.
 */
const PRESET_SWITCH_DEFINITIONS: Array<
  PresetSwitchDefinition & { idSuffix: string; enabled: (config: WundaPlatformConfig) => boolean }
> = [
  {
    idSuffix: 'away',
    name: 'Away',
    presetField: 'off',
    hold: true,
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
  private holidayActive = false;
  private presetAttemptsLeft = PRESET_WRITE_ATTEMPTS;
  private readonly pendingRoomState = new Map<number, { fields: Record<string, string>; until: number }>();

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

    this.overlayPendingRoomState(this.snapshot);
    this.updateHoliday(this.snapshot);
    this.syncAccessories(this.snapshot);
    this.pushState(this.snapshot);
    await this.applyPresetTemperatures(this.snapshot);
  }

  /** Track the hub's own holiday mode, and show its rooms as off. */
  private updateHoliday(snapshot: WundaSnapshot): void {
    const active = isHolidayActive(snapshot);
    if (active !== this.holidayActive) {
      this.log.info(active ? 'Hub holiday mode is active: showing rooms as off' : 'Hub holiday mode has ended');
      this.holidayActive = active;
    }
    showHolidayRoomsAsOff(snapshot);
  }

  /** End the hub's holiday if one is running. A holiday booked for later is left alone. */
  public async endActiveHoliday(): Promise<void> {
    if (this.holidayActive) {
      this.log.info('Ending hub holiday mode');
      await this.client.endHoliday();
    }
  }

  /** Say why a room change may have no effect. */
  public warnIfHoliday(label: string): void {
    if (this.holidayActive) {
      this.log.warn(`[${label}] The hub is in holiday mode, so this may not take effect. Turn Away off to end the holiday`);
    }
  }

  /**
   * Write configured preset temperatures that have changed since they were
   * last applied. Config only changes on restart, so this runs on the first
   * successful poll, and again on later polls only if a write failed.
   *
   * The applied values live in each room accessory's context, which
   * Homebridge saves to disk.
   */
  private async applyPresetTemperatures(snapshot: WundaSnapshot): Promise<void> {
    const entries = this.config.presetTemperatures ?? [];
    if (this.presetAttemptsLeft <= 0) {
      return;
    }
    const attemptsLeft = this.presetAttemptsLeft - 1;
    // Cleared before the first await so an overlapping refresh can't write too.
    this.presetAttemptsLeft = 0;
    let failed = false;

    const rooms = configuredRooms(snapshot, this.config.excludeRooms ?? []);
    const normalise = (name: string | undefined): string => (name ?? '').trim().toLowerCase();

    for (const entry of entries) {
      if (!rooms.some((room) => normalise(room.name) === normalise(entry.room))) {
        this.log.warn(`Preset temperatures: no room called "${entry.room ?? ''}" (or it is excluded); ignoring`);
      }
    }

    for (const room of rooms) {
      const accessory = this.cachedAccessories.find((a) => a.context.deviceUniqueId === room.id);
      if (!accessory) {
        continue;
      }
      const entry = entries.find((e) => normalise(e.room) === normalise(room.name));
      if (!entry) {
        // Forget old values, so adding the room back applies them again.
        if (accessory.context.appliedPresets) {
          delete accessory.context.appliedPresets;
          this.api.updatePlatformAccessories([accessory]);
        }
        continue;
      }

      const previous = (accessory.context.appliedPresets ?? {}) as AppliedPresets;
      const plan = planPresetWrites(entry, room.state, previous);
      if (plan.problem) {
        this.log.warn(`[${room.name}] Preset temperatures not applied: ${plan.problem}`);
        continue;
      }

      for (const { field, label, from, to } of plan.writes) {
        try {
          if (!(await this.client.setRegister(room.deviceId, field, to.toFixed(1)))) {
            throw new Error('the hub did not accept the value');
          }
          plan.applied[field] = to;
          room.state[field] = to.toFixed(2);
          this.log.info(`[${room.name}] ${label} preset changed from ${from ?? '?'}°C to ${to}°C`);
        } catch (error) {
          failed = true;
          this.log.warn(`[${room.name}] Failed to change ${label} preset: ${(error as Error).message}`);
        }
      }
      accessory.context.appliedPresets = plan.applied;
      this.api.updatePlatformAccessories([accessory]);
    }

    if (failed) {
      this.presetAttemptsLeft = attemptsLeft;
    }
  }

  /**
   * Apply the post-command room state a cmd.cgi reply carries (CLAUDE.md:
   * it reflects post-command state) and push it to HomeKit right away.
   */
  public applyCommandResponse(response: CommandResponse): void {
    const until = Date.now() + WRITE_GRACE_MS;
    for (const summary of response.rooms ?? []) {
      const fields = roomStateFromSummary(summary);
      if (Object.keys(fields).length > 0) {
        this.pendingRoomState.set(summary.i, { fields, until });
      }
    }
    if (this.snapshot) {
      this.overlayPendingRoomState(this.snapshot);
      this.pushState(this.snapshot);
    }
  }

  /**
   * Keep recent command results on top of polled state until the hub's
   * syncvalues.cgi catches up with them (or the grace period runs out).
   */
  private overlayPendingRoomState(snapshot: WundaSnapshot): void {
    const now = Date.now();
    for (const [roomId, pending] of this.pendingRoomState) {
      const device = snapshot.devices.get(roomId);
      if (!device || now > pending.until) {
        this.pendingRoomState.delete(roomId);
        continue;
      }
      const lagging = Object.entries(pending.fields).filter(
        ([key, value]) => parseFloat(device.state[key] ?? '') !== parseFloat(value),
      );
      if (lagging.length === 0) {
        this.pendingRoomState.delete(roomId);
        continue;
      }
      this.log.debug(
        `Room ${roomId}: hub not yet reporting the last command's result (${lagging
          .map(([key, value]) => `${key} polled=${device.state[key] ?? '-'} expected=${value}`)
          .join(', ')}); keeping the command's values`,
      );
      Object.assign(device.state, pending.fields);
    }
  }

  private pushState(snapshot: WundaSnapshot): void {
    for (const handler of this.handlers.values()) {
      const device = snapshot.devices.get(handler.deviceId);
      if (device) {
        handler.update(device, snapshot);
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
