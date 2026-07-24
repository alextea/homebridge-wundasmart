# homebridge-wundasmart

Homebridge plugin that brings a [WundaSmart](https://wundasmart.com) heating
system into Apple HomeKit, talking to the Hub Switch directly over your local
network. No cloud account, no internet round-trip.

> **Status: parser verified against a live hub.** The syncvalues parser and
> state mapping have been validated against a real WundaSmart Hub Switch
> (HW v4, firmware 1.1.2.0) using a captured response, included as a test
> fixture. The write commands are transcribed from official-app traffic but
> have not yet been replayed from the plugin itself.

## Features

- Each configured room appears as a HomeKit **Thermostat** (Off / Heat / Auto)
- Room temperature and humidity from the paired thermostat, with fallback to
  averaging TRV readings for rooms without one
- Hot water exposed as a **Switch** with a configurable boost duration
- Battery level and low-battery warnings for battery-powered devices
- Rooms can be excluded by name

## Requirements

- Node.js 20 or 22
- Homebridge v1.8+ or v2
- A WundaSmart Hub Switch reachable on your LAN

## Installation

```bash
npm install -g homebridge-wundasmart
```

Or install from source:

```bash
git clone <your-repo-url>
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
   result is `username:password`.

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
| `excludeRooms` | `[]` | Room names to skip |

## How modes map

HomeKit's thermostat model does not match WundaSmart's exactly. The mapping:

| HomeKit | WundaSmart |
|---|---|
| **Off** | Set point forced to 0 |
| **Heat** | Manual override held at the room's comfort preset (`t_hi`) |
| **Auto** | Room follows its own schedule |

Cooling is not offered, since this is a heating-only system.

## Development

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
- [ ] Verify against a HW v2 hub
- [ ] Decode the binary `getarch.cgi` history format
- [ ] Per-TRV accessories for rooms with multiple valves
- [ ] Preset temperature editing via `setregister.cgi`
- [ ] Away / holiday mode, if a command can be identified

## Credits

The local API was documented by the Home Assistant integration
[tonyroberts/hawundasmart](https://github.com/tonyroberts/hawundasmart) (MIT).
This plugin reimplements that understanding in TypeScript for Homebridge.

## Disclaimer

This uses an undocumented API and is not affiliated with or endorsed by
WundaSmart. Firmware updates may break it. The hub speaks unencrypted HTTP —
keep it on your LAN and never expose it to the internet.

## License

MIT
