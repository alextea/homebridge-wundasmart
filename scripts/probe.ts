/**
 * Debug CLI: hits a live WundaSmart hub and pretty-prints every discovered
 * device with its raw state fields, using the same parser the plugin does.
 *
 * Usage:
 *   npm run probe -- --host=192.168.1.50 --username=admin --password=secret
 *
 * Credentials can also come from the environment (or a gitignored .env file
 * in the repo root): WUNDA_HOST, WUNDA_USERNAME, WUNDA_PASSWORD, WUNDA_TIMEOUT.
 *
 * Pass --raw to print the unparsed syncvalues.cgi body instead (e.g. for
 * capturing a new test fixture).
 */
import * as fs from 'fs';
import * as path from 'path';
import { WundaApi, WundaDevice } from '../src/wundaApi';

loadDotEnvFile();

interface ProbeConfig {
  host: string;
  username: string;
  password: string;
  timeoutMs?: number;
}

function loadDotEnvFile(): void {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const idx = trimmed.indexOf('=');
    if (idx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) {
      continue;
    }
    const eq = raw.indexOf('=');
    if (eq === -1) {
      args[raw.slice(2)] = 'true';
    } else {
      args[raw.slice(2, eq)] = raw.slice(eq + 1);
    }
  }
  return args;
}

function readConfig(): ProbeConfig {
  const args = parseArgs(process.argv.slice(2));
  const host = args.host ?? process.env.WUNDA_HOST;
  const username = args.username ?? process.env.WUNDA_USERNAME;
  const password = args.password ?? process.env.WUNDA_PASSWORD;
  const timeoutArg = args.timeout ?? process.env.WUNDA_TIMEOUT;

  if (!host || !username || !password) {
    console.error(
      'Usage: npm run probe -- --host=<ip> --username=<user> --password=<pass>\n' +
        'Or set WUNDA_HOST / WUNDA_USERNAME / WUNDA_PASSWORD (env or a .env file).',
    );
    process.exit(1);
  }

  return { host, username, password, timeoutMs: timeoutArg ? Number(timeoutArg) : undefined };
}

function formatState(state: Record<string, string>, indent = '    '): string {
  const keys = Object.keys(state).sort();
  if (keys.length === 0) {
    return `${indent}(no fields)`;
  }
  const width = Math.max(...keys.map((key) => key.length));
  return keys.map((key) => `${indent}${key.padEnd(width)} = ${state[key]}`).join('\n');
}

function printDevice(device: WundaDevice): void {
  const label = device.name ? ` "${device.name}"` : '';
  console.log(`[${device.deviceId}] ${device.deviceType}${label}`);
  console.log(formatState(device.state));
  if (device.deviceType === 'ROOM' && device.sensorState && Object.keys(device.sensorState).length > 0) {
    console.log('  sensor:');
    console.log(formatState(device.sensorState, '      '));
  }
  console.log('');
}

async function main(): Promise<void> {
  const config = readConfig();
  const api = new WundaApi({
    host: config.host,
    username: config.username,
    password: config.password,
    timeoutMs: config.timeoutMs,
    log: (message) => console.error(`[wunda] ${message}`),
  });

  if (parseArgs(process.argv.slice(2)).raw) {
    console.log(await api.getRawSyncValues());
    return;
  }

  console.log(`Probing ${config.host} ...\n`);
  const snapshot = await api.getDevices();

  console.log(
    `Hub serial ${snapshot.hubSerial}, hardware v${snapshot.hwVersion}, ` +
      `${snapshot.devices.size} device(s) discovered\n`,
  );

  for (const id of [...snapshot.devices.keys()].sort((a, b) => a - b)) {
    printDevice(snapshot.devices.get(id)!);
  }
}

main().catch((error) => {
  console.error('Probe failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
