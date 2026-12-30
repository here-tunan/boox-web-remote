const screenCanvas = document.getElementById('screenCanvas');
const screenCtx = screenCanvas.getContext('2d', { alpha: false });
const screenImg = document.getElementById('screenImg');
const screenWrap = document.getElementById('screenWrap');
const gestureOverlay = document.getElementById('gestureOverlay');
const emptyState = document.getElementById('emptyState');
const emptyTitle = document.getElementById('emptyTitle');
const emptyDesc = document.getElementById('emptyDesc');
const adbMissingBox = document.getElementById('adbMissingBox');
const deviceSelect = document.getElementById('deviceSelect');
const statusBadge = document.getElementById('statusBadge');
const resolutionInfo = document.getElementById('resolutionInfo');
const latencyInfo = document.getElementById('latencyInfo');
const streamEngineSelect = document.getElementById('streamEngine');
const pngRefreshRow = document.getElementById('pngRefreshRow');
const refreshModeSelect = document.getElementById('refreshMode');
const refreshNowBtn = document.getElementById('refreshNowBtn');
const screenshotBtn = document.getElementById('screenshotBtn');
const retryScanBtn = document.getElementById('retryScanBtn');
const textForm = document.getElementById('textForm');
const textInput = document.getElementById('textInput');
const enableWifiBtn = document.getElementById('enableWifiBtn');
const wifiPairForm = document.getElementById('wifiPairForm');
const wifiPairAddress = document.getElementById('wifiPairAddress');
const wifiPairCode = document.getElementById('wifiPairCode');
const wifiForm = document.getElementById('wifiForm');
const wifiAddress = document.getElementById('wifiAddress');
const wifiStatus = document.getElementById('wifiStatus');
const toastEl = document.getElementById('toast');

const SUPPORTS_WEBCODECS = typeof window.VideoDecoder === 'function' && typeof window.EncodedVideoChunk === 'function';

const state = {
  serial: '',
  connected: false,
  scrcpyAvailable: false,
  activeEngine: 'png', // 'scrcpy' | 'png'
  screenWidth: 0,
  screenHeight: 0,
  lastEtag: '',
  objectUrl: null,
  pollingTimer: null,
  frameInflight: false,
  burstUntil: 0,
  pointerStart: null,
  pointerDownLive: false,
  lastMoveSent: 0,
  wheelCooldown: 0,
  offlineStreak: 0,
  // scrcpy WebSocket + WebCodecs state
  ws: null,
  wsHasControl: false,
  decoder: null,
  h264Config: null,
  hasKeyFrame: false,
  decodedFrames: 0,
  flushTimer: null,
  frameCount: 0,
  fpsWindowStart: 0,
  timestampUs: 0,
};

let toastTimer = null;
function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

function setBadge(text, variant) {
  statusBadge.textContent = text;
  statusBadge.className = `badge badge-${variant}`;
}

function getActiveDisplayElement() {
  return state.activeEngine === 'scrcpy' ? screenCanvas : screenImg;
}

async function apiPost(path, payload = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serial: state.serial || undefined, ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------- H.264 SPS parsing + WebCodecs VideoDecoder ----------

function extractAvcCodecString(annexB) {
  for (let i = 0; i < annexB.length - 6; i++) {
    let startLen = 0;
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      startLen = 3;
    } else if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
      startLen = 4;
    }
    if (startLen > 0) {
      const nalStart = i + startLen;
      const nalType = annexB[nalStart] & 0x1f;
      if (nalType === 7 && nalStart + 3 < annexB.length) {
        const p = annexB[nalStart + 1].toString(16).padStart(2, '0').toUpperCase();
        const c = annexB[nalStart + 2].toString(16).padStart(2, '0').toUpperCase();
        // Some Android encoders report level 1.0 (0x0A) in SPS for high-res screens;
        // clamp to at least Level 5.1 (0x33) so WebCodecs/VideoToolbox accepts 1052x1400+
        const levelByte = Math.max(annexB[nalStart + 3], 0x33);
        const l = levelByte.toString(16).padStart(2, '0').toUpperCase();
        return `avc1.${p}${c}${l}`;
      }
    }
  }
  return 'avc1.640033';
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function closeDecoder() {
  clearTimeout(state.flushTimer);
  state.flushTimer = null;
  if (state.decoder) {
    try {
      if (state.decoder.state !== 'closed') {
        state.decoder.close();
      }
    } catch {}
    state.decoder = null;
  }
  state.h264Config = null;
  state.hasKeyFrame = false;
  state.decodedFrames = 0;
  state.timestampUs = 0;
}

function ensureDecoder(codecString, preferSoftware = false) {
  const savedConfig = state.h264Config;
  closeDecoder();
  state.h264Config = savedConfig;

  state.decoder = new VideoDecoder({
    output: (frame) => {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
      state.decodedFrames++;

      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (w && h) {
        if (screenCanvas.width !== w || screenCanvas.height !== h) {
          screenCanvas.width = w;
          screenCanvas.height = h;
        }
        state.screenWidth = w;
        state.screenHeight = h;
        resolutionInfo.textContent = `Resolution: ${w} × ${h}`;
      }
      screenCtx.drawImage(frame, 0, 0);
      frame.close();

      screenCanvas.classList.add('visible');
      screenImg.classList.remove('visible');
      emptyState.classList.add('hidden');

      state.frameCount++;
      const now = performance.now();
      if (!state.fpsWindowStart) state.fpsWindowStart = now;
      if (now - state.fpsWindowStart >= 1000) {
        const fps = Math.round((state.frameCount * 1000) / (now - state.fpsWindowStart));
        latencyInfo.textContent = `Live Video: ${fps} FPS · H.264`;
        state.frameCount = 0;
        state.fpsWindowStart = now;
      } else if (state.decodedFrames === 1 || latencyInfo.textContent.includes('waiting')) {
        latencyInfo.textContent = 'Live Video: Active · H.264';
      }
    },
    error: (err) => {
      console.error('WebCodecs decoder error:', err);
      if (!preferSoftware) {
        latencyInfo.textContent = 'Retrying with software H.264 decoder…';
        ensureDecoder(codecString, true);
      } else {
        latencyInfo.textContent = `Decoder error: ${err.message}`;
      }
    },
  });

  state.decoder.configure({
    codec: codecString,
    optimizeForLatency: true,
    hardwareAcceleration: preferSoftware ? 'prefer-software' : 'no-preference',
  });
}

function stopScrcpyStream() {
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.onerror = null;
      state.ws.onmessage = null;
      state.ws.close();
    } catch {}
    state.ws = null;
  }
  state.wsHasControl = false;
  closeDecoder();
}

function startScrcpyStream() {
  stopScrcpyStream();
  clearTimeout(state.pollingTimer);

  if (!SUPPORTS_WEBCODECS) {
    showToast('Browser does not support WebCodecs; switching to PNG mode');
    switchToPngFallback();
    return;
  }

  state.activeEngine = 'scrcpy';
  pngRefreshRow.classList.add('hidden');
  latencyInfo.textContent = 'Connecting live video stream…';

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = state.serial ? `?serial=${encodeURIComponent(state.serial)}` : '';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws/stream${query}`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;
  state.frameCount = 0;
  state.fpsWindowStart = 0;

  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'meta') {
          state.wsHasControl = Boolean(msg.hasControl);
          if (msg.width && msg.height) {
            state.screenWidth = msg.width;
            state.screenHeight = msg.height;
            resolutionInfo.textContent = `Resolution: ${msg.width} × ${msg.height}`;
          }
          latencyInfo.textContent = 'Live Video: waiting for first frame…';
        } else if (msg.type === 'error') {
          showToast(`Live stream error: ${msg.message}`);
          switchToPngFallback();
        }
      } catch {}
      return;
    }

    const buf = new Uint8Array(event.data);
    if (buf.length < 10) return;
    const flags = buf[0];
    const isConfig = (flags & 1) !== 0;
    const isKeyFrame = (flags & 2) !== 0;
    const payload = buf.subarray(9);

    if (isConfig) {
      state.h264Config = new Uint8Array(payload);
      const codec = extractAvcCodecString(state.h264Config);
      ensureDecoder(codec);
      state.hasKeyFrame = false;
      return;
    }

    if (!state.decoder || state.decoder.state !== 'configured') return;
    if (!isKeyFrame && !state.hasKeyFrame) return;

    let chunkData = payload;
    if (isKeyFrame) {
      state.hasKeyFrame = true;
      if (state.h264Config) {
        chunkData = concatBytes(state.h264Config, payload);
      }
    }

    try {
      state.timestampUs += 33333;
      const chunk = new EncodedVideoChunk({
        type: isKeyFrame ? 'key' : 'delta',
        timestamp: state.timestampUs,
        data: chunkData,
      });
      state.decoder.decode(chunk);

      // Static e-ink screens may send only 1 keyframe; flush if decoder holds it in DPB
      if (state.decodedFrames === 0 && !state.flushTimer) {
        state.flushTimer = setTimeout(() => {
          state.flushTimer = null;
          if (state.decodedFrames === 0 && state.decoder && state.decoder.state === 'configured') {
            state.decoder.flush().catch(() => {});
          }
        }, 120);
      }
    } catch (err) {
      console.error('Decode chunk failed:', err);
      latencyInfo.textContent = `Decode failed: ${err.message}`;
    }
  };

  ws.onerror = () => {
    if (state.ws === ws) {
      latencyInfo.textContent = 'Live stream error; falling back to PNG…';
    }
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.wsHasControl = false;
    closeDecoder();
    if (state.connected && getDesiredEngine() === 'scrcpy') {
      latencyInfo.textContent = 'Live stream closed. Click Refresh (R) to reconnect.';
    }
  };
}

function switchToPngFallback() {
  stopScrcpyStream();
  state.activeEngine = 'png';
  pngRefreshRow.classList.remove('hidden');
  screenCanvas.classList.remove('visible');
  state.lastEtag = '';
  if (state.connected) {
    fetchFrame(true);
  }
}

function getDesiredEngine() {
  const pref = streamEngineSelect.value;
  if (pref === 'png') return 'png';
  if (pref === 'scrcpy') return 'scrcpy';
  return state.scrcpyAvailable && SUPPORTS_WEBCODECS ? 'scrcpy' : 'png';
}

function startPreferredStream() {
  if (!state.connected) return;
  if (getDesiredEngine() === 'scrcpy') {
    startScrcpyStream();
  } else {
    switchToPngFallback();
  }
}

// ---------- Crisp PNG (screencap) mode with zero-flicker pre-decode ----------

function triggerBurst(durationMs = 1800) {
  if (state.activeEngine !== 'png') return;
  state.burstUntil = Math.max(state.burstUntil, Date.now() + durationMs);
  if (refreshModeSelect.value !== 'manual') {
    scheduleNextFrame(120);
  }
}

function scheduleNextFrame(delayOverride) {
  clearTimeout(state.pollingTimer);
  if (!state.connected || state.activeEngine !== 'png') return;

  const mode = refreshModeSelect.value;
  if (mode === 'manual' && delayOverride === undefined) return;

  let delay = delayOverride;
  if (delay === undefined) {
    if (mode === 'fast') {
      delay = 140;
    } else {
      delay = Date.now() < state.burstUntil ? 220 : 1200;
    }
  }

  state.pollingTimer = setTimeout(() => fetchFrame(), delay);
}

async function fetchFrame(force = false) {
  if (!state.connected || state.activeEngine !== 'png' || state.frameInflight) return;
  state.frameInflight = true;

  const start = performance.now();
  try {
    const query = state.serial ? `?serial=${encodeURIComponent(state.serial)}` : '';
    const headers = {};
    if (!force && state.lastEtag) {
      headers['If-None-Match'] = state.lastEtag;
    }

    const res = await fetch(`/api/frame${query}`, { headers, cache: 'no-store' });

    if (res.status === 304) {
      const elapsed = Math.round(performance.now() - start);
      latencyInfo.textContent = `PNG: unchanged (${elapsed} ms)`;
      return;
    }

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const w = Number(res.headers.get('X-Screen-Width')) || 0;
    const h = Number(res.headers.get('X-Screen-Height')) || 0;
    const etag = res.headers.get('ETag') || '';
    const blob = await res.blob();

    // Pre-decode offscreen before swapping src to prevent white flicker
    const nextUrl = URL.createObjectURL(blob);
    const preload = new Image();
    preload.src = nextUrl;
    try {
      await preload.decode();
    } catch {
      // Fallback if decode() is unsupported on a frame
    }

    const prevUrl = state.objectUrl;
    state.objectUrl = nextUrl;
    state.lastEtag = etag;
    if (w && h) {
      state.screenWidth = w;
      state.screenHeight = h;
      resolutionInfo.textContent = `Resolution: ${w} × ${h}`;
    }

    screenImg.src = nextUrl;
    screenImg.classList.add('visible');
    screenCanvas.classList.remove('visible');
    emptyState.classList.add('hidden');

    if (prevUrl) {
      setTimeout(() => URL.revokeObjectURL(prevUrl), 250);
    }

    const elapsed = Math.round(performance.now() - start);
    latencyInfo.textContent = `PNG: ${elapsed} ms`;
  } catch (err) {
    latencyInfo.textContent = `Error: ${err.message}`;
  } finally {
    state.frameInflight = false;
    scheduleNextFrame();
  }
}

// ---------- Device status polling ----------

async function pollStatus() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const data = await res.json();

    state.scrcpyAvailable = Boolean(data.scrcpy?.available);

    if (!data.adb?.available) {
      state.connected = false;
      stopScrcpyStream();
      clearTimeout(state.pollingTimer);
      setBadge('adb not installed', 'err');
      adbMissingBox.classList.remove('hidden');
      emptyTitle.textContent = 'Install adb to connect your BOOX';
      emptyDesc.textContent = data.adb?.error || 'Android Platform Tools (adb) is required.';
      emptyState.classList.remove('hidden');
      screenImg.classList.remove('visible');
      screenCanvas.classList.remove('visible');
      deviceSelect.innerHTML = '<option value="">adb missing</option>';
      return;
    }

    adbMissingBox.classList.add('hidden');
    const devices = data.devices || [];

    if (devices.length === 0) {
      state.offlineStreak++;
      // Tolerate 1 transient poll miss so brief Wi-Fi jitter doesn't blank the screen
      if (state.connected && state.offlineStreak < 2) return;

      state.connected = false;
      state.serial = '';
      stopScrcpyStream();
      clearTimeout(state.pollingTimer);
      setBadge('No device', 'idle');
      emptyTitle.textContent = 'Waiting for BOOX device…';
      emptyDesc.textContent = 'Connect your BOOX via USB-C (or Wi-Fi ADB) to begin.';
      emptyState.classList.remove('hidden');
      screenImg.classList.remove('visible');
      screenCanvas.classList.remove('visible');
      deviceSelect.innerHTML = '<option value="">No devices found</option>';
      return;
    }

    const currentOptions = Array.from(deviceSelect.options).map((o) => o.value).join(',');
    const nextOptions = devices.map((d) => d.serial).join(',');
    if (currentOptions !== nextOptions) {
      deviceSelect.innerHTML = devices
        .map(
          (d) =>
            `<option value="${d.serial}">${d.model} (${d.connection.toUpperCase()} · ${d.state})</option>`
        )
        .join('');
    }

    const chosen =
      devices.find((d) => d.serial === state.serial) ||
      devices.find((d) => d.state === 'device') ||
      devices[0];

    state.serial = chosen.serial;
    deviceSelect.value = chosen.serial;

    if (chosen.state !== 'device') {
      state.offlineStreak++;
      if (state.connected && state.offlineStreak < 2) return;

      state.connected = false;
      stopScrcpyStream();
      clearTimeout(state.pollingTimer);
      setBadge(chosen.state === 'unauthorized' ? 'Tap Allow on BOOX' : chosen.state, 'warn');
      emptyTitle.textContent =
        chosen.state === 'unauthorized'
          ? 'Authorize USB Debugging on your BOOX'
          : `Device is ${chosen.state}`;
      emptyDesc.textContent =
        'Check your BOOX screen and tap "Allow" on the USB debugging dialog.';
      emptyState.classList.remove('hidden');
      screenImg.classList.remove('visible');
      screenCanvas.classList.remove('visible');
      return;
    }

    state.offlineStreak = 0;
    const wasConnected = state.connected;
    state.connected = true;
    const engineTag = state.activeEngine === 'scrcpy' ? 'Live' : 'PNG';
    setBadge(`Connected · ${chosen.connection.toUpperCase()} · ${engineTag}`, 'ok');

    if (!wasConnected) {
      startPreferredStream();
    }
  } catch {
    setBadge('Server offline', 'err');
  }
}

// ---------- Pointer & Gesture Mapping ----------

function mapPointerToDevice(clientX, clientY) {
  const el = getActiveDisplayElement();
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height || !state.screenWidth || !state.screenHeight) {
    return null;
  }
  const relX = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const relY = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  return {
    devX: Math.round(relX * state.screenWidth),
    devY: Math.round(relY * state.screenHeight),
    viewX: clientX - rect.left,
    viewY: clientY - rect.top,
    rect,
  };
}

function drawTapFeedback(x, y) {
  const ns = 'http://www.w3.org/2000/svg';
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', String(x));
  circle.setAttribute('cy', String(y));
  circle.setAttribute('r', '14');
  circle.setAttribute('fill', 'rgba(30, 29, 26, 0.22)');
  circle.setAttribute('stroke', '#1e1d1a');
  circle.setAttribute('stroke-width', '2');
  gestureOverlay.appendChild(circle);
  setTimeout(() => circle.remove(), 300);
}

function drawSwipePreview(x1, y1, x2, y2) {
  gestureOverlay.innerHTML = '';
  const ns = 'http://www.w3.org/2000/svg';
  const line = document.createElementNS(ns, 'line');
  line.setAttribute('x1', String(x1));
  line.setAttribute('y1', String(y1));
  line.setAttribute('x2', String(x2));
  line.setAttribute('y2', String(y2));
  line.setAttribute('stroke', '#1e1d1a');
  line.setAttribute('stroke-width', '2.5');
  line.setAttribute('stroke-dasharray', '5 4');
  gestureOverlay.appendChild(line);
}

function sendLiveTouch(action, pt) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.wsHasControl) {
    return false;
  }
  state.ws.send(
    JSON.stringify({
      type: 'touch',
      action,
      pointerId: 1,
      x: pt.devX,
      y: pt.devY,
      width: state.screenWidth,
      height: state.screenHeight,
    })
  );
  return true;
}

function bindPointerHandlers(el) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.connected) return;
    const pt = mapPointerToDevice(e.clientX, e.clientY);
    if (!pt) return;
    el.setPointerCapture(e.pointerId);
    state.pointerStart = { ...pt, time: Date.now() };

    if (state.activeEngine === 'scrcpy' && sendLiveTouch(0, pt)) {
      state.pointerDownLive = true;
      drawTapFeedback(pt.viewX, pt.viewY);
    } else {
      state.pointerDownLive = false;
    }
  });

  el.addEventListener('pointermove', (e) => {
    if (!state.pointerStart) return;
    const pt = mapPointerToDevice(e.clientX, e.clientY);
    if (!pt) return;

    if (state.pointerDownLive) {
      const now = performance.now();
      if (now - state.lastMoveSent >= 16) {
        state.lastMoveSent = now;
        sendLiveTouch(2, pt);
      }
      return;
    }

    const dist = Math.hypot(pt.viewX - state.pointerStart.viewX, pt.viewY - state.pointerStart.viewY);
    if (dist > 10) {
      drawSwipePreview(state.pointerStart.viewX, state.pointerStart.viewY, pt.viewX, pt.viewY);
    }
  });

  el.addEventListener('pointerup', async (e) => {
    if (!state.pointerStart) return;
    const start = state.pointerStart;
    const wasLive = state.pointerDownLive;
    state.pointerStart = null;
    state.pointerDownLive = false;
    gestureOverlay.innerHTML = '';

    const end = mapPointerToDevice(e.clientX, e.clientY);
    if (!end) return;

    if (wasLive) {
      sendLiveTouch(1, end);
      return;
    }

    const dist = Math.hypot(end.viewX - start.viewX, end.viewY - start.viewY);
    try {
      if (dist < 12) {
        drawTapFeedback(end.viewX, end.viewY);
        await apiPost('/api/tap', { x: end.devX, y: end.devY });
      } else {
        const durationMs = Math.min(700, Math.max(120, Date.now() - start.time));
        await apiPost('/api/swipe', {
          x1: start.devX,
          y1: start.devY,
          x2: end.devX,
          y2: end.devY,
          durationMs,
        });
      }
      triggerBurst(2000);
    } catch (err) {
      showToast(err.message);
    }
  });
}

bindPointerHandlers(screenCanvas);
bindPointerHandlers(screenImg);

screenWrap.addEventListener(
  'wheel',
  async (e) => {
    if (!state.connected || !state.screenWidth || !state.screenHeight) return;
    e.preventDefault();
    const now = Date.now();
    if (now - state.wheelCooldown < 260) return;
    state.wheelCooldown = now;

    const cx = Math.round(state.screenWidth * 0.5);
    const delta = Math.round(state.screenHeight * 0.25);
    const y1 = e.deltaY > 0 ? Math.round(state.screenHeight * 0.65) : Math.round(state.screenHeight * 0.35);
    const y2 = e.deltaY > 0 ? y1 - delta : y1 + delta;

    try {
      await apiPost('/api/swipe', { x1: cx, y1, x2: cx, y2, durationMs: 180 });
      triggerBurst(1500);
    } catch (err) {
      showToast(err.message);
    }
  },
  { passive: false }
);

async function turnPage(direction) {
  if (!state.connected) {
    showToast('No BOOX device connected');
    return;
  }
  try {
    if (state.screenWidth && state.screenHeight) {
      const y = Math.round(state.screenHeight * 0.5);
      const xStart = direction === 'next' ? Math.round(state.screenWidth * 0.8) : Math.round(state.screenWidth * 0.2);
      const xEnd = direction === 'next' ? Math.round(state.screenWidth * 0.2) : Math.round(state.screenWidth * 0.8);
      await apiPost('/api/swipe', { x1: xStart, y1: y, x2: xEnd, y2: y, durationMs: 180 });
    } else {
      await apiPost('/api/key', {
        keycode: direction === 'next' ? 'KEYCODE_PAGE_DOWN' : 'KEYCODE_PAGE_UP',
      });
    }
    triggerBurst(1800);
  } catch (err) {
    showToast(err.message);
  }
}

document.querySelectorAll('[data-page]').forEach((btn) => {
  btn.addEventListener('click', () => turnPage(btn.dataset.page));
});

document.querySelectorAll('[data-key]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      await apiPost('/api/key', { keycode: btn.dataset.key });
      triggerBurst(1800);
    } catch (err) {
      showToast(err.message);
    }
  });
});

streamEngineSelect.addEventListener('change', () => {
  if (state.connected) {
    startPreferredStream();
  }
});

refreshModeSelect.addEventListener('change', () => {
  scheduleNextFrame(100);
});

refreshNowBtn.addEventListener('click', () => {
  if (!state.connected) {
    pollStatus();
  } else if (getDesiredEngine() === 'scrcpy') {
    startScrcpyStream();
  } else {
    fetchFrame(true);
  }
});

retryScanBtn.addEventListener('click', () => pollStatus());

deviceSelect.addEventListener('change', () => {
  state.serial = deviceSelect.value;
  state.lastEtag = '';
  if (state.connected) {
    startPreferredStream();
  }
});

screenshotBtn.addEventListener('click', () => {
  if (!state.connected) {
    showToast('No BOOX device connected');
    return;
  }
  const params = new URLSearchParams({ download: '1' });
  if (state.serial) params.set('serial', state.serial);
  window.location.href = `/api/frame?${params.toString()}`;
});

textForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const value = textInput.value;
  if (!value) return;
  try {
    await apiPost('/api/text', { text: value });
    textInput.value = '';
    showToast('Sent text to BOOX');
    triggerBurst(1600);
  } catch (err) {
    showToast(err.message);
  }
});

enableWifiBtn.addEventListener('click', async () => {
  wifiStatus.textContent = 'Enabling TCP/IP on port 5555…';
  try {
    const res = await apiPost('/api/wifi/enable', { port: 5555 });
    if (res.ip) {
      wifiAddress.value = `${res.ip}:${res.port}`;
      wifiStatus.textContent = `Enabled! You can unplug USB and click Connect (${res.ip}:${res.port}).`;
    } else {
      wifiStatus.textContent = `Enabled on port ${res.port}. Enter your BOOX Wi-Fi IP and click Connect.`;
    }
    showToast('Wi-Fi ADB enabled');
  } catch (err) {
    wifiStatus.textContent = err.message;
  }
});

wifiPairForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const addr = wifiPairAddress.value.trim();
  const code = wifiPairCode.value.trim();
  if (!addr || !code) {
    wifiStatus.textContent = 'Enter both the pairing IP:port and the 6-digit code.';
    return;
  }
  wifiStatus.textContent = `Pairing with ${addr}…`;
  try {
    const res = await apiPost('/api/wifi/pair', { address: addr, code });
    wifiStatus.textContent =
      (res.output || `Paired with ${res.target}`) +
      ' — Now enter the main Wireless Debugging IP:port below and click Connect.';
    showToast('Wireless pairing succeeded');
    wifiPairCode.value = '';
    const ipOnly = addr.split(':')[0];
    if (ipOnly && !wifiAddress.value.trim()) {
      wifiAddress.value = `${ipOnly}:`;
      wifiAddress.focus();
    }
  } catch (err) {
    wifiStatus.textContent = err.message;
  }
});

wifiForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const addr = wifiAddress.value.trim();
  if (!addr) return;
  wifiStatus.textContent = `Connecting to ${addr}…`;
  try {
    const res = await apiPost('/api/wifi/connect', { address: addr });
    wifiStatus.textContent = res.output || `Connected to ${res.target}`;
    showToast(res.output || 'Connected over Wi-Fi');
    await pollStatus();
  } catch (err) {
    wifiStatus.textContent = err.message;
  }
});

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (!state.connected) return;

  if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
    e.preventDefault();
    turnPage('next');
  } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
    e.preventDefault();
    turnPage('prev');
  } else if (e.key === 'Escape') {
    e.preventDefault();
    apiPost('/api/key', { keycode: 'KEYCODE_BACK' }).then(() => triggerBurst(1600)).catch((err) => showToast(err.message));
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault();
    refreshNowBtn.click();
  }
});

// Initial check + periodic device status polling
pollStatus();
setInterval(pollStatus, 3000);
