import { WundaSmartPlatform } from '../src/platform';
import { WundaPresetSwitchAccessory } from '../src/presetSwitchAccessory';
import { decodeTargetMode, isHolidayActive, parseSyncValues, WundaApi } from '../src/wundaApi';

/** Hub and room fields as seen live during a holiday (2026-12-23), or in normal use. */
function body(hub: { en: number; mode: number }, tempPre: number): string {
  return [
    `0;1;device_sn:TEST;device_hard_version:4.0;mode_state:${hub.mode};holiday_en:${hub.en}`,
    `121;1;name:Kitchen;enable:121;t_lo:17.00;t_norm:19.00;t_hi:21.00;temp:19.00;temp_pre:${tempPre}`,
    `122;1;name:Upstairs;enable:122;t_lo:17.00;t_norm:19.00;t_hi:21.00;temp:19.00;temp_pre:${tempPre}`,
  ].join('\r');
}
const NORMAL = body({ en: 0, mode: 1 }, 0);
const HOLIDAY = body({ en: 2, mode: 3 }, 16);
const BOOKED = body({ en: 2, mode: 1 }, 0);

describe('isHolidayActive', () => {
  it.each([
    ['normal operation', NORMAL, false],
    ['a running holiday', HOLIDAY, true],
    ['a holiday with hot water active (mode_state 4) - confirmed live', body({ en: 1, mode: 4 }, 16), true],
    ['a holiday booked for later, or already over', BOOKED, false],
    ['just after a holiday is cancelled', body({ en: 0, mode: 3 }, 16), false],
  ])('%s', (_label, text, expected) => {
    expect(isHolidayActive(parseSyncValues(text))).toBe(expected);
  });
});

describe('WundaApi.endHoliday', () => {
  const api = new WundaApi({ host: 'hub.invalid', username: 'u', password: 'p', retries: 1 });
  afterEach(() => jest.restoreAllMocks());

  it('turns holiday mode off, then clears its dates', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('<cmd status="ok"></cmd>'));
    await api.endHoliday();
    expect(fetchMock.mock.calls.map(([url]) => String(url).split('?')[1])).toEqual([
      'device=0&holiday_en=0',
      'device=0&holiday_start=0',
      'device=0&holiday_stop=0',
    ]);
  });

  it('fails when the hub refuses', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('<cmd status="error"></cmd>'));
    await expect(api.endHoliday()).rejects.toThrow(/holiday_en/);
  });
});

describe('holiday mode in HomeKit', () => {
  function setup(initial: string) {
    let text = initial;
    const log = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
    const api = {
      hap: { Service: { Switch: 'Switch' }, Characteristic: { On: 'On' } },
      on: jest.fn(),
      updatePlatformAccessories: jest.fn(),
    };
    const platform = new WundaSmartPlatform(
      log as never,
      { platform: 'WundaSmart', host: 'hub.invalid', username: 'u', password: 'p' } as never,
      api as never,
    );
    (platform as unknown as { syncAccessories: () => void }).syncAccessories = () => undefined;
    const client = platform.client;
    jest.spyOn(client, 'getDevices').mockImplementation(async () => parseSyncValues(text));
    const calls: string[] = [];
    jest.spyOn(client, 'endHoliday').mockImplementation(async () => void calls.push('endHoliday'));
    jest.spyOn(client, 'setRoomToProgram').mockImplementation(async (id) => {
      calls.push(`prog ${id}`);
      return {};
    });

    const makeSwitch = (name: string, presetField: 'off' | 't_norm') => {
      const handlers: { get?: () => boolean; set?: (v: boolean) => Promise<void> } = {};
      const on = {
        onGet: (fn: () => boolean) => ((handlers.get = fn), on),
        onSet: (fn: (v: boolean) => Promise<void>) => ((handlers.set = fn), on),
      };
      const service = {
        setCharacteristic: () => service,
        getCharacteristic: () => on,
        updateCharacteristic: () => service,
      };
      const accessory = { displayName: name, getService: () => service };
      const hub = parseSyncValues(NORMAL).devices.get(0)!;
      const handler = new WundaPresetSwitchAccessory(platform, accessory as never, hub, { name, presetField, hold: false });
      return {
        isOn: () => (handler.update(hub, platform.latest!), handlers.get!()),
        turnOff: () => (handler.update(hub, platform.latest!), handlers.set!(false)),
      };
    };
    const modes = () =>
      [121, 122].map((id) => decodeTargetMode(Number(platform.latest!.devices.get(id)!.state.temp_pre)));
    return { platform, log, calls, modes, makeSwitch, hubReports: (next: string) => void (text = next) };
  }

  it('shows rooms off, Away on and Eco off during a holiday', async () => {
    const { platform, modes, makeSwitch } = setup(HOLIDAY);
    await platform.refresh();
    expect(modes()).toEqual(['OFF', 'OFF']);
    expect(makeSwitch('Away', 'off').isOn()).toBe(true);
    expect(makeSwitch('Eco', 't_norm').isOn()).toBe(false);
  });

  it('does the same for a holiday with hot water active', async () => {
    const { platform, modes, makeSwitch } = setup(body({ en: 1, mode: 4 }, 16));
    await platform.refresh();
    expect(modes()).toEqual(['OFF', 'OFF']);
    expect(makeSwitch('Away', 'off').isOn()).toBe(true);
  });

  it('goes back to normal when the holiday ends by itself', async () => {
    const { platform, modes, makeSwitch, hubReports } = setup(HOLIDAY);
    await platform.refresh();
    hubReports(BOOKED);
    await platform.refresh();
    expect(modes()).toEqual(['AUTO', 'AUTO']);
    expect(makeSwitch('Away', 'off').isOn()).toBe(false);
  });

  it('ends the holiday before resuming schedules when Away is turned off', async () => {
    const { platform, calls, makeSwitch } = setup(HOLIDAY);
    await platform.refresh();
    await makeSwitch('Away', 'off').turnOff();
    expect(calls).toEqual(['endHoliday', 'prog 121', 'prog 122']);
  });

  it('leaves a holiday booked for later alone when Away is turned off', async () => {
    const { platform, calls, makeSwitch } = setup(BOOKED);
    await platform.refresh();
    await makeSwitch('Away', 'off').turnOff();
    expect(calls).toEqual(['prog 121', 'prog 122']);
  });

  it('logs the start of a holiday once', async () => {
    const { platform, log } = setup(HOLIDAY);
    await platform.refresh();
    await platform.refresh();
    expect(log.info.mock.calls.filter(([m]) => /holiday/.test(m))).toHaveLength(1);
  });
});
