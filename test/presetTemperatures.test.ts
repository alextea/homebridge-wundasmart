import { WundaSmartPlatform } from '../src/platform';
import { planPresetWrites } from '../src/presetTemperatures';
import { parseSyncValues } from '../src/wundaApi';

const state = { t_lo: '17.00', t_norm: '19.00', t_hi: '21.00' };

describe('planPresetWrites', () => {
  it('writes only presets that are configured and differ from the hub', () => {
    const plan = planPresetWrites({ comfort: 22, eco: 19 }, state, {});
    expect(plan.writes).toEqual([{ field: 't_hi', label: 'Comfort', from: 21, to: 22 }]);
    expect(plan.applied).toEqual({ t_norm: 19 });
  });

  it('leaves a change made in the WundaSmart app alone', () => {
    expect(planPresetWrites({ comfort: 22 }, state, { t_hi: 22 })).toEqual({ writes: [], applied: { t_hi: 22 } });
  });

  it('writes again once the config value changes, and forgets removed values', () => {
    const plan = planPresetWrites({ comfort: 23 }, state, { t_hi: 22, t_lo: 16 });
    expect(plan.writes.map((w) => w.to)).toEqual([23]);
    expect(plan.applied).toEqual({});
  });

  it('treats null (a cleared UI field) as unset', () => {
    expect(planPresetWrites({ comfort: null as unknown as number }, state, {}).writes).toEqual([]);
  });

  it.each([4, 33, NaN, '21' as unknown as number])('rejects %p', (comfort) => {
    const plan = planPresetWrites({ comfort }, state, {});
    expect(plan.writes).toEqual([]);
    expect(plan.problem).toMatch(/Comfort must be/);
  });

  it('rejects presets out of order, counting the hub values of unset ones', () => {
    expect(planPresetWrites({ eco: 22 }, state, {}).problem).toMatch(/Reduced <= Eco <= Comfort/);
    expect(planPresetWrites({ eco: 22, comfort: 23 }, state, {}).problem).toBeUndefined();
  });
});

describe('applying preset temperatures from the platform', () => {
  const body = [
    '0;1;device_sn:TEST;device_hard_version:4.0',
    '121;1;name:Kitchen;enable:121;t_lo:17.00;t_norm:19.00;t_hi:21.00',
  ].join('\r');

  function setup(presetTemperatures: unknown[], context: Record<string, unknown> = {}) {
    const log = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
    const api = { hap: { Service: {}, Characteristic: {} }, on: jest.fn(), updatePlatformAccessories: jest.fn() };
    const platform = new WundaSmartPlatform(
      log as never,
      { platform: 'WundaSmart', host: 'hub.invalid', username: 'u', password: 'p', presetTemperatures } as never,
      api as never,
    );
    const accessory = { context: { deviceUniqueId: 'wunda.TEST.121', ...context } as Record<string, unknown> };
    platform.cachedAccessories.push(accessory as never);
    const internals = platform as unknown as { syncAccessories: () => void };
    internals.syncAccessories = () => undefined;
    jest.spyOn(platform.client, 'getDevices').mockImplementation(async () => parseSyncValues(body));
    const setRegister = jest.spyOn(platform.client, 'setRegister').mockResolvedValue(true);
    return { platform, accessory, setRegister, log };
  }

  it('writes once, remembers it, and does not repeat on later polls', async () => {
    const { platform, accessory, setRegister } = setup([{ room: ' kitchen', comfort: 22 }]);
    await platform.refresh();
    await platform.refresh();
    expect(setRegister.mock.calls).toEqual([[121, 't_hi', '22.0']]);
    expect(accessory.context.appliedPresets).toEqual({ t_hi: 22 });
  });

  it('does not write twice when refreshes overlap', async () => {
    const { platform, setRegister } = setup([{ room: 'Kitchen', comfort: 22 }]);
    await Promise.all([platform.refresh(), platform.refresh()]);
    expect(setRegister).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite the hub after a restart with unchanged config', async () => {
    const { platform, setRegister } = setup([{ room: 'Kitchen', comfort: 22 }], { appliedPresets: { t_hi: 22 } });
    await platform.refresh();
    expect(setRegister).not.toHaveBeenCalled();
  });

  it('retries a failed write on later polls, then gives up', async () => {
    const { platform, accessory, setRegister } = setup([{ room: 'Kitchen', comfort: 22 }]);
    setRegister.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) {
      await platform.refresh();
    }
    expect(setRegister).toHaveBeenCalledTimes(3);
    expect(accessory.context.appliedPresets).toEqual({});
  });

  it('warns about unknown rooms', async () => {
    const { platform, setRegister, log } = setup([{ room: 'Shed', comfort: 22 }]);
    await platform.refresh();
    expect(setRegister).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Shed'));
  });
});
