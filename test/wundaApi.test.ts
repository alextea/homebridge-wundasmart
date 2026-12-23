import * as fs from 'fs';
import * as path from 'path';
import {
  configuredRooms,
  decodeCurrentlyHeating,
  decodeTargetMode,
  parseSyncValues,
  roomIsAtPreset,
  roomStateFromSummary,
  sensorIdFromRoomId,
} from '../src/wundaApi';

/**
 * Builds a synthetic syncvalues.cgi body from device records, joined with a
 * bare CR (0x0D) - the real separator used by the hub. Each record is either
 * a raw string (caller controls every field) or an array of `key:value`
 * pairs preceded by the two positional fields.
 */
function buildBody(records: string[]): string {
  return records.join('\r');
}

function hubRecord(serial: string, hwVersion: string, extra = ''): string {
  return `0;1000000000;device_sn:${serial};device_hard_version:${hwVersion};${extra}`;
}

describe('parseSyncValues', () => {
  describe('HW v4 (live fixture)', () => {
    const body = fs.readFileSync(path.join(__dirname, 'fixtures/syncvalues-hw4.txt'), 'utf8');
    const snapshot = parseSyncValues(body);

    it('parses hub metadata', () => {
      expect(snapshot.hubSerial).toBe('TESTSERIAL0001');
      expect(snapshot.hwVersion).toBe(4);
      expect(snapshot.devices.get(0)?.deviceType).toBe('HUB');
    });

    it('classifies sensors and rooms by the v4 id ranges, pairing each room with its sensor', () => {
      expect(snapshot.devices.get(1)?.deviceType).toBe('SENSOR');
      expect(snapshot.devices.get(2)?.deviceType).toBe('SENSOR');
      expect(snapshot.devices.get(3)?.deviceType).toBe('SENSOR');

      const kitchen = snapshot.devices.get(121);
      expect(kitchen?.deviceType).toBe('ROOM');
      expect(kitchen?.name).toBe('Kitchen');
      expect(sensorIdFromRoomId(121, 4)).toBe(1);
      expect(kitchen?.sensorState?.temp).toBe('25.60');

      const downstairs = snapshot.devices.get(122);
      expect(downstairs?.name).toBe('Downstairs');
      expect(downstairs?.sensorState?.temp).toBe('25.80');
    });

    it('skips unused slots (last-update timestamp of 0)', () => {
      // Sensor ids 4-30 and TRV/UFH ids 31-94 are all reported with a
      // timestamp of 0 in the fixture, i.e. never configured.
      for (let id = 4; id <= 94; id++) {
        expect(snapshot.devices.has(id)).toBe(false);
      }
    });

    it('skips rooms that report enable=255 (never configured)', () => {
      for (let id = 124; id <= 150; id++) {
        expect(snapshot.devices.has(id)).toBe(false);
      }
    });

    it('does not pick up configured rooms as unused or vice versa', () => {
      expect(snapshot.devices.get(123)?.name).toBe('Upstairs');
      expect(snapshot.devices.size).toBe(7); // hub + 3 sensors + 3 rooms
    });
  });

  describe('HW v4 (second live capture, 2026-07-24)', () => {
    const body = fs.readFileSync(path.join(__dirname, 'fixtures/syncvalues-live-2026-07-24.txt'), 'utf8');
    const snapshot = parseSyncValues(body);

    it('parses cleanly with the expected device counts', () => {
      expect(snapshot.hwVersion).toBe(4);
      expect(snapshot.devices.size).toBe(7); // hub + 3 sensors + 3 rooms
      expect(snapshot.devices.get(0)?.deviceType).toBe('HUB');
      expect(['1', '2', '3'].map(Number).every((id) => snapshot.devices.get(id)?.deviceType === 'SENSOR')).toBe(true);
    });

    it('matches the documented temp_pre/heat bitmask for idle rooms', () => {
      // All three rooms were idle (no override, no demand) at capture time:
      // temp_pre=4 (0x04, setpoint off) and heat=4 (0x04, meaning unknown, always set).
      for (const id of [121, 122, 123]) {
        const room = snapshot.devices.get(id);
        expect(room?.state.temp_pre).toBe('4');
        expect(room?.state.heat).toBe('4');
      }
    });

    it('confirms hot water is not configured on this hub', () => {
      const hub = snapshot.devices.get(0);
      expect(hub?.state.hw_app_cfg).toBe('0');
      expect(hub?.state.dhw_en).toBe('0');
    });
  });

  describe('HW v2 (real capture, see fixtures/README.md)', () => {
    const body = fs.readFileSync(path.join(__dirname, 'fixtures/syncvalues-hw2.txt'), 'utf8');
    const snapshot = parseSyncValues(body);
    const ofType = (type: string) => [...snapshot.devices.values()].filter((d) => d.deviceType === type);

    it('parses hub metadata, with records separated by CRLF', () => {
      expect(body).toContain('\r\n');
      expect(snapshot.hubSerial).toBe('TESTSERIAL0002');
      expect(snapshot.hwVersion).toBe(2);
    });

    it('classifies every configured device by the v2 id ranges', () => {
      expect(ofType('HUB').map((d) => d.deviceId)).toEqual([0]);
      expect(ofType('SENSOR').map((d) => d.deviceId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 12]);
      expect(ofType('UFH').map((d) => d.deviceId)).toEqual([80, 81, 82, 83]);
      expect(ofType('ROOM').map((d) => d.deviceId)).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 109, 110, 111]);
      expect(ofType('TRV')).toEqual([]);
      expect(ofType('UNKNOWN')).toEqual([]);
    });

    it('keeps the first room, whose enable is 0 (v2 numbers rooms from 0, not by device id)', () => {
      expect(snapshot.devices.get(100)?.state.enable).toBe('0');
      expect(snapshot.devices.get(100)?.name).toBe('Room A');
    });

    it('pairs rooms with their sensors, and copes with a room that has none', () => {
      expect(snapshot.devices.get(100)?.sensorState).toMatchObject({ temp: '20.95', rh: '41.82' });
      expect(snapshot.devices.get(111)?.sensorState?.temp).toBe('20.82');
      expect(snapshot.devices.get(110)?.sensorState).toEqual({});
    });

    it('decodes names with accents and symbols', () => {
      expect(snapshot.devices.get(111)?.name).toBe('Café + Bar');
    });

    it('reads mode, heating and presets from room state', () => {
      const { state } = snapshot.devices.get(100)!;
      expect(state).toMatchObject({ t_lo: '19.00', t_norm: '20.00', t_hi: '21.50' });
      expect(decodeTargetMode(Number(state.temp_pre))).toBe('AUTO');
      expect(decodeCurrentlyHeating(Number(state.heat))).toBe(true);
      expect(roomIsAtPreset(state, 't_hi')).toBe(true);
      expect(decodeCurrentlyHeating(Number(snapshot.devices.get(101)?.state.heat))).toBe(false);
    });
  });

  describe('HW v2 id ranges (synthetic)', () => {
    function buildV2Body(): string {
      return buildBody([
        hubRecord('HW2SERIAL', '2.0'),
        '1;1000000001;t:BT6;temp:20.00;rh:45.00;bat:80;', // sensor (1-30)
        '31;1000000002;vtemp:19.50;room_id:0;bat:70;', // TRV (31-79)
        '80;1000000003;ufh_flow:1;', // UFH (80-84)
        '100;1000000004;name:LivingRoom;enable:100;t_hi:21.00;', // room (100-119)
        '101;0;', // unused slot
        '102;1000000005;enable:255;', // never-configured room
      ]);
    }

    const snapshot = parseSyncValues(buildV2Body());

    it('parses hub metadata for hardware v2', () => {
      expect(snapshot.hubSerial).toBe('HW2SERIAL');
      expect(snapshot.hwVersion).toBe(2);
    });

    it('classifies devices using the v2 id ranges', () => {
      expect(snapshot.devices.get(0)?.deviceType).toBe('HUB');
      expect(snapshot.devices.get(1)?.deviceType).toBe('SENSOR');
      expect(snapshot.devices.get(31)?.deviceType).toBe('TRV');
      expect(snapshot.devices.get(80)?.deviceType).toBe('UFH');

      const room = snapshot.devices.get(100);
      expect(room?.deviceType).toBe('ROOM');
      expect(room?.name).toBe('LivingRoom');
      expect(sensorIdFromRoomId(100, 2)).toBe(1);
      expect(room?.sensorState?.temp).toBe('20.00');
    });

    it('skips the unused slot', () => {
      expect(snapshot.devices.has(101)).toBe(false);
    });

    it('skips the enable=255 room', () => {
      expect(snapshot.devices.has(102)).toBe(false);
    });

    it('only contains the configured devices', () => {
      expect([...snapshot.devices.keys()].sort((a, b) => a - b)).toEqual([0, 1, 31, 80, 100]);
    });
  });

  describe('error handling', () => {
    it('throws when device_sn is missing', () => {
      const body = buildBody(['0;1000000000;device_hard_version:4.0;']);
      expect(() => parseSyncValues(body)).toThrow(/device_sn/);
    });

    it('throws when device_hard_version is missing', () => {
      const body = buildBody(['0;1000000000;device_sn:TEST;']);
      expect(() => parseSyncValues(body)).toThrow(/device_hard_version/);
    });
  });
});

describe('decodeTargetMode', () => {
  // These four temp_pre values were captured live against a real hub while
  // manually cycling one room through Auto -> Heat -> Off (locktt=1 holds)
  // and Eco (a locktt=0 hold), cross-checked against the official WundaSmart
  // app's own displayed mode each time.
  it('decodes temp_pre=4 (idle, following schedule) as AUTO - confirmed live', () => {
    expect(decodeTargetMode(4)).toBe('AUTO');
  });

  it('decodes temp_pre=17 (0x10|0x01, indefinite manual heat hold) as HEAT - confirmed live', () => {
    expect(decodeTargetMode(17)).toBe('HEAT');
  });

  it('decodes temp_pre=5 (0x04|0x01, indefinite manual off hold) as OFF - confirmed live', () => {
    // Regression test: the previous logic required MANUAL_OVERRIDE (0x10) to
    // be set alongside SETPOINT_OFF (0x04) to report OFF, but a real off-hold
    // never sets 0x10 - only 0x01|0x04 - so it silently fell through to AUTO.
    expect(decodeTargetMode(5)).toBe('OFF');
  });

  it('decodes temp_pre=16 (0x10 alone, hold-until-next-schedule-change) as HEAT - confirmed live', () => {
    // Regression test: locktt=0 sets MANUAL_OVERRIDE (0x10) instead of
    // OVERRIDE_UNTIL_NEXT (0x01). The previous logic only checked 0x01 for
    // "an override is active", so this fell through to AUTO even though the
    // Wunda app itself showed the room held at a preset "until next schedule
    // change".
    expect(decodeTargetMode(16)).toBe('HEAT');
  });

  it('treats any override (either 0x01 or 0x10) without SETPOINT_OFF as HEAT', () => {
    expect(decodeTargetMode(0x01)).toBe('HEAT');
    expect(decodeTargetMode(0x10)).toBe('HEAT');
  });

  it('treats no override bit as AUTO regardless of other bits', () => {
    expect(decodeTargetMode(0)).toBe('AUTO');
    expect(decodeTargetMode(0x04)).toBe('AUTO'); // setpoint off, but no override - e.g. schedule currently at 0
    expect(decodeTargetMode(0x20)).toBe('AUTO'); // demand bit alone
    expect(decodeTargetMode(0x80)).toBe('AUTO'); // adaptive start alone
  });
});

describe('decodeCurrentlyHeating', () => {
  it('is false for heat=4 (idle, no delivery/demand bits) - confirmed live', () => {
    expect(decodeCurrentlyHeating(4)).toBe(false);
  });

  it('is true when the delivering bit (0x01) is set', () => {
    expect(decodeCurrentlyHeating(0x01)).toBe(true);
    expect(decodeCurrentlyHeating(0x01 | 0x04)).toBe(true);
  });

  it('is false when only the demand bit (0x02) is set', () => {
    expect(decodeCurrentlyHeating(0x02)).toBe(false);
  });
});

describe('configuredRooms', () => {
  const body = fs.readFileSync(path.join(__dirname, 'fixtures/syncvalues-hw4.txt'), 'utf8');
  const snapshot = parseSyncValues(body);

  it('returns every room when nothing is excluded', () => {
    const names = configuredRooms(snapshot).map((room) => room.name).sort();
    expect(names).toEqual(['Downstairs', 'Kitchen', 'Upstairs']);
  });

  it('excludes rooms by name, case-insensitively', () => {
    const names = configuredRooms(snapshot, ['kitchen']).map((room) => room.name).sort();
    expect(names).toEqual(['Downstairs', 'Upstairs']);
  });

  it('excludes nothing when the list is empty', () => {
    expect(configuredRooms(snapshot, []).length).toBe(3);
  });
});

describe('roomIsAtPreset', () => {
  const presets = { t_lo: '17.00', t_norm: '19.00', t_hi: '21.00' };

  it('counts a room following a schedule already at comfort as at Comfort', () => {
    // Regression test: a locktt=0 hold at the current scheduled temperature
    // is dropped by the hub (temp_pre -> 0), so requiring HEAT here made the
    // Comfort switch bounce straight back off.
    expect(roomIsAtPreset({ ...presets, temp: '21.00', temp_pre: '0' }, 't_hi')).toBe(true);
    expect(roomIsAtPreset({ ...presets, temp: '21.00', temp_pre: '32' }, 't_hi')).toBe(true);
  });

  it('counts a schedule-bounded hold at the preset (temp_pre=16)', () => {
    expect(roomIsAtPreset({ ...presets, temp: '19.00', temp_pre: '16' }, 't_norm')).toBe(true);
  });

  it('rejects a room at a different set point', () => {
    expect(roomIsAtPreset({ ...presets, temp: '19.00', temp_pre: '16' }, 't_hi')).toBe(false);
  });

  it('rejects a room held off for a temperature preset', () => {
    expect(roomIsAtPreset({ ...presets, temp: '0.00', temp_pre: '5' }, 't_lo')).toBe(false);
  });

  it('only counts an explicit OFF hold for the off preset, not an off schedule slot', () => {
    expect(roomIsAtPreset({ ...presets, temp: '0.00', temp_pre: '5' }, 'off')).toBe(true);
    expect(roomIsAtPreset({ ...presets, temp: '0.00', temp_pre: '4' }, 'off')).toBe(false);
  });

  it('fails soft when fields are missing', () => {
    expect(roomIsAtPreset({ temp_pre: '16' }, 't_hi')).toBe(false);
  });
});

describe('roomStateFromSummary', () => {
  it('maps a cmd.cgi room summary onto syncvalues field names', () => {
    // Shape taken from a live cmd.cgi reply (see CLAUDE.md).
    expect(roomStateFromSummary({ i: 121, n: 'Kitchen', t: 25.6, h: 49.9, sp: 19.0, tp: 17, off: 0, nsp: -1.0, nt: 0, err: 0 }))
      .toEqual({ temp: '19.00', temp_pre: '17' });
  });

  it('omits fields the reply does not carry, so polled state is kept', () => {
    expect(roomStateFromSummary({ i: 121 })).toEqual({});
  });
});
