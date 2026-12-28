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

const state = {
  serial: '',
  connected: false,
  screenWidth: 0,
  screenHeight: 0,
  lastEtag: '',
  objectUrl: null,
  pollingTimer: null,
  frameInflight: false,
  burstUntil: 0,
  pointerStart: null,
  wheelCooldown: 0,
};

let toastTimer = null;
function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2400);
}

function setBadge(text, variant) {
  statusBadge.textContent = text;
  statusBadge.className = `badge badge-${variant}`;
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

function triggerBurst(durationMs = 1800) {
  state.burstUntil = Math.max(state.burstUntil, Date.now() + durationMs);
  if (refreshModeSelect.value !== 'manual') {
    scheduleNextFrame(120);
  }
}

function scheduleNextFrame(delayOverride) {
  clearTimeout(state.pollingTimer);
  if (!state.connected) return;

  const mode = refreshModeSelect.value;
  if (mode === 'manual' && delayOverride === undefined) return;

  let delay = delayOverride;
  if (delay === undefined) {
    if (mode === 'fast') {
      delay = 140;
    } else {
      // Adaptive E-ink mode: fast right after user input, calm when idle
      delay = Date.now() < state.burstUntil ? 220 : 1200;
    }
  }

  state.pollingTimer = setTimeout(() => fetchFrame(), delay);
}

async function fetchFrame(force = false) {
  if (!state.connected || state.frameInflight) return;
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
      latencyInfo.textContent = `Frame: unchanged (${elapsed} ms)`;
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

    if (state.objectUrl) {
      URL.revokeObjectURL(state.objectUrl);
    }
    state.objectUrl = URL.createObjectURL(blob);
    state.lastEtag = etag;
    if (w && h) {
      state.screenWidth = w;
      state.screenHeight = h;
      resolutionInfo.textContent = `Resolution: ${w} × ${h}`;
    }

    screenImg.src = state.objectUrl;
    screenImg.classList.add('visible');
    emptyState.classList.add('hidden');

    const elapsed = Math.round(performance.now() - start);
    latencyInfo.textContent = `Frame: ${elapsed} ms`;
  } catch (err) {
    latencyInfo.textContent = `Error: ${err.message}`;
  } finally {
    state.frameInflight = false;
    scheduleNextFrame();
  }
}

async function pollStatus() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    const data = await res.json();

    if (!data.adb?.available) {
      state.connected = false;
      clearTimeout(state.pollingTimer);
      setBadge('adb not installed', 'err');
      adbMissingBox.classList.remove('hidden');
      emptyTitle.textContent = 'Install adb to connect your BOOX';
      emptyDesc.textContent = data.adb?.error || 'Android Platform Tools (adb) is required.';
      emptyState.classList.remove('hidden');
      screenImg.classList.remove('visible');
      deviceSelect.innerHTML = '<option value="">adb missing</option>';
      return;
    }

    adbMissingBox.classList.add('hidden');
    const devices = data.devices || [];

    if (devices.length === 0) {
      state.connected = false;
      state.serial = '';
      clearTimeout(state.pollingTimer);
      setBadge('No device', 'idle');
      emptyTitle.textContent = 'Waiting for BOOX device…';
      emptyDesc.textContent = 'Connect your BOOX via USB-C (or Wi-Fi ADB) to begin.';
      emptyState.classList.remove('hidden');
      screenImg.classList.remove('visible');
      deviceSelect.innerHTML = '<option value="">No devices found</option>';
      return;
    }

    // Update dropdown options if changed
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
      state.connected = false;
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
      return;
    }

    const wasConnected = state.connected;
    state.connected = true;
    setBadge(`Connected · ${chosen.connection.toUpperCase()}`, 'ok');

    if (!wasConnected) {
      state.lastEtag = '';
      fetchFrame(true);
    }
  } catch (err) {
    setBadge('Server offline', 'err');
  }
}

function mapPointerToDevice(clientX, clientY) {
  const rect = screenImg.getBoundingClientRect();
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
  setTimeout(() => circle.remove(), 350);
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

screenImg.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state.connected) return;
  const pt = mapPointerToDevice(e.clientX, e.clientY);
  if (!pt) return;
  screenImg.setPointerCapture(e.pointerId);
  state.pointerStart = { ...pt, time: Date.now() };
});

screenImg.addEventListener('pointermove', (e) => {
  if (!state.pointerStart) return;
  const pt = mapPointerToDevice(e.clientX, e.clientY);
  if (!pt) return;
  const dist = Math.hypot(pt.viewX - state.pointerStart.viewX, pt.viewY - state.pointerStart.viewY);
  if (dist > 10) {
    drawSwipePreview(state.pointerStart.viewX, state.pointerStart.viewY, pt.viewX, pt.viewY);
  }
});

screenImg.addEventListener('pointerup', async (e) => {
  if (!state.pointerStart) return;
  const start = state.pointerStart;
  state.pointerStart = null;
  gestureOverlay.innerHTML = '';

  const end = mapPointerToDevice(e.clientX, e.clientY);
  if (!end) return;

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

screenWrap.addEventListener(
  'wheel',
  async (e) => {
    if (!state.connected || !state.screenWidth || !state.screenHeight) return;
    e.preventDefault();
    const now = Date.now();
    if (now - state.wheelCooldown < 320) return;
    state.wheelCooldown = now;

    const cx = Math.round(state.screenWidth * 0.5);
    const delta = Math.round(state.screenHeight * 0.25);
    const y1 = e.deltaY > 0 ? Math.round(state.screenHeight * 0.65) : Math.round(state.screenHeight * 0.35);
    const y2 = e.deltaY > 0 ? y1 - delta : y1 + delta;

    try {
      await apiPost('/api/swipe', { x1: cx, y1, x2: cx, y2, durationMs: 220 });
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
    // Swipe left for next page, swipe right for previous page — works across NeoReader, Kindle, WeRead, etc.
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

refreshModeSelect.addEventListener('change', () => {
  scheduleNextFrame(100);
});

refreshNowBtn.addEventListener('click', () => fetchFrame(true));
retryScanBtn.addEventListener('click', () => pollStatus());

deviceSelect.addEventListener('change', () => {
  state.serial = deviceSelect.value;
  state.lastEtag = '';
  if (state.connected) fetchFrame(true);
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
    fetchFrame(true);
  }
});

// Initial check + periodic device status polling
pollStatus();
setInterval(pollStatus, 3000);
