import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureScreen,
  checkAdbAvailable,
  connectWifi,
  disconnectWifi,
  enableTcpIp,
  inputText,
  keyevent,
  listDevices,
  pairWifi,
  swipe,
  tap,
} from './adb.js';
import { attachScrcpyClient, checkScrcpyAvailable } from './scrcpy.js';
import { acceptWebSocket } from './ws.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Short-lived device cache so every tap/frame doesn't spawn an extra `adb devices` process
let deviceCache = { at: 0, devices: [] };
const DEVICE_CACHE_TTL_MS = 2500;

async function getCachedDevices(force = false) {
  if (!force && Date.now() - deviceCache.at < DEVICE_CACHE_TTL_MS) {
    return deviceCache.devices;
  }
  const devices = await listDevices();
  deviceCache = { at: Date.now(), devices };
  return devices;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 64) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function resolveTargetSerial(requestedSerial) {
  let devices = await getCachedDevices(false);
  let ready = devices.filter((d) => d.state === 'device');

  if (requestedSerial) {
    let found = ready.find((d) => d.serial === requestedSerial);
    if (!found) {
      devices = await getCachedDevices(true);
      ready = devices.filter((d) => d.state === 'device');
      found = ready.find((d) => d.serial === requestedSerial);
    }
    if (!found) {
      throw new Error(`Device "${requestedSerial}" is not connected or not authorized.`);
    }
    return found.serial;
  }

  if (ready.length === 0) {
    devices = await getCachedDevices(true);
    ready = devices.filter((d) => d.state === 'device');
  }
  if (ready.length === 0) {
    throw new Error('No authorized BOOX/Android device connected.');
  }
  return ready[0].serial;
}

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;

  try {
    if (req.method === 'GET' && pathname === '/api/status') {
      const [adb, scrcpy] = await Promise.all([checkAdbAvailable(), checkScrcpyAvailable()]);
      let devices = [];
      let error = null;
      if (adb.available) {
        try {
          devices = await getCachedDevices(true);
        } catch (err) {
          error = err.message;
        }
      }
      return sendJson(res, 200, { adb, scrcpy, devices, error });
    }

    if (req.method === 'GET' && pathname === '/api/frame') {
      const serial = await resolveTargetSerial(searchParams.get('serial'));
      const frame = await captureScreen(serial);

      if (req.headers['if-none-match'] === frame.etag) {
        res.writeHead(304, {
          ETag: frame.etag,
          'X-Screen-Width': String(frame.width),
          'X-Screen-Height': String(frame.height),
          'Cache-Control': 'no-store',
        });
        return res.end();
      }

      const headers = {
        'Content-Type': 'image/png',
        'Content-Length': String(frame.buffer.length),
        ETag: frame.etag,
        'X-Screen-Width': String(frame.width),
        'X-Screen-Height': String(frame.height),
        'Cache-Control': 'no-store',
      };
      if (searchParams.get('download') === '1') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        headers['Content-Disposition'] = `attachment; filename="boox-${stamp}.png"`;
      }
      res.writeHead(200, headers);
      return res.end(frame.buffer);
    }

    if (req.method === 'POST' && pathname === '/api/tap') {
      const body = await readJsonBody(req);
      const serial = await resolveTargetSerial(body.serial);
      await tap(serial, body.x, body.y);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/swipe') {
      const body = await readJsonBody(req);
      const serial = await resolveTargetSerial(body.serial);
      await swipe(serial, body.x1, body.y1, body.x2, body.y2, body.durationMs);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/key') {
      const body = await readJsonBody(req);
      const serial = await resolveTargetSerial(body.serial);
      await keyevent(serial, body.keycode);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/text') {
      const body = await readJsonBody(req);
      const serial = await resolveTargetSerial(body.serial);
      await inputText(serial, body.text);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/wifi/enable') {
      const body = await readJsonBody(req);
      const serial = await resolveTargetSerial(body.serial);
      const result = await enableTcpIp(serial, body.port);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/wifi/pair') {
      const body = await readJsonBody(req);
      const result = await pairWifi(body.address, body.code);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/wifi/connect') {
      const body = await readJsonBody(req);
      const result = await connectWifi(body.address);
      deviceCache.at = 0;
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/wifi/disconnect') {
      const body = await readJsonBody(req);
      const result = await disconnectWifi(body.address);
      deviceCache.at = 0;
      return sendJson(res, 200, { ok: true, ...result });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.code === 'ADB_NOT_FOUND' ? 503 : 400;
    return sendJson(res, status, { error: err.message });
  }
}

async function handleStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end('Method Not Allowed');
  }

  const rawPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const safePath = normalize(rawPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const content = await readFile(fullPath);
    const ext = extname(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url);
  } else {
    handleStatic(req, res, url);
  }
});

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws/stream') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  ws.on('error', () => {});

  try {
    const serial = await resolveTargetSerial(url.searchParams.get('serial'));
    await attachScrcpyClient(serial, ws);
  } catch (err) {
    ws.sendJson({ type: 'error', message: err.message });
    ws.close(1011);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`BOOX Web Remote running at http://${HOST}:${PORT}`);
});
