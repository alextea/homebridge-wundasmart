import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { runHubWrite } from './hapErrors.js';
import type { WundaSmartPlatform } from './platform.js';
import { configuredRooms, roomIsAtPreset, TEMP_PRE, toFloat, type RoomPreset, type WundaDevice, type WundaSnapshot } from './wundaApi.js';

export interface PresetSwitchDefinition {
  /** HomeKit accessory display name, e.g. "Away", "Comfort". */
  name: string;
  /**
   * Which room field holds this preset's target temperature, or 'off' to
   * turn the room off entirely - relying on the hub's own antifreeze
   * protection (`temp_no_frost`) rather than holding a specific preset.
   */
  presetField: RoomPreset;
  /**
   * true -> indefinite hold (locktt=1): stays until a manual change.
   * false -> hold until the next scheduled set point change (locktt=0).
   */
  hold: boolean;
  /** Fallback temperature if a room is somehow missing presetField. Unused when presetField is 'off'. */
  fallbackTemp?: number;
}

/**
 * A Switch that holds every configured room at one WundaSmart preset
 * temperature, or turns them off entirely. HomeKit has no concept matching
 * this, so a Switch is the cleanest fit (same reasoning as Hot Water).
 *
 *   ON  -> hold every configured room at `presetField`'s current value, or
 *          off (relying on hub antifreeze protection) if presetField is 'off'
 *   OFF -> return every configured room to its schedule. Away also ends the
 *          hub's own holiday mode if it is running, as Away shows on then.
 *
 * Reported "on" state is derived, not stored: true only while every room's
 * set point is (approximately) this preset's value, or held off for the
 * 'off' case - see roomIsAtPreset. It deliberately doesn't require an
 * override to be active: the hub drops a locktt=0 hold that matches the
 * current schedule, so a room the schedule already has at comfort is still
 * "at Comfort". It stays accurate if a room is changed some other way, and
 * turning on one preset switch flips the others off on the next poll.
 */
export class WundaPresetSwitchAccessory {
  private readonly service: Service;

  public readonly deviceId: number;

  private snapshot: WundaSnapshot | undefined;

  constructor(
    private readonly platform: WundaSmartPlatform,
    private readonly accessory: PlatformAccessory,
    device: WundaDevice,
    private readonly definition: PresetSwitchDefinition,
  ) {
    this.deviceId = device.deviceId;

    const { Service, Characteristic } = platform;

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'WundaSmart')
      .setCharacteristic(Characteristic.Model, `Preset - ${definition.name}`)
      .setCharacteristic(Characteristic.SerialNumber, device.id);

    this.service =
      this.accessory.getService(Service.Switch) ??
      this.accessory.addService(Service.Switch, accessory.displayName);

    this.service.setCharacteristic(Characteristic.Name, accessory.displayName);

    this.service
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.isOn())
      .onSet((value) => this.setOn(value));

    this.pushState();
  }

  /** Called by the platform after each poll. */
  public update(_device: WundaDevice, snapshot: WundaSnapshot): void {
    this.snapshot = snapshot;
    this.pushState();
  }

  private get rooms(): WundaDevice[] {
    if (!this.snapshot) {
      return [];
    }
    return configuredRooms(this.snapshot, this.platform.pluginConfig.excludeRooms ?? []);
  }

  private isOn(): boolean {
    const rooms = this.rooms;
    if (rooms.length === 0) {
      return false;
    }
    return rooms.every((room) => roomIsAtPreset(room.state, this.definition.presetField));
  }

  private async setOn(value: CharacteristicValue): Promise<void> {
    const rooms = this.rooms;
    const { name, presetField, hold, fallbackTemp } = this.definition;

    if (value && presetField !== 'off') {
      this.platform.warnIfHoliday(name);
    }

    await runHubWrite(this.platform.api, this.platform.log, `Set ${name}`, async () => {
      if (value) {
        if (presetField === 'off') {
          this.platform.log.info(`[${name}] Turning ${rooms.length} room(s) off (relying on hub antifreeze protection)`);
          for (const room of rooms) {
            this.platform.applyCommandResponse(await this.platform.client.setRoomTemperature(room.deviceId, 0, hold));
          }
        } else {
          this.platform.log.info(`[${name}] Holding ${rooms.length} room(s) at ${presetField} (${hold ? 'indefinite' : 'until next schedule change'})`);
          for (const room of rooms) {
            const target = toFloat(room.state[presetField]) ?? fallbackTemp ?? 21;
            const response = await this.platform.client.setRoomTemperature(room.deviceId, target, hold);
            this.platform.applyCommandResponse(response);
            const summary = response.rooms?.find((r) => r.i === room.deviceId);
            if (summary?.tp !== undefined && !hold && (summary.tp & (TEMP_PRE.OVERRIDE_UNTIL_NEXT | TEMP_PRE.MANUAL_OVERRIDE)) === 0) {
              this.platform.log.info(`[${name}] ${room.name}: schedule is already at ${target}°C, so the hub keeps it on schedule (no hold needed)`);
            }
          }
        }
      } else {
        if (presetField === 'off') {
          await this.platform.endActiveHoliday();
        }
        this.platform.log.info(`[${name}] Returning ${rooms.length} room(s) to their schedule`);
        for (const room of rooms) {
          this.platform.applyCommandResponse(await this.platform.client.setRoomToProgram(room.deviceId));
        }
      }
    });

    await this.platform.refresh();
  }

  private pushState(): void {
    this.service.updateCharacteristic(this.platform.Characteristic.On, this.isOn());
  }
}
