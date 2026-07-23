# CLAUDE.md

Project context for Claude Code. Read this before making changes.

## What this is

A Homebridge dynamic platform plugin that exposes a WundaSmart heating system
to Apple HomeKit. It talks to the WundaSmart **Hub Switch** directly over the
local network. There is no cloud dependency.

## Architecture

```
src/
  index.ts                 Homebridge entry point; registers the platform
  settings.ts              Constants, config interface, defaults
  wundaApi.ts              HTTP client + syncvalues parser (no Homebridge deps)
  platform.ts              Polling loop, accessory discovery/lifecycle
  thermostatAccessory.ts   One HomeKit Thermostat per WundaSmart room
  waterHeaterAccessory.ts  Hot water as a HomeKit Switch
```

**Key rule:** `wundaApi.ts` must stay free of Homebridge imports. It is the
pure, testable layer. All HomeKit mapping lives in the accessory files.

## The hub API (unofficial)

Plain HTTP + Basic Auth. Three endpoints, all GET:

| Endpoint | Purpose | Response |
|---|---|---|
| `/syncvalues.cgi` | Full state dump for all devices | Custom text |
| `/cmd.cgi?cmd=N&...` | Control commands | JSON |
| `/setregister.cgi?dev@reg=val` | Config registers | XML |

### syncvalues.cgi format

One device per line. Each line is `field:value;field:value;...` with
URL-encoded values. The first two semicolon-separated fields are **positional**:

- `rawFields[0]` = device id
- `rawFields[1]` = `0` means the slot is unused, skip it

Device type is inferred from the id range, which varies by hub hardware
version (`device_hard_version`). See `DEVICE_ID_RANGES` in `wundaApi.ts`.

Rooms and their paired sensor sit at a fixed offset:
`sensorId = roomId - minRoomId + minSensorId`.

Rooms that were never configured report `enable=255` and are skipped.

### Commands

```
Set target temp:     cmd=1&roomid=<id>&temp=<C>&locktt=0&time=0
Return to schedule:  cmd=1&roomid=<id>&prog&locktt=0&time=0
Turn room off:       cmd=1&roomid=<id>&temp=0&locktt=0&time=0
Hot water boost:     cmd=3&hw_boost_time=<seconds>
Hot water off:       cmd=3&hw_off_time=<seconds>
```

**Careful:** `prog` is a *bare flag* with no `=value`. The query string is
built manually in `WundaApi.sendCommand` — passing `null` as the value emits
the key alone. Do not replace this with `URLSearchParams`, which would emit
`prog=` and break the command.

### Important state fields

`temp_pre` (room) is a bitmask:

| Bit | Meaning |
|---|---|
| 0x01 | Manual override until next override |
| 0x04 | Set point is "off" |
| 0x10 | A manual override is active |
| 0x20 | Heating demand |
| 0x80 | Adaptive start active |

`heat` (room) is a bitmask:

| Bit | Meaning |
|---|---|
| 0x01 | Heat being delivered |
| 0x02 | Heating demand |
| 0x04 | Always set, meaning unknown |

Hot water lives on the hub device: `hw_mode_state` (1 = on),
`hw_boost_state` (non-zero = override active).

Other useful room fields: `temp` (set point), `t_hi` / `t_norm` / `t_lo`
(comfort / eco / reduced presets). Sensor fields: `temp`, `rh`, `bat`.
TRV fields: `vtemp`, `room_id`, `bat`.

## HomeKit mapping decisions

- Heating only. `TargetHeatingCoolingState` is restricted to OFF / HEAT / AUTO.
  Never add COOL.
- HEAT means "hold the comfort preset (`t_hi`)", AUTO means "follow schedule".
- WundaSmart reports a set point of `0` for an off room. HomeKit rejects that,
  so `getTargetTemperature` clamps to `MIN_TEMP`.
- Hot water is a Switch because HomeKit has no water-heater service.

## Conventions

- TypeScript strict mode. Keep it compiling with zero errors.
- All hub values arrive as strings; parse via `toInt` / `toFloat`, never
  trust a field to exist.
- Log at `info` for user actions, `debug` for polling detail, `warn` for
  recoverable failures. Never log the password.
- Writes should call `platform.refresh()` afterwards so HomeKit reflects
  actual hub state rather than the optimistic value.

## Commands

```bash
npm run build     # compile to dist/
npm run watch     # rebuild + run Homebridge in debug mode
npm run lint
```

To test against a real hub, run Homebridge in debug mode (`-D`) and watch the
polling output.

## Things to be careful about

- This API is undocumented and can change with firmware. Fail soft: a missing
  field should degrade one characteristic, not crash the platform.
- Do not raise the poll rate aggressively; the hub is a small embedded device.
- Never expose the hub to the internet. It is unencrypted HTTP.
- Prior art (MIT licensed) that documents this API:
  https://github.com/tonyroberts/hawundasmart
