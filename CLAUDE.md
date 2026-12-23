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
  presetTemperatures.ts    Decides which configured preset temps to write (pure)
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

One device per record. Each record is `field:value;field:value;...` with
URL-encoded values. The first two semicolon-separated fields are **positional**:

- `rawFields[0]` = device id
- `rawFields[1]` = last-update unix timestamp, or `0` for an unused slot

**Records are separated by a BARE CARRIAGE RETURN (`\r`, 0x0D) with no line
feed.** Splitting on `\n` returns one giant record and silently parses
nothing. Verified against a live HW v4 hub. See `test/fixtures/`.

Device type is inferred from the id range, which varies by hub hardware
version (`device_hard_version`). See `DEVICE_ID_RANGES` in `wundaApi.ts`.

Rooms and their paired sensor sit at a fixed offset:
`sensorId = roomId - minRoomId + minSensorId`. Confirmed on HW v4: room 121
(Kitchen) pairs with sensor 1.

Rooms that were never configured report `enable=255` and are skipped. Note
that a configured room reports `enable` equal to its own device id, **not**
`1`, so never test `enable === '1'`.

**HW v2 differences**, seen in a real capture (`test/fixtures/syncvalues-hw2.txt`,
fw 1.0.5.40): `enable` numbers rooms from `0` instead of matching the device id
(so `0` means configured; only `255` means unused), and the capture's records
end in CRLF. Commands haven't been tried on v2.

### Commands

```
Set target temp:     cmd=1&roomid=<id>&temp=<C>&locktt=<0|1>&time=0
Resume schedule:     cmd=1&roomid=<id>&prog&locktt=0&time=0
Turn room off:       cmd=1&roomid=<id>&temp=0.0&locktt=1&time=0
Hot water boost:     cmd=3&hw_boost_time=<seconds>
Hot water off:       cmd=3&hw_off_time=<seconds>
```

`locktt` controls override lifetime:

- `1` indefinite hold, cleared only by a manual change. This is what the
  official app sends for Off/Heat. Sets `temp_pre` bit `0x01` and clears the
  next-scheduled-change fields (`ntemp`/`ntime`).
- `0` hold until the next scheduled set point change, then it clears itself.
  Sets `temp_pre` bit `0x10` instead of `0x01`, and leaves `ntemp`/`ntime`
  intact so the hub still knows when to revert. Confirmed live: holding a
  room at its Eco preset (`t_norm`) with `locktt=0` produced `temp_pre=16`
  (`0x10` alone), and the official app itself labelled it "will change at the
  next schedule change".

**Resuming the schedule uses the bare `prog` flag.** Verified live
(2026-11-18) from all three hold types: indefinite HEAT (`temp_pre=17`),
indefinite OFF (`temp_pre=21`), and schedule-bounded (`temp_pre=16`). Each
time `temp_pre` drops to `0` (or `0x20` alone if there's heating demand) and the
room immediately takes its current scheduled set point.

**Never use `temp=-1.0&pre=0` to resume.** It was previously documented here
as verified, but that was only ever checked while the schedule's current slot
was itself "off", where the two look identical. From any hold it actually
leaves the room OFF (`temp=0`, `temp_pre=20` = 0x04|0x10) under a
schedule-bounded hold that skips any following "off" slots. So the room stays
cold until the next *non-zero* schedule change, often the next morning. This
broke the Away switch, every preset switch's OFF, and thermostat AUTO.

Holding a room at exactly its current scheduled temperature with `locktt=0`
also clears the override entirely (`temp_pre=0`). The hub doesn't keep a
"hold" that matches the schedule.

`cmd.cgi` replies with a JSON room summary reflecting post-command state,
which can be used instead of an immediate re-poll:

```json
{"rooms":[{"i":121,"n":"Kitchen","t":25.6,"h":49.9,"sp":19.0,
           "tp":17,"off":0,"nsp":-1.0,"nt":0,"err":0}]}
```

`i` id, `n` name, `t` temp, `h` humidity, `sp` set point, `tp` temp_pre,
`off` off flag, `nsp` next set point (-1 = none), `nt` next change epoch,
`err` error code.

### Preset temperatures

```
/setregister.cgi?<roomId>@<t_lo|t_norm|t_hi>=<C>
```

Confirmed live (2026-12-23, `t_lo` on one room): replies `status="ok"`, and
unlike `cmd.cgi` writes, `syncvalues.cgi` shows the new value straight away.
The room's set point and `temp_pre` didn't change (it wasn't at that preset).

`presetTemperatures` in the config is written only when a value differs from
the one last applied (kept in the room accessory's `context.appliedPresets`),
so it never fights changes made in the WundaSmart app. Keep it that way.

### Holiday mode

```
/setregister.cgi?device=0&holiday_en=<0|1|2>
/setregister.cgi?device=0&holiday_start=<epoch>
/setregister.cgi?device=0&holiday_stop=<epoch>
```

Captured from the official app, then confirmed live (2026-12-23). `holiday_en`:
`0` off, `1` on with hot water active, `2` on with hot water inactive. It stays
set before a holiday starts and after it ends, so it doesn't mean one is running.

- About 14 s after the start time, hub `mode_state` goes from `1` to `3`
  (`holiday_en=2`) or `4` (`holiday_en=1`), and every room's `temp_pre` goes to `16`. Both revert about 13 s after the stop time.
- Rooms keep reporting their old set point (`temp`), but heating is off apart
  from antifreeze (`temp_no_frost`, per the app). Confirmed live: a room calling
  for heat (`heat=7`, 20.84 C against a 21 C set point) went to `heat=4` within
  10 s of the holiday starting, with its temperature reading unchanged.
- Ending a running holiday early (all three registers to `0`, then `prog` to each
  room) puts rooms back on schedule within a second or so.
- The plugin shows holiday rooms as held off: see `isHolidayActive` and `showHolidayRoomsAsOff`.
- Turning Away off ends a *running* holiday only. It must not cancel one booked
  for later, as arrival automations turn Away off routinely.

### Important state fields

`temp_pre` (room) is a bitmask:

| Bit | Meaning |
|---|---|
| 0x01 | Set by an indefinite override (`locktt=1`) |
| 0x04 | Set point is "off" |
| 0x10 | Set by a schedule-bounded override (`locktt=0`) |
| 0x20 | Heating demand |
| 0x80 | Adaptive start active |

**To derive HomeKit's target mode: an override is active whenever *either*
0x01 or 0x10 is set - not just 0x01.** Confirmed against a live hub across all
four combinations (cycling Auto -> Heat -> Off via `locktt=1`, plus an Eco
hold via `locktt=0`), cross-checking the official WundaSmart app's own
displayed mode each time:

| State | `temp_pre` | 0x01 | 0x04 | 0x10 | Mode |
|---|---|---|---|---|---|
| Idle, following schedule | `4` | | X | | AUTO |
| Indefinite HEAT hold (`locktt=1`) | `17` | X | | X | HEAT |
| Indefinite OFF hold (`locktt=1`) | `5` | X | X | | OFF |
| Schedule-bounded hold, e.g. Eco (`locktt=0`) | `16` | | | X | HEAT |

So: no `0x01` and no `0x10` -> AUTO (0x04 alone just means the schedule
currently wants 0 - it doesn't imply an override). With an override active
(`0x01` or `0x10`), `0x04` set -> OFF, otherwise -> HEAT. A schedule-bounded
hold at a nonzero temperature (any of the three presets) still reads as HEAT
in HomeKit, since HomeKit has no fourth mode for "manually held until the
next schedule change" - `0x01` vs `0x10` only matters for *how long* the hold
lasts, not what HomeKit shows. See `decodeTargetMode` in `wundaApi.ts`, which
is the pure, unit-tested implementation of this table; `thermostatAccessory.ts`
must not reimplement this bit logic inline.

`heat` (room) is a bitmask:

| Bit | Meaning |
|---|---|
| 0x01 | Heat being delivered |
| 0x02 | Heating demand |
| 0x04 | Always set, meaning unknown |

Hot water lives on the hub device: `hw_mode_state` (1 = on),
`hw_boost_state` (non-zero = override active).

### Field reference (verified, HW v4 / firmware 1.1.2.0)

**Room** (ids 121-150): `name`, `temp` (current set point, `0` = off),
`t_lo` / `t_norm` / `t_hi` (reduced / eco / comfort presets), `temp_pre`,
`heat`, `ntemp` + `ntime` (next scheduled set point and its epoch), `prg`,
`lock`, `enable`, `tmax`, `zone`, `tbl` (weekly schedule bitmap), `alarm`.

**Sensor** (ids 1-30): `t` (model, e.g. `BT6`), `v` (firmware), `temp`, `rh`,
`bat`, `sig`, `s` (status), `alarm`. Rooms have no humidity or battery of
their own; both come from the paired sensor.

**Hub** (id 0): `device_sn`, `device_name`, `device_soft_version`,
`device_hard_version`, `hw_mode_state`, `hw_boost_state`, `hw_sp`,
`hw_app_cfg`, `dhw_en`, `holiday_en` / `holiday_start` / `holiday_stop`,
`temp_no_frost`, `mode`, `mode_state`, plus a large block of OpenTherm
(`ot_*`) fields.

Hot water detection: `hw_mode_state` exists on every hub whether or not a
hot water circuit is wired up, so it cannot be used for detection. Use
`hw_app_cfg === '1'` or `dhw_en === '1'`.

## Other endpoints (not currently used)

- `GET /config/hardware.xml` — ~100KB static catalogue of device types with
  localised display names. Useful for friendly model names; changes rarely.
- `GET /getarch.cgi?room=<n>&begin=<epoch>&end=<epoch>` — historical archive.
  Returns **binary** packed records, not text. Not yet decoded.

The official app also sends a `Hub-Token` header containing a millisecond
epoch. Purpose unconfirmed, most likely a cache-buster. We mirror it.

## HomeKit mapping decisions

- Heating only. `TargetHeatingCoolingState` is restricted to OFF / HEAT / AUTO.
  Never add COOL.
- HEAT means "hold the comfort preset (`t_hi`)", AUTO means "follow schedule".
- WundaSmart reports a set point of `0` for an off room. HomeKit rejects that,
  so `getTargetTemperature` clamps to `MIN_TEMP`.
- Hot water is a Switch because HomeKit has no water-heater service.
- Away, Comfort, Eco, and Reduced are also Switches, for the same reason (no
  HomeKit vacation/preset concept). Comfort/Eco/Reduced each hold every
  configured room at one preset temperature (`t_hi`/`t_norm`/`t_lo`) when on,
  and return them all to schedule when off - a plugin-level convenience built
  from already-verified per-room commands (`setRoomTemperature`/
  `setRoomToProgram`), not the hub's own native holiday mode (see "Holiday
  mode" above). Away turns every configured room off entirely
  (`presetField: 'off'`) rather than holding a preset, relying on the hub's
  own antifreeze protection (`temp_no_frost`) instead - this reuses the exact
  same command and `temp_pre` bit pattern as manually turning a room OFF via
  HomeKit (`temp_pre=5`, confirmed live), so no new bit-decode uncertainty.
  Away uses an indefinite hold (`locktt=1`); Comfort/Eco/Reduced hold only
  until the next schedule change (`locktt=0`) - see the `hold` field on
  `PresetSwitchDefinition`. Each switch's `isOn()` is derived from current
  room state, not stored, so it stays accurate if a room changes some other
  way - and correctly flips other preset switches off when one is turned on.
  For Comfort/Eco/Reduced it must **not** require an override to be active:
  a `locktt=0` hold at the currently scheduled temperature is dropped by the
  hub (`temp_pre` back to AUTO), which made Comfort bounce straight back off
  whenever the schedule was already at comfort. See `roomIsAtPreset` in
  `wundaApi.ts` and `presetSwitchAccessory.ts`.

## Conventions

- TypeScript strict mode. Keep it compiling with zero errors.
- All hub values arrive as strings; parse via `toInt` / `toFloat`, never
  trust a field to exist.
- Log at `info` for user actions, `debug` for polling detail, `warn` for
  recoverable failures. Never log the password.
- Writes should pass the cmd.cgi reply to `platform.applyCommandResponse()`
  and then call `platform.refresh()`, so HomeKit reflects actual hub state
  rather than the optimistic value. The reply's room state outranks a
  disagreeing poll for up to 60 s (dropped as soon as a poll agrees), so a
  re-poll that hasn't caught up can't snap the thermostat dial back to its
  old set point. **Confirmed live (2026-12-17): `syncvalues.cgi` lags
  `cmd.cgi`.** Setting Downstairs to 11.5 C, the cmd reply said
  `sp=11.5, tp=17` immediately, but syncvalues still read `temp=19.00,
  temp_pre=0` and only updated ~19 s later. A debug line ("hub not yet
  reporting the last command's result") is logged whenever this happens.
- The Home app may send HEAT and a TargetTemperature together. HEAT must not
  replace a user-chosen temperature with `t_hi`: it is a no-op when already
  in HEAT, and defers to a temperature write arriving alongside it.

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
