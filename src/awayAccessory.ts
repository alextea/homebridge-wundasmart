import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { runHubWrite } from './hapErrors.js';
import type { WundaSmartPlatform } from './platform.js';
import { configuredRooms, decodeTargetMode, toFloat, toInt, type WundaDevice, type WundaSnapshot } from './wundaApi.js';

/**
 * "Away" for every configured room, exposed as a Switch since HomeKit has no
 * native away/vacation concept.
 *
 *   ON  -> hold every configured room at its reduced preset (t_lo)
 *   OFF -> return every configured room to its schedule
 *
 * Reported "on" state is derived rather than stored: true only when every
 * currently configured room is manually held at (approximately) its own
 * t_lo, so it stays accurate if a room is changed some other way.
 */
export class WundaAwayAccessory {
  private readonly service: Service;

  public readonly deviceId: number;

  private snapshot: WundaSnapshot | undefined;

  constructor(
    private readonly platform: WundaSmartPlatform,
    private readonly accessory: PlatformAccessory,
    device: WundaDevice,
  ) {
    this.deviceId = device.deviceId;

    const { Service, Characteristic } = platform;

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'WundaSmart')
      .setCharacteristic(Characteristic.Model, 'Away Mode')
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
    return rooms.every((room) => {
      if (decodeTargetMode(toInt(room.state.temp_pre)) !== 'HEAT') {
        return false;
      }
      const current = toFloat(room.state.temp);
      const reduced = toFloat(room.state.t_lo);
      return current !== undefined && reduced !== undefined && Math.abs(current - reduced) < 0.05;
    });
  }

  private async setOn(value: CharacteristicValue): Promise<void> {
    const rooms = this.rooms;

    await runHubWrite(this.platform.api, this.platform.log, 'Set away mode', async () => {
      if (value) {
        this.platform.log.info(`[Away] Holding ${rooms.length} room(s) at their reduced preset`);
        for (const room of rooms) {
          // Reduced preset (t_lo), with a sensible fallback if a room is somehow missing it.
          const reduced = toFloat(room.state.t_lo) ?? 16;
          await this.platform.client.setRoomTemperature(room.deviceId, reduced);
        }
      } else {
        this.platform.log.info(`[Away] Returning ${rooms.length} room(s) to their schedule`);
        for (const room of rooms) {
          await this.platform.client.setRoomToProgram(room.deviceId);
        }
      }
    });

    await this.platform.refresh();
  }

  private pushState(): void {
    this.service.updateCharacteristic(this.platform.Characteristic.On, this.isOn());
  }
}
