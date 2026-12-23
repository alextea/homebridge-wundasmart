# homebridge-wundasmart

Homebridge plugin that brings a [WundaSmart](https://wundasmart.com) heating
system into Apple HomeKit, talking to the Hub Switch directly over your local
network. No cloud account, no internet round-trip.

> **Status: verified end-to-end against a live hub.** The syncvalues parser,
> state mapping, and read/write commands have all been exercised against a
> real WundaSmart Hub Switch (HW v4, firmware 1.1.2.0) running inside real
> Homebridge, cross-checked against the official WundaSmart app.

## Features

- Each configured room appears as a HomeKit **Thermostat** (Off / Heat / Auto)
- Room temperature and humidity from the paired thermostat, with fallback to
  averaging TRV readings for rooms without one
- Hot water exposed as a **Switch** with a configurable boost duration
- An **Away** switch that turns every configured room off indefinitely
  (relying on the hub's own antifreeze protection), and returns them to
  schedule when turned off - handy for a HomeKit automation on "last person
  leaves" / "first person arrives"
- **Comfort**, **Eco**, and **Reduced** switches that hold every configured
  room at that WundaSmart preset until the next scheduled change
- Comfort, Eco and Reduced temperatures can be changed per room from the plugin
  settings
- Battery level and low-battery warnings for battery-powered devices
- Rooms can be excluded by name

## Requirements

- Node.js 20, 22, 24, or 26
- Homebridge v1.8+ or v2
- A WundaSmart Hub Switch reachable on your LAN

## Installation

Search for "WundaSmart" on the Plugins page of the Homebridge UI, or install
from the command line:

```bash
npm install -g homebridge-wundasmart
```

To install from source instead:

```bash
git clone https://github.com/alextea/homebridge-wundasmart.git
cd homebridge-wundasmart
npm install
npm run build
npm link
```

## Finding your hub credentials

The hub uses HTTP Basic Auth on your local network, with a username and
password separate from your WundaSmart cloud account. You need to capture them
from the app's traffic:

1. Install an HTTP traffic capture tool on the device you used to set up the
   hub. On iPhone, an app that installs a local VPN and logs HTTP works well.
   On a computer, use [mitmproxy](https://mitmproxy.org) or Proxyman.
2. Start capturing.
3. Open the WundaSmart app and change a room temperature — something that
   forces a request to the hub.
4. Wait a minute or two. The app does not always send traffic immediately.
5. Find a request from your device to the hub's IP address.
6. Copy the `Authorization: Basic ...` header value and base64-decode it. The
   result is `username:password`. The WundaSmart app sends all commands as
   the `root` user, so the username should be `root` - you're really just
   after the password.

## Configuration

Use the Homebridge UI, or add this to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "WundaSmart",
      "name": "WundaSmart",
      "host": "192.168.1.50",
      "username": "your-hub-username",
      "password": "your-hub-password",
      "pollInterval": 60,
      "hotWaterBoostMinutes": 60,
      "exposeBatteries": true,
      "exposeAway": true,
      "exposePresetSwitches": true,
      "excludeRooms": []
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `host` | — | Hub IP address or hostname (required) |
| `username` | — | Hub Basic Auth username (required) |
| `password` | — | Hub Basic Auth password (required) |
| `pollInterval` | `60` | Seconds between state reads |
| `requestTimeout` | `5000` | Per-request timeout in ms |
| `exposeHotWater` | auto | Expose hot water as a switch. Auto-detected from the hub when unset |
| `hotWaterBoostMinutes` | `60` | How long a hot water "on" lasts |
| `exposeBatteries` | `true` | Expose battery level characteristics |
| `exposeAway` | `true` | Expose the Away switch |
| `exposePresetSwitches` | `true` | Expose the Comfort/Eco/Reduced switches |
| `excludeRooms` | `[]` | Room names to skip (also skipped by Away and the preset switches) |
| `presetTemperatures` | `[]` | Preset temperatures to set per room, see [below](#changing-preset-temperatures) |

## How modes map

HomeKit's thermostat model does not match WundaSmart's exactly. The mapping:

| HomeKit | WundaSmart |
|---|---|
| **Off** | Set point forced to 0 |
| **Heat** | Manual override held at the room's comfort preset (`t_hi`) |
| **Auto** | Room follows its own schedule |

Cooling is not offered, since this is a heating-only system.

## Preset switches (Away, Comfort, Eco, Reduced)

HomeKit has no concept matching a whole-house preset override, so each one is
exposed as a Switch (like Hot Water):

| Switch | Holds every room at | Clears |
|---|---|---|
| **Away** | Off entirely (hub's own antifreeze protection takes over) | Only on a manual change (indefinite) |
| **Comfort** | Comfort preset (`t_hi`) | Automatically, at the next scheduled change |
| **Eco** | Eco preset (`t_norm`) | Automatically, at the next scheduled change |
| **Reduced** | Reduced preset (`t_lo`) | Automatically, at the next scheduled change |

Turning one on applies that to every configured room; turning it off returns
them all to their own schedule right away (it doesn't wait for the automatic
clear).

Each switch's displayed state is derived from live hub state, not stored: it
reads "on" only while every room actually matches, so it stays accurate if
you change a room some other way, and turning on one preset switch correctly
turns any other one off on the next poll.

### Holiday mode

If you set a holiday in the WundaSmart app, HomeKit shows every room as Off and
**Away** as on while it's running. Turning Away off ends the holiday early and
returns the rooms to their schedule. A holiday booked for later isn't affected.

Turning Away on doesn't use the hub's holiday mode: it turns each room off until
you turn Away off again. To set an end date, use the WundaSmart app.

## Changing preset temperatures

The Home app has no control for a room's preset temperatures, so they're set in
the plugin settings instead. Add an entry for each room you want to change:

```json
"presetTemperatures": [
  { "room": "Kitchen", "comfort": 21, "eco": 19, "reduced": 17 },
  { "room": "Upstairs", "comfort": 20.5 }
]
```

Presets you leave out aren't touched. Changes take effect when Homebridge
restarts. Each value is written to the hub once, when you change it here, so a
preset you later change in the WundaSmart app stays changed. Values must run
Reduced ≤ Eco ≤ Comfort.

The hub's schedule uses these presets too, so changing one changes the
temperature the schedule heats to.

## Development

Developing the plugin needs Node.js 22.20 or later, as Homebridge 2 does. Running
it still works on the versions listed under [Requirements](#requirements).

```bash
npm run build     # compile TypeScript to dist/
npm run watch     # rebuild and run Homebridge in debug mode
npm run lint
npm test          # run the Jest unit tests
npm run probe     # dump every device's raw state fields from a live hub
```

`npm run probe` reads hub credentials from `--host`/`--username`/`--password`
flags, environment variables, or a gitignored `.env` file (copy
`.env.example`). Pass `--raw` to dump the unparsed `syncvalues.cgi` body
instead, e.g. for capturing a new test fixture.

`npm run watch` runs Homebridge against a **repo-local** storage directory
(`.homebridge/`, gitignored) rather than your real `~/.homebridge`, so it
never touches your actual smart home setup. First-time setup:

```bash
cp config.example.json .homebridge/config.json
# then fill in the same host/username/password you put in .env
npm run watch
```

Homebridge starts in insecure pairing mode (`-I`) with debug logging (`-D`);
pair the printed PIN into the Home app to test end-to-end.

See `CLAUDE.md` for a full description of the hub's API, the state bitmasks,
and the conventions this codebase follows.

## Roadmap

- [x] Verify field names against a live HW v4 hub
- [x] Unit tests for the parser with real captured fixtures
- [x] Verify read/write commands end-to-end inside real Homebridge
- [x] Away mode (plugin-level, via an indefinite off-hold + hub antifreeze protection)
- [x] Comfort/Eco/Reduced preset switches (plugin-level, schedule-bounded holds)
- [x] Test the parser against a real HW v2 hub capture
- [ ] Verify commands against a live HW v2 hub
- [ ] Decode the binary `getarch.cgi` history format
- [ ] Per-TRV accessories for rooms with multiple valves
- [x] Preset temperature editing via `setregister.cgi`
- [x] Show and end the hub's native holiday mode

## Credits

The local API was documented by the Home Assistant integration
[tonyroberts/hawundasmart](https://github.com/tonyroberts/hawundasmart) (MIT).
This plugin reimplements that understanding in TypeScript for Homebridge.

## Disclaimer

This uses an undocumented API and is not affiliated with or endorsed by
WundaSmart. Firmware updates may break it. The hub speaks unencrypted HTTP —
keep it on your LAN and never expose it to the internet.

This was built for my own personal setup. I'll happily look at pull requests,
but I can't commit to supporting feature requests or guarantee it works on
hardware/firmware other than my own.

## License

MIT
