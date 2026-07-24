import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { runHubWrite } from './hapErrors.js';
import type { WundaSmartPlatform } from './platform.js';
import { DEFAULTS } from './settings.js';
import { toInt, type WundaDevice, type WundaSnapshot } from './wundaApi.js';

/**
 * Hot water, exposed as a Switch.
 *
 * HomeKit has no native water-heater service, so a switch is the cleanest fit:
 *   ON  -> boost hot water for `hotWaterBoostMinutes`
 *   OFF -> cancel the boost and return to the schedule
 *
 * Relevant hub state fields:
 *   hw_mode_state  1 when hot water is currently on
 *   hw_boost_state non-zero when a manual override/boost is active
 */
export class WundaHotWaterAccessory {
  private readonly service: Service;

  public readonly deviceId: number;

  private device: WundaDevice;

  constructor(
    private readonly platform: WundaSmartPlatform,
    private readonly accessory: PlatformAccessory,
    device: WundaDevice,
  ) {
    this.device = device;
    this.deviceId = device.deviceId;

    const { Service, Characteristic } = platform;

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'WundaSmart')
      .setCharacteristic(Characteristic.Model, 'Hub Switch - Hot Water')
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

  public update(device: WundaDevice, _snapshot: WundaSnapshot): void {
    this.device = device;
    this.pushState();
  }

  private isOn(): boolean {
    return toInt(this.device.state.hw_mode_state) === 1;
  }

  private async setOn(value: CharacteristicValue): Promise<void> {
    const boostMinutes = this.platform.pluginConfig.hotWaterBoostMinutes ?? DEFAULTS.hotWaterBoostMinutes;

    await runHubWrite(this.platform.api, this.platform.log, 'Set hot water', async () => {
      if (value) {
        this.platform.log.info(`Boosting hot water for ${boostMinutes} minutes`);
        await this.platform.client.setHotWaterBoost(boostMinutes * 60);
      } else {
        this.platform.log.info('Cancelling hot water boost');
        await this.platform.client.setHotWaterBoost(0);
      }
    });

    await this.platform.refresh();
  }

  private pushState(): void {
    this.service.updateCharacteristic(this.platform.Characteristic.On, this.isOn());
  }
}
