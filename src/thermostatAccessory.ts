import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { WundaSmartPlatform } from './platform.js';
import { DEFAULTS, MAX_TEMP, MIN_TEMP, TEMP_STEP } from './settings.js';
import { runHubWrite } from './hapErrors.js';
import {
  decodeCurrentlyHeating,
  decodeTargetMode,
  toFloat,
  toInt,
  type WundaDevice,
  type WundaSnapshot,
} from './wundaApi.js';

/**
 * One HomeKit Thermostat per WundaSmart room.
 *
 * HomeKit target states map onto WundaSmart as:
 *   OFF  -> set point 0
 *   HEAT -> manual override at the room's "comfort" preset (t_hi)
 *   AUTO -> hand back to the room's schedule (prog)
 *
 * COOL is deliberately not offered; this is a heating-only system.
 */
export class WundaThermostatAccessory {
  private readonly service: Service;
  private readonly humidityService?: Service;
  private readonly batteryService?: Service;

  public readonly deviceId: number;

  private device: WundaDevice;
  private snapshot: WundaSnapshot | undefined;
  /** When HomeKit last wrote TargetTemperature, to stop a paired HEAT write clobbering it. */
  private lastTemperatureWriteAt = 0;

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
      .setCharacteristic(Characteristic.Model, 'Room')
      .setCharacteristic(Characteristic.SerialNumber, device.id);

    this.service =
      this.accessory.getService(Service.Thermostat) ??
      this.accessory.addService(Service.Thermostat, accessory.displayName);

    this.service.setCharacteristic(Characteristic.Name, accessory.displayName);

    // Heating only: no cool, no auto-cool.
    this.service
      .getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.TargetHeatingCoolingState.OFF,
          Characteristic.TargetHeatingCoolingState.HEAT,
          Characteristic.TargetHeatingCoolingState.AUTO,
        ],
      })
      .onGet(() => this.getTargetHeatingCoolingState())
      .onSet((value) => this.setTargetHeatingCoolingState(value));

    this.service
      .getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.getCurrentHeatingCoolingState());

    this.service
      .getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.getCurrentTemperature());

    this.service
      .getCharacteristic(Characteristic.TargetTemperature)
      .setProps({ minValue: MIN_TEMP, maxValue: MAX_TEMP, minStep: TEMP_STEP })
      .onGet(() => this.getTargetTemperature())
      .onSet((value) => this.setTargetTemperature(value));

    this.service
      .getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS);

    // Humidity, when the room has a thermostat that reports it.
    if (this.readHumidity() !== undefined) {
      this.humidityService =
        this.accessory.getService(Service.HumiditySensor) ??
        this.accessory.addService(Service.HumiditySensor, `${accessory.displayName} Humidity`);
      this.humidityService
        .getCharacteristic(Characteristic.CurrentRelativeHumidity)
        .onGet(() => this.readHumidity() ?? 0);
    }

    // Battery, when the paired sensor reports it.
    const exposeBatteries = platform.pluginConfig.exposeBatteries ?? DEFAULTS.exposeBatteries;
    if (exposeBatteries && this.readBatteryPercent() !== undefined) {
      this.batteryService =
        this.accessory.getService(Service.Battery) ??
        this.accessory.addService(Service.Battery, `${accessory.displayName} Battery`);
    }

    this.pushState();
  }

  /** Called by the platform after each poll. */
  public update(device: WundaDevice, snapshot: WundaSnapshot): void {
    this.device = device;
    this.snapshot = snapshot;
    this.pushState();
  }

  private get state(): Record<string, string> {
    return this.device.state;
  }

  private get sensorState(): Record<string, string> {
    return this.device.sensorState ?? {};
  }

  // ---- Reads -----------------------------------------------------------------

  private getCurrentTemperature(): number {
    // Prefer the room thermostat.
    const sensorTemp = toFloat(this.sensorState.temp);
    if (sensorTemp !== undefined) {
      return clamp(sensorTemp, -50, 100);
    }

    // Otherwise average whatever TRVs report for this room.
    const trvTemps: number[] = [];
    if (this.snapshot) {
      for (const candidate of this.snapshot.devices.values()) {
        if (candidate.deviceType !== 'TRV') {
          continue;
        }
        const roomId = toInt(candidate.state.room_id, -1);
        if (roomId < 0) {
          continue;
        }
        const trvTemp = toFloat(candidate.state.vtemp);
        if (trvTemp) {
          trvTemps.push(trvTemp);
        }
      }
    }

    if (trvTemps.length > 0) {
      return clamp(trvTemps.reduce((a, b) => a + b, 0) / trvTemps.length, -50, 100);
    }

    return 0;
  }

  private getTargetTemperature(): number {
    const target = toFloat(this.state.temp) ?? MIN_TEMP;
    // WundaSmart reports 0 when a room is switched off; HomeKit needs a valid value.
    return clamp(target || MIN_TEMP, MIN_TEMP, MAX_TEMP);
  }

  private getTargetHeatingCoolingState(): CharacteristicValue {
    const { Characteristic } = this.platform;
    switch (decodeTargetMode(toInt(this.state.temp_pre))) {
      case 'OFF':
        return Characteristic.TargetHeatingCoolingState.OFF;
      case 'HEAT':
        return Characteristic.TargetHeatingCoolingState.HEAT;
      default:
        return Characteristic.TargetHeatingCoolingState.AUTO;
    }
  }

  private getCurrentHeatingCoolingState(): CharacteristicValue {
    const { Characteristic } = this.platform;
    return decodeCurrentlyHeating(toInt(this.state.heat))
      ? Characteristic.CurrentHeatingCoolingState.HEAT
      : Characteristic.CurrentHeatingCoolingState.OFF;
  }

  private readHumidity(): number | undefined {
    const value = toFloat(this.sensorState.rh);
    return value === undefined ? undefined : clamp(Math.round(value), 0, 100);
  }

  private readBatteryPercent(): number | undefined {
    const value = toFloat(this.sensorState.bat);
    return value === undefined ? undefined : clamp(Math.round(value), 0, 100);
  }

  // ---- Writes ----------------------------------------------------------------

  private async setTargetTemperature(value: CharacteristicValue): Promise<void> {
    const temperature = Number(value);
    const name = this.accessory.displayName;
    this.lastTemperatureWriteAt = Date.now();
    this.platform.warnIfHoliday(name);
    await runHubWrite(this.platform.api, this.platform.log, `[${name}] Set target temperature`, async () => {
      this.platform.log.info(`[${name}] Setting target temperature to ${temperature}C`);
      this.platform.applyCommandResponse(await this.platform.client.setRoomTemperature(this.deviceId, temperature));
    });
    await this.platform.refresh();
  }

  private async setTargetHeatingCoolingState(value: CharacteristicValue): Promise<void> {
    const { Characteristic } = this.platform;
    const name = this.accessory.displayName;
    if (value !== Characteristic.TargetHeatingCoolingState.OFF) {
      this.platform.warnIfHoliday(name);
    }

    switch (value) {
      case Characteristic.TargetHeatingCoolingState.OFF:
        await runHubWrite(this.platform.api, this.platform.log, `[${name}] Turn off`, async () => {
          this.platform.log.info(`[${name}] Turning off`);
          this.platform.applyCommandResponse(await this.platform.client.setRoomOff(this.deviceId));
        });
        break;

      case Characteristic.TargetHeatingCoolingState.HEAT: {
        // Already holding: re-selecting HEAT must not replace a temperature
        // the user picked with the comfort preset.
        if (decodeTargetMode(toInt(this.state.temp_pre)) === 'HEAT') {
          this.platform.log.debug(`[${name}] Already in HEAT; keeping the current set point`);
          return;
        }
        // The Home app often sends HEAT together with a TargetTemperature
        // (e.g. dragging the dial on a room that isn't in HEAT). The two
        // handlers race, and holding comfort here could overwrite the
        // temperature the user chose. Give a paired write a moment to land.
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (Date.now() - this.lastTemperatureWriteAt < 1500) {
          this.platform.log.debug(`[${name}] HEAT arrived with a target temperature; using that instead of comfort`);
          return;
        }
        // "Heat" means hold the room's comfort preset.
        const comfort = toFloat(this.state.t_hi) ?? 21;
        await runHubWrite(this.platform.api, this.platform.log, `[${name}] Hold comfort temperature`, async () => {
          this.platform.log.info(`[${name}] Holding comfort temperature ${comfort}C`);
          this.platform.applyCommandResponse(await this.platform.client.setRoomTemperature(this.deviceId, comfort));
        });
        break;
      }

      case Characteristic.TargetHeatingCoolingState.AUTO:
        await runHubWrite(this.platform.api, this.platform.log, `[${name}] Return to schedule`, async () => {
          this.platform.log.info(`[${name}] Returning to schedule`);
          this.platform.applyCommandResponse(await this.platform.client.setRoomToProgram(this.deviceId));
        });
        break;

      default:
        this.platform.log.warn(`[${name}] Unsupported target state: ${String(value)}`);
        return;
    }

    await this.platform.refresh();
  }

  // ---- Push ------------------------------------------------------------------

  private pushState(): void {
    const { Characteristic } = this.platform;

    this.service.updateCharacteristic(Characteristic.CurrentTemperature, this.getCurrentTemperature());
    this.service.updateCharacteristic(Characteristic.TargetTemperature, this.getTargetTemperature());
    this.service.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      this.getCurrentHeatingCoolingState(),
    );
    this.service.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      this.getTargetHeatingCoolingState(),
    );

    const humidity = this.readHumidity();
    if (this.humidityService && humidity !== undefined) {
      this.humidityService.updateCharacteristic(Characteristic.CurrentRelativeHumidity, humidity);
    }

    const battery = this.readBatteryPercent();
    if (this.batteryService && battery !== undefined) {
      this.batteryService.updateCharacteristic(Characteristic.BatteryLevel, battery);
      this.batteryService.updateCharacteristic(
        Characteristic.StatusLowBattery,
        battery < 15
          ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
          : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
      );
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
