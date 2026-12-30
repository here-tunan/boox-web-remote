# BOOX Web Remote

**English** | [简体中文](./README.zh-CN.md)

View and control your **BOOX** e-ink tablet directly in a web browser on macOS — over **USB** or **Wi-Fi** — using `adb` (Android Debug Bridge).

Zero apps to install on your BOOX. Zero external `npm` dependencies.

---

## Why BOOX Web Remote?

BOOX e-ink tablets run Android. **BOOX Web Remote** runs a lightweight, zero-dependency local Node.js server on your Mac so you can view and control your tablet directly in a browser:
- **Live Video mode (default when `scrcpy` is installed)** streams hardware-encoded H.264 from `scrcpy-server` over WebSocket to browser **WebCodecs (`<canvas>`)** with **< 20ms live touch/drag control** and near-zero bandwidth when a page is static.
- **Crisp PNG mode (automatic fallback)** captures lossless PNG frames via `adb screencap` with zero-flicker offscreen pre-decoding and adaptive e-ink polling.

### Key Features
- **Live H.264 Video Streaming (`scrcpy-server` + WebCodecs)** — Hardware-encoded 30 FPS H.264 over WebSocket with GPU decoding on `<canvas>` and **< 20ms live touch/drag control** (no flicker, near-zero bandwidth when reading a static page).
- **Crisp Lossless PNG Fallback (`screencap`)** — Zero-flicker offscreen pre-decoded PNG mode with `ETag` / `304 Not Modified` deduplication and **Adaptive / Fast / Manual** polling.
- **Auto-rotation aware** — Automatically adapts canvas & touch coordinates when rotating between portrait and landscape.
- **Full mouse & keyboard control**:
  - **Click** to tap
  - **Click & drag** to swipe (turn pages, scroll, pull down shade)
  - **Mouse wheel** to scroll up/down
  - **Keyboard shortcuts**: `←` / `PgUp` (previous page), `→` / `PgDn` / `Space` (next page), `Esc` (Back), `R` (force refresh)
  - **Hardware / Android nav buttons**: Back, Home, Recents, Vol+, Vol−, Power/Wake
  - **Text input**: Type ASCII text from your Mac keyboard directly into your BOOX
- **One-click PNG screenshots** — Download the exact current e-ink screen as a lossless PNG.
- **USB & Wi-Fi (including Android 11+ cable-free Wireless Pairing)** — Connect via USB-C, switch to Wi-Fi and unplug, or pair 100% wirelessly with a 6-digit pairing code.

---

## Architecture

```text
Mac Browser (public/app.js — WebCodecs H.264 <canvas> + zero-flicker PNG fallback)
   ↕  WebSocket (/ws/stream) & HTTP REST (/api/*) on http://127.0.0.1:3456
Local Node.js Server (src/server.js + src/scrcpy.js + src/ws.js + src/adb.js)
   ↕  USB-C or Wi-Fi (ADB + scrcpy-server)
BOOX Tablet (Android OS)
```

---

## Prerequisites

1. **Node.js 18+**
2. **Android Platform Tools (`adb`)**:
   ```bash
   brew install android-platform-tools
   ```
3. **`scrcpy` (recommended for smooth 30 FPS Live Video + instant touch)**:
   ```bash
   brew install scrcpy
   ```
   *(Optional — if `scrcpy` is not installed, the app automatically falls back to Crisp PNG mode.)*

---

## Quick Start

```bash
git clone https://github.com/here-tunan/boox-web-remote.git
cd boox-web-remote
npm start
```

Open **[http://127.0.0.1:3456](http://127.0.0.1:3456)** in your browser.

> Custom port: `PORT=8080 npm start`

---

## Connecting Your BOOX

### Step 1: Enable Developer Options & USB / Wireless Debugging on BOOX

On **BOOX Firmware 4.x (e.g., Leaf5 / Android 13)**, BOOX hides native Android Developer Options from the simplified Settings grid:

1. Open **Apps** (`应用`) on the bottom navigation bar.
2. Tap the **☰ menu icon** (top right) → **App Management** (`应用管理`).
3. Find **Settings** (`设置`, Android gear icon) → tap **Open** (`打开`) to launch native Android Settings.
4. Scroll to the bottom → **About tablet / device** (`关于平板电脑` / `关于设备`).
5. Tap **Build number** (`版本号`) **7 times** until you see *"You are now a developer"*.
6. Go back → **System** (`系统`) → **Developer options** (`开发者选项`).
7. Turn on **USB debugging** (`USB 调试`) and/or **Wireless debugging** (`无线调试`).

*(On older BOOX firmware 3.x, check **Settings → System Settings / More Settings → USB Debug Mode** directly.)*

### Step 2: Connect via USB or Wi-Fi

#### Option A — Cable-Free Wireless Pairing (Android 11+ BOOX, recommended)
Make sure your Mac and BOOX are on the **same Wi-Fi network**:
1. On your BOOX: **Developer options → Wireless debugging → Pair device with pairing code**.
2. In the web UI sidebar under **1. Cable-Free Pair (Android 11+)**:
   - Enter the **Pairing IP:port** (e.g. `192.168.1.50:37123`) and the **6-digit pairing code**.
   - Click **Pair Wirelessly**.
3. Look at the main **Wireless debugging** screen on your BOOX for its main **IP address & Port** (note: this port is different from the pairing port).
4. Enter that `IP:port` under **2. Connect Over Wi-Fi** and click **Connect**.

#### Option B — USB-C (and optional switch to Wi-Fi)
1. Plug your BOOX into your Mac with a USB-C data cable and tap **Allow** on the *"Allow USB debugging?"* prompt.
2. Your BOOX screen will appear automatically in the browser.
3. *(Optional)* To go wireless and unplug the cable:
   - Click **Enable Wi-Fi Mode on USB Device (port 5555)** in the sidebar.
   - Click **Connect** with the auto-filled `IP:5555`.
   - Select the `WIFI · device` entry in the top Device dropdown, then unplug the USB cable.

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `←` or `PageUp` | Previous page (swipe right) |
| `→`, `PageDown`, or `Space` | Next page (swipe left) |
| `Esc` | Android Back |
| `R` | Force refresh screen |

---

## Project Structure

```text
boox-web-remote/
├── package.json        # Zero-dependency Node.js project manifest
├── src/
│   ├── adb.js          # ADB CLI wrapper (screencap, PNG header parsing, input, Wi-Fi pair/connect)
│   ├── scrcpy.js       # scrcpy-server (2.x/3.x & 5.x) H.264 stream & live touch socket bridge
│   ├── ws.js           # Zero-dependency RFC 6455 WebSocket server
│   └── server.js       # Local HTTP + WebSocket server (/ws/stream, /api/*)
└── public/
    ├── index.html      # Browser UI layout
    ├── style.css       # Calm E-ink inspired styling
    └── app.js          # WebCodecs H.264 decoder, zero-flicker PNG mode, gestures, keyboard & Wi-Fi UI
```

---

## Troubleshooting

- **`adb not found`**: Run `brew install android-platform-tools` and refresh the browser. The server automatically checks `PATH`, `/opt/homebrew/bin/adb`, `/usr/local/bin/adb`, and `~/Library/Android/sdk/platform-tools/adb`.
- **Device shows `unauthorized`**: Unlock your BOOX and tap **Allow** on the *"Allow USB debugging?"* popup.
- **Wireless connection fails**: Confirm your Mac and BOOX are on the same Wi-Fi network, temporarily disable any VPN on your BOOX if LAN traffic is blocked, and make sure you use the **main Wireless Debugging port** (not the one-time pairing port) in the **Connect** box.
- **Live Video not available**: Install `scrcpy` via `brew install scrcpy` and restart `npm start` (supports both `scrcpy 5.x` and `2.x/3.x`). You can also switch between **Live Video (scrcpy)** and **Crisp PNG (screencap)** anytime in the **Display Stream** card.
- **Typing Chinese / Unicode**: `adb shell input text` supports ASCII natively. For full CJK/Unicode input from Mac, install a helper IME like `ADBKeyboard` on the BOOX.

---

## License

MIT
