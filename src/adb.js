import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CANDIDATE_ADB_PATHS = [
  process.env.ADB_PATH,
  '/opt/homebrew/bin/adb',
  '/usr/local/bin/adb',
  join(homedir(), 'Library/Android/sdk/platform-tools/adb'),
  'adb',
].filter(Boolean);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let cachedAdbPath = null;
const inflightCaptures = new Map();

export function resolveAdbPath() {
  if (cachedAdbPath) return cachedAdbPath;
  for (const candidate of CANDIDATE_ADB_PATHS) {
    if (candidate === 'adb' || existsSync(candidate)) {
      cachedAdbPath = candidate;
      return candidate;
    }
  }
  return 'adb';
}

function runAdb(args, { encoding = 'utf8', timeout = 10000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  const adbPath = resolveAdbPath();
  return new Promise((resolve, reject) => {
    execFile(
      adbPath,
      args,
      { encoding, timeout, maxBuffer },
      (error, stdout, stderr) => {
        if (error) {
          if (error.code === 'ENOENT') {
            cachedAdbPath = null;
            const notFoundErr = new Error('ADB_NOT_FOUND');
            notFoundErr.code = 'ADB_NOT_FOUND';
            return reject(notFoundErr);
          }
          const msg = (stderr ? stderr.toString('utf8') : error.message).trim();
          const wrapped = new Error(msg || error.message);
          wrapped.code = error.code;
          return reject(wrapped);
        }
        resolve(stdout);
      }
    );
  });
}

function withSerial(serial, args) {
  return serial ? ['-s', serial, ...args] : args;
}

export async function checkAdbAvailable() {
  try {
    const out = await runAdb(['version'], { timeout: 3000 });
    const firstLine = out.split('\n')[0]?.trim() || 'adb installed';
    return { available: true, path: resolveAdbPath(), version: firstLine };
  } catch (err) {
    return {
      available: false,
      path: null,
      error: err.code === 'ADB_NOT_FOUND' ? 'adb not found in PATH or Homebrew' : err.message,
    };
  }
}

export async function listDevices() {
  const out = await runAdb(['devices', '-l'], { timeout: 5000 });
  const lines = out.split('\n').slice(1);
  const devices = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1] || 'unknown';
    const meta = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) {
        meta[token.slice(0, idx)] = token.slice(idx + 1);
      }
    }
    devices.push({
      serial,
      state,
      model: (meta.model || serial).replace(/_/g, ' '),
      product: meta.product || '',
      connection: serial.includes(':') ? 'wifi' : 'usb',
    });
  }
  return devices;
}

export function parsePngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

export async function captureScreen(serial) {
  const key = serial || '__default__';
  if (inflightCaptures.has(key)) {
    return inflightCaptures.get(key);
  }

  const task = (async () => {
    const buffer = await runAdb(withSerial(serial, ['exec-out', 'screencap', '-p']), {
      encoding: 'buffer',
      timeout: 12000,
      maxBuffer: 40 * 1024 * 1024,
    });

    const dims = parsePngDimensions(buffer);
    if (!dims) {
      throw new Error('Invalid PNG output from screencap. Make sure the device is unlocked and authorized.');
    }

    const etag = `"${createHash('sha1').update(buffer).digest('hex')}"`;
    return {
      buffer,
      width: dims.width,
      height: dims.height,
      etag,
      capturedAt: Date.now(),
    };
  })();

  inflightCaptures.set(key, task);
  try {
    return await task;
  } finally {
    inflightCaptures.delete(key);
  }
}

export async function tap(serial, x, y) {
  const rx = Math.max(0, Math.round(Number(x)));
  const ry = Math.max(0, Math.round(Number(y)));
  await runAdb(withSerial(serial, ['shell', 'input', 'tap', String(rx), String(ry)]), {
    timeout: 5000,
  });
}

export async function swipe(serial, x1, y1, x2, y2, durationMs = 220) {
  const args = [
    'shell',
    'input',
    'swipe',
    String(Math.max(0, Math.round(Number(x1)))),
    String(Math.max(0, Math.round(Number(y1)))),
    String(Math.max(0, Math.round(Number(x2)))),
    String(Math.max(0, Math.round(Number(y2)))),
    String(Math.min(2000, Math.max(50, Math.round(Number(durationMs))))),
  ];
  await runAdb(withSerial(serial, args), { timeout: 6000 });
}

export async function keyevent(serial, keycode) {
  const code = String(keycode).trim();
  if (!/^[A-Z0-9_]+$/.test(code)) {
    throw new Error(`Invalid keycode: ${keycode}`);
  }
  await runAdb(withSerial(serial, ['shell', 'input', 'keyevent', code]), { timeout: 5000 });
}

export async function inputText(serial, text) {
  if (typeof text !== 'string' || text.length === 0) return;
  // Escape shell metacharacters and encode spaces as %s for Android `input text`
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/([&|;<>()$`"'*?[\]#~=%])/g, '\\$1')
    .replace(/ /g, '%s');

  await runAdb(withSerial(serial, ['shell', 'input', 'text', escaped]), { timeout: 8000 });
}

function normalizeHostPort(raw) {
  return String(raw || '')
    .trim()
    .replace(/：/g, ':')
    .replace(/。/g, '.')
    .replace(/\s+/g, '');
}

export async function getDeviceIp(serial) {
  // Prefer wlan0 directly so an active VPN (tun0) does not return a virtual IP
  try {
    const wlanOut = await runAdb(
      withSerial(serial, ['shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0']),
      { timeout: 4000 }
    );
    const wlanMatch = wlanOut.match(/inet\s+(\d+\.\d+\.\d+\.\d+)\//);
    if (wlanMatch) return wlanMatch[1];
  } catch {
    // Fall back to ip route below
  }

  try {
    const out = await runAdb(withSerial(serial, ['shell', 'ip', 'route']), { timeout: 4000 });
    const wlanRoute = out.match(/dev\s+wlan\d+.*?src\s+(\d+\.\d+\.\d+\.\d+)/);
    if (wlanRoute) return wlanRoute[1];
    const match = out.match(/src\s+(\d+\.\d+\.\d+\.\d+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export async function enableTcpIp(serial, port = 5555) {
  const safePort = Math.max(1024, Math.min(65535, Math.round(Number(port) || 5555)));
  const ip = await getDeviceIp(serial);
  const out = await runAdb(withSerial(serial, ['tcpip', String(safePort)]), { timeout: 6000 });
  return { output: out.trim(), ip, port: safePort };
}

export async function pairWifi(address, pairingCode) {
  const trimmedAddr = normalizeHostPort(address);
  const trimmedCode = String(pairingCode || '').trim().replace(/\s+/g, '');
  if (!/^[a-zA-Z0-9.-]+:\d{1,5}$/.test(trimmedAddr)) {
    throw new Error('Invalid pairing address. Expected format like 192.168.1.50:37123');
  }
  if (!/^\d{4,10}$/.test(trimmedCode)) {
    throw new Error('Invalid pairing code. Enter the 6-digit code shown on your BOOX.');
  }
  const out = (await runAdb(['pair', trimmedAddr, trimmedCode], { timeout: 15000 })).trim();
  if (/failed|error|unable|refused|timed out/i.test(out)) {
    throw new Error(out);
  }
  return { target: trimmedAddr, output: out };
}

export async function connectWifi(address) {
  const trimmed = normalizeHostPort(address);
  if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(trimmed)) {
    throw new Error('Invalid address. Expected format like 192.168.1.50:5555');
  }
  const target = trimmed.includes(':') ? trimmed : `${trimmed}:5555`;
  const out = (await runAdb(['connect', target], { timeout: 10000 })).trim();
  if (/failed|cannot|unable|refused|timed out/i.test(out)) {
    throw new Error(out);
  }
  return { target, output: out };
}

export async function disconnectWifi(address) {
  const args = address ? ['disconnect', String(address).trim()] : ['disconnect'];
  const out = await runAdb(args, { timeout: 5000 });
  return { output: out.trim() };
}
