import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { resolveAdbPath } from './adb.js';

const CANDIDATE_SCRCPY_BINS = [
  process.env.SCRCPY_PATH,
  '/opt/homebrew/bin/scrcpy',
  '/usr/local/bin/scrcpy',
  'scrcpy',
].filter(Boolean);

const CANDIDATE_SCRCPY_SERVERS = [
  process.env.SCRCPY_SERVER_PATH,
  '/opt/homebrew/share/scrcpy/scrcpy-server',
  '/usr/local/share/scrcpy/scrcpy-server',
].filter(Boolean);

let cachedScrcpyInfo = null;

function execFileAsync(bin, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', timeout }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || '').trim();
        return reject(new Error(msg));
      }
      resolve(stdout);
    });
  });
}

export async function checkScrcpyAvailable() {
  if (cachedScrcpyInfo && cachedScrcpyInfo.available) {
    return cachedScrcpyInfo;
  }

  let serverPath = null;
  for (const p of CANDIDATE_SCRCPY_SERVERS) {
    if (existsSync(p)) {
      serverPath = p;
      break;
    }
  }
  if (!serverPath) {
    return { available: false, error: 'scrcpy-server not found (install via brew install scrcpy)' };
  }

  for (const bin of CANDIDATE_SCRCPY_BINS) {
    try {
      const out = await execFileAsync(bin, ['--version'], 3000);
      const match = out.match(/scrcpy\s+([0-9]+(?:\.[0-9]+)*)/i);
      if (match) {
        cachedScrcpyInfo = {
          available: true,
          version: match[1],
          serverPath,
          binPath: bin,
        };
        return cachedScrcpyInfo;
      }
    } catch {
      // try next candidate
    }
  }

  return { available: false, error: 'scrcpy CLI not found in PATH or Homebrew' };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function connectSocket(port, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function connectAndWaitDummyByte(port, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const socket = net.createConnection({ host: '127.0.0.1', port });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('dummy byte timeout'));
    }, timeoutMs);

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    }

    socket.once('connect', () => {
      socket.setNoDelay(true);
    });

    socket.on('data', (chunk) => {
      if (settled) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length >= 1) {
        settled = true;
        clearTimeout(timer);
        // Pause and hand over any remaining bytes explicitly (no unshift!)
        socket.pause();
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        resolve({ socket, leftover: buf.subarray(1) });
      }
    });

    socket.once('error', fail);
    socket.once('close', () => fail(new Error('socket closed before dummy byte')));
  });
}

export class ScrcpySession extends EventEmitter {
  constructor(serial, options = {}) {
    super();
    this.serial = serial;
    this.maxSize = options.maxSize || 1400;
    this.maxFps = options.maxFps || 30;
    this.bitRate = options.bitRate || 4_000_000;

    // Java Integer.parseInt(scid, 16) requires a non-negative 31-bit signed int (0x00000000..0x7fffffff)
    this.scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');
    this.localPort = null;
    this.proc = null;
    this.videoSocket = null;
    this.controlSocket = null;
    this.closed = false;

    this.width = 0;
    this.height = 0;
    this.lastConfigFrame = null;
    this.lastKeyFrame = null;
    this.clients = new Set();
    this._videoBuf = Buffer.alloc(0);
    this._phase = 'codec'; // 'codec' -> 'meta' -> 'frames'
    this._v5Protocol = false;
    this._metaResolve = null;
    this._metaReject = null;
    this._serverLogs = [];
  }

  async start() {
    const info = await checkScrcpyAvailable();
    if (!info.available) {
      throw new Error(info.error || 'scrcpy is not installed');
    }

    const adb = resolveAdbPath();
    const sArgs = this.serial ? ['-s', this.serial] : [];

    // 1. Push scrcpy-server jar to device
    await execFileAsync(adb, [...sArgs, 'push', info.serverPath, '/data/local/tmp/scrcpy-server.jar'], 15000);

    // 2. Set up ADB local forward
    this.localPort = await getFreePort();
    await execFileAsync(
      adb,
      [...sArgs, 'forward', `tcp:${this.localPort}`, `localabstract:scrcpy_${this.scid}`],
      8000
    );

    // 3. Spawn scrcpy-server on device
    const serverArgs = [
      ...sArgs,
      'shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server.jar',
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      info.version,
      `scid=${this.scid}`,
      'tunnel_forward=true',
      'audio=false',
      'control=true',
      'video_codec=h264',
      `max_size=${this.maxSize}`,
      `max_fps=${this.maxFps}`,
      `video_bit_rate=${this.bitRate}`,
      'send_device_meta=false',
      'send_frame_meta=true',
      'send_codec_meta=true',
      'send_dummy_byte=true',
      'cleanup=true',
    ];

    this.proc = spawn(adb, serverArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d) => this._serverLogs.push(d.toString('utf8').trim()));
    this.proc.stderr.on('data', (d) => this._serverLogs.push(d.toString('utf8').trim()));
    this.proc.on('exit', (code) => {
      if (!this.closed) {
        const detail = this._serverLogs.slice(-3).join(' | ');
        const err = new Error(`scrcpy-server exited (${code})${detail ? `: ${detail}` : ''}`);
        if (this._metaReject) {
          this._metaReject(err);
          this._metaReject = null;
          this._metaResolve = null;
        }
        this.emit('error', err);
        this.stop();
      }
    });

    // 4. Connect video socket and verify dummy byte (retries while server boots)
    const deadline = Date.now() + 8000;
    let videoConn = null;
    let lastErr = null;

    while (Date.now() < deadline && !this.closed) {
      try {
        videoConn = await connectAndWaitDummyByte(this.localPort, 1500);
        break;
      } catch (err) {
        lastErr = err;
        await sleep(180);
      }
    }

    if (!videoConn) {
      const detail = this._serverLogs.slice(-3).join(' | ');
      await this.stop();
      throw new Error(
        `Failed to connect to scrcpy video stream: ${detail || lastErr?.message || 'timeout'}`
      );
    }

    this.videoSocket = videoConn.socket;

    // 5. Connect control socket (scrcpy-server waits for control accept before sending codec meta)
    try {
      this.controlSocket = await connectSocket(this.localPort, 2500);
      this.controlSocket.on('error', () => {});
    } catch {
      this.controlSocket = null;
    }

    // 6. Attach unified data parser (zero unshift, zero lost bytes) and wait for 12-byte codec meta
    const metaPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._metaResolve = null;
        this._metaReject = null;
        reject(new Error('Timed out waiting for scrcpy codec header'));
      }, 6000);

      this._metaResolve = () => {
        clearTimeout(timer);
        this._metaResolve = null;
        this._metaReject = null;
        resolve();
      };
      this._metaReject = (err) => {
        clearTimeout(timer);
        this._metaResolve = null;
        this._metaReject = null;
        reject(err);
      };
    });

    this.videoSocket.on('data', (chunk) => this._onVideoData(chunk));
    this.videoSocket.on('close', () => {
      if (this._metaReject) {
        this._metaReject(new Error('scrcpy video socket closed before codec header'));
      }
      this.stop();
    });
    this.videoSocket.on('error', (err) => {
      if (this._metaReject) {
        this._metaReject(err);
      }
      this.stop();
    });

    if (videoConn.leftover && videoConn.leftover.length > 0) {
      this._onVideoData(videoConn.leftover);
    }
    this.videoSocket.resume();

    await metaPromise;
    console.log(
      `[scrcpy ${this.serial || 'default'}] streaming H.264 ${this.width}x${this.height} (control=${Boolean(this.controlSocket)})`
    );
  }

  addClient(ws) {
    this.clients.add(ws);
    ws.sendJson({
      type: 'meta',
      width: this.width,
      height: this.height,
      codec: 'h264',
      hasControl: Boolean(this.controlSocket && !this.controlSocket.destroyed),
    });
    // Replay cached SPS/PPS config + most recent keyframe so static e-ink screens render immediately
    if (this.lastConfigFrame) {
      ws.sendBinary(this.lastConfigFrame);
    }
    if (this.lastKeyFrame) {
      ws.sendBinary(this.lastKeyFrame);
    }
  }

  removeClient(ws) {
    this.clients.delete(ws);
  }

  _onVideoData(chunk) {
    this._videoBuf = this._videoBuf.length ? Buffer.concat([this._videoBuf, chunk]) : chunk;

    if (this._phase === 'codec') {
      if (this._videoBuf.length < 4) return;
      const codecId = this._videoBuf.subarray(0, 4).toString('ascii');
      this._videoBuf = this._videoBuf.subarray(4);

      if (codecId !== 'h264') {
        const err = new Error(`Unexpected video codec from scrcpy: ${codecId}`);
        if (this._metaReject) this._metaReject(err);
        this.stop();
        return;
      }
      this._phase = 'meta';
    }

    if (this._phase === 'meta') {
      // scrcpy 5.x sends a 12-byte size packet [0x80000000][width][height]
      // scrcpy 2.x/3.x sends 8 bytes [width][height] right after codec_id
      if (this._videoBuf.length < 8) return;
      const firstWord = this._videoBuf.readUInt32BE(0);
      if ((firstWord & 0x80000000) !== 0) {
        if (this._videoBuf.length < 12) return;
        this._v5Protocol = true;
        this.width = this._videoBuf.readUInt32BE(4);
        this.height = this._videoBuf.readUInt32BE(8);
        this._videoBuf = this._videoBuf.subarray(12);
      } else {
        this._v5Protocol = false;
        this.width = firstWord;
        this.height = this._videoBuf.readUInt32BE(4);
        this._videoBuf = this._videoBuf.subarray(8);
      }

      this._phase = 'frames';
      if (this._metaResolve) this._metaResolve();
    }

    // Parse frame packets
    while (this._videoBuf.length >= 12) {
      // In scrcpy 5.x, in-band size/rotation packet starts with bit 31 set (12 bytes, no payload)
      if (this._v5Protocol && (this._videoBuf.readUInt32BE(0) & 0x80000000) !== 0) {
        this.width = this._videoBuf.readUInt32BE(4);
        this.height = this._videoBuf.readUInt32BE(8);
        this._videoBuf = this._videoBuf.subarray(12);
        for (const ws of this.clients) {
          ws.sendJson({
            type: 'meta',
            width: this.width,
            height: this.height,
            codec: 'h264',
            hasControl: Boolean(this.controlSocket && !this.controlSocket.destroyed),
          });
        }
        continue;
      }

      const ptsAndFlags = this._videoBuf.readBigUInt64BE(0);
      const packetSize = this._videoBuf.readUInt32BE(8);
      if (packetSize > 16 * 1024 * 1024) {
        this.stop();
        return;
      }
      if (this._videoBuf.length < 12 + packetSize) return;

      const payload = this._videoBuf.subarray(12, 12 + packetSize);
      this._videoBuf = this._videoBuf.subarray(12 + packetSize);

      let isConfig;
      let isKeyFrame;
      if (this._v5Protocol) {
        isConfig = (ptsAndFlags & (1n << 62n)) !== 0n;
        isKeyFrame = (ptsAndFlags & (1n << 61n)) !== 0n;
      } else {
        isConfig = (ptsAndFlags & (1n << 63n)) !== 0n;
        isKeyFrame = (ptsAndFlags & (1n << 62n)) !== 0n;
      }
      const flags = (isConfig ? 1 : 0) | (isKeyFrame ? 2 : 0);

      // Packet format sent over WebSocket:
      // [0] flags (bit0=config, bit1=keyframe)
      // [1..4] width (u32be)
      // [5..8] height (u32be)
      // [9..] raw Annex-B H.264 bytes
      const frame = Buffer.allocUnsafe(9 + payload.length);
      frame[0] = flags;
      frame.writeUInt32BE(this.width, 1);
      frame.writeUInt32BE(this.height, 5);
      payload.copy(frame, 9);

      if (isConfig) {
        this.lastConfigFrame = frame;
        this.lastKeyFrame = null;
      } else if (isKeyFrame) {
        this.lastKeyFrame = frame;
      }

      for (const ws of this.clients) {
        // Drop non-keyframe/non-config delta frames if a client's socket is backed up
        if (!isConfig && !isKeyFrame && ws.bufferedAmount > 512 * 1024) {
          continue;
        }
        ws.sendBinary(frame);
      }
    }
  }

  injectTouch({ action, pointerId = 1, x, y, width, height }) {
    if (!this.controlSocket || this.controlSocket.destroyed) return false;
    const w = Math.max(1, Math.round(Number(width) || this.width));
    const h = Math.max(1, Math.round(Number(height) || this.height));
    const rx = Math.max(0, Math.min(w - 1, Math.round(Number(x))));
    const ry = Math.max(0, Math.min(h - 1, Math.round(Number(y))));

    // action: 0=DOWN, 1=UP, 2=MOVE
    const act = Number(action) & 0xff;
    const pressure = act === 1 ? 0 : 0xffff;
    const actionButton = act === 2 ? 0 : 1; // AMOTION_EVENT_BUTTON_PRIMARY
    const buttons = act === 1 ? 0 : 1;

    const msg = Buffer.alloc(32);
    msg.writeUInt8(2, 0); // SC_CONTROL_MSG_TYPE_INJECT_TOUCH_EVENT
    msg.writeUInt8(act, 1);
    msg.writeBigInt64BE(BigInt(pointerId), 2);
    msg.writeInt32BE(rx, 10);
    msg.writeInt32BE(ry, 14);
    msg.writeUInt16BE(w, 18);
    msg.writeUInt16BE(h, 20);
    msg.writeUInt16BE(pressure, 22);
    msg.writeInt32BE(actionButton, 24);
    msg.writeInt32BE(buttons, 28);

    try {
      this.controlSocket.write(msg);
      return true;
    } catch {
      return false;
    }
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;

    for (const ws of this.clients) {
      ws.close();
    }
    this.clients.clear();

    try {
      this.videoSocket?.destroy();
    } catch {}
    try {
      this.controlSocket?.destroy();
    } catch {}
    try {
      this.proc?.kill('SIGTERM');
    } catch {}

    if (this.localPort) {
      const adb = resolveAdbPath();
      const sArgs = this.serial ? ['-s', this.serial] : [];
      execFile(adb, [...sArgs, 'forward', '--remove', `tcp:${this.localPort}`], () => {});
    }

    this.emit('close');
  }
}

const activeSessions = new Map();

export async function attachScrcpyClient(serial, ws) {
  const key = serial || '__default__';
  let entry = activeSessions.get(key);

  if (!entry) {
    const session = new ScrcpySession(serial);
    session.on('error', (err) => {
      console.error(`[scrcpy ${serial || 'default'}]`, err.message);
      for (const client of session.clients) {
        client.sendJson({ type: 'error', message: err.message });
      }
    });
    const readyPromise = session.start().catch((err) => {
      activeSessions.delete(key);
      throw err;
    });
    entry = { session, readyPromise };
    activeSessions.set(key, entry);

    session.once('close', () => {
      if (activeSessions.get(key) === entry) {
        activeSessions.delete(key);
      }
    });
  }

  await entry.readyPromise;
  entry.session.addClient(ws);

  ws.on('message', (msg, isBinary) => {
    if (isBinary) return;
    try {
      const data = JSON.parse(msg);
      if (data.type === 'touch') {
        entry.session.injectTouch(data);
      }
    } catch {
      // ignore malformed client messages
    }
  });

  ws.once('close', () => {
    entry.session.removeClient(ws);
    if (entry.session.clients.size === 0) {
      // Give a short grace period for page refresh before tearing down
      setTimeout(() => {
        if (entry.session.clients.size === 0 && !entry.session.closed) {
          entry.session.stop();
        }
      }, 1500);
    }
  });

  return entry.session;
}
