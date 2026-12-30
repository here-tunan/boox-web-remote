# BOOX Web Remote

[English](./README.md) | **简体中文**

在 macOS 浏览器里直接查看和控制你的 **文石 BOOX** 墨水屏平板——支持 **USB** 与 **Wi-Fi 无线连接**（基于 `adb` 与 `scrcpy-server`）。

BOOX 端**零 App 安装**，Node.js 端**零第三方 npm 依赖**。

---

## 为什么做这个项目？

BOOX 墨水屏设备底层运行 Android。**BOOX Web Remote** 在你的 Mac 上运行一个轻量级本地 Node.js 服务，打开浏览器就能实时投屏并操控设备：

- **Live Video 实时流模式（安装 `scrcpy` 后默认启用）**：通过 `scrcpy-server` 硬件编码 H.264，经 WebSocket 推送到浏览器的 **WebCodecs (`<canvas>`)** 硬件解码渲染，支持 **30 FPS 流畅画面**与 **< 20ms 实时触控拖拽**；静止看书时几乎零流量、零闪白。
- **Crisp PNG 无损模式（自动兜底）**：未安装 `scrcpy` 时自动回退到 `adb screencap` 无损 PNG 截屏，前端离屏预解码消除白屏闪烁，并支持 `ETag / 304` 去重与自适应墨水屏轮询。

### 核心功能
- **H.264 实时视频流（`scrcpy-server` + WebCodecs）** — 兼容 `scrcpy 5.x` 与 `2.x/3.x`，画面流畅无闪烁，支持实时点击与拖拽滑动。
- **无损 PNG 备用模式（`screencap`）** — 适合极端清晰度需求，支持 **Adaptive（自适应省电）/ Fast / Manual** 三种刷新频率。
- **横竖屏自动适配** — 旋转设备时自动同步画布尺寸与触控坐标。
- **完整键鼠操控**：
  - **左键点击**：触控点击
  - **按住拖拽**：滑动翻页、列表滚动、下拉通知栏
  - **鼠标滚轮**：上下滚动页面
  - **键盘快捷键**：`←` / `PgUp` 上一页，`→` / `PgDn` / `Space` 下一页，`Esc` 返回，`R` 重连/刷新
  - **系统按键**：返回、主页、多任务、音量 +/-、电源/唤醒
  - **文本输入**：从 Mac 键盘发送 ASCII 文本到 BOOX
- **一键无损截图**：下载当前 BOOX 屏幕的无损 PNG 原图。
- **USB 与 Wi-Fi 无线连接**：支持 USB-C 直连、一键转 Wi-Fi 后拔线，以及 **Android 11+ 免数据线 6 位配对码无线配对**。

---

## 工作原理

```text
Mac 浏览器 (public/app.js — WebCodecs H.264 <canvas> + 零闪白 PNG 兜底)
   ↕  WebSocket (/ws/stream) & HTTP REST (/api/*) @ http://127.0.0.1:3456
本地 Node.js 服务 (src/server.js + src/scrcpy.js + src/ws.js + src/adb.js)
   ↕  USB-C 或 Wi-Fi (ADB + scrcpy-server)
BOOX 墨水屏平板 (Android 系统)
```

---

## 环境准备

1. **Node.js 18+**
2. **Android Platform Tools (`adb`)**：
   ```bash
   brew install android-platform-tools
   ```
3. **`scrcpy`（推荐安装，开启 30 FPS 实时视频流与即时触控）**：
   ```bash
   brew install scrcpy
   ```
   *（可选：如果不装 `scrcpy`，程序会自动使用 Crisp PNG 模式。）*

---

## 快速开始

```bash
git clone https://github.com/here-tunan/boox-web-remote.git
cd boox-web-remote
npm start
```

在浏览器中打开 **[http://127.0.0.1:3456](http://127.0.0.1:3456)**。

> 自定义端口：`PORT=8080 npm start`

---

## 连接你的 BOOX

### 第一步：在 BOOX 上开启 USB 调试 / 无线调试

在 **BOOX 固件 4.x（如 Leaf5 / Android 13）** 上，原生开发者选项默认被隐藏在精简设置外，可按如下路径打开：

1. 点击底部导航栏的 **应用**。
2. 点击右上角 **☰ 菜单图标** → 选择 **应用管理**。
3. 在列表中找到系统自带的 **设置**（安卓齿轮图标）→ 点击 **打开**，进入原生完整 Android 设置。
4. 滑到底部 → 点击 **关于平板电脑 / 关于设备**。
5. 连续快速点击 **版本号** **7 次**，直到提示「您现在处于开发者模式」。
6. 返回上一级 → 进入 **系统** → **开发者选项**。
7. 开启 **USB 调试** 和/或 **无线调试**。

*（老版本 BOOX 固件 3.x 可直接在 **设置 → 系统设置 / 更多设置** 中找到 **USB 调试模式**。）*

### 第二步：通过 Wi-Fi 或 USB 连接

#### 方式 A — 免数据线无线配对（Android 11+ BOOX 推荐）
确保 Mac 与 BOOX 连在**同一个 Wi-Fi 网络**下：
1. 在 BOOX 上进入 **开发者选项 → 无线调试 → 使用配对码配对设备**。
2. 在网页右侧 **1. Cable-Free Pair (Android 11+)** 中：
   - 输入弹窗显示的 **配对 IP:端口**（例如 `192.168.1.50:37123`）和 **6 位配对码**。
   - 点击 **Pair Wirelessly**。
3. 回到 BOOX 的 **无线调试主界面**，查看主界面的 **IP 地址和端口**（注意：这个端口和刚才的配对端口不同）。
4. 将主界面的 `IP:端口` 填入 **2. Connect Over Wi-Fi**，点击 **Connect** 即可连接。

#### 方式 B — USB-C 直连（也支持连接后拔线转 Wi-Fi）
1. 用 USB-C 数据线将 BOOX 连接到 Mac，在 BOOX 弹出的「允许 USB 调试？」窗口点 **允许**。
2. 浏览器会自动识别设备并显示实时画面。
3. *（可选）转成 Wi-Fi 后拔掉数据线*：
   - 点击右侧 **Enable Wi-Fi Mode on USB Device (port 5555)**。
   - 点击 **Connect** 连接自动填入的 `IP:5555`。
   - 在顶部 **Device** 下拉框切换到 `WIFI · device`，即可拔掉 USB 线继续无线使用。

---

## 键盘快捷键

| 按键 | 功能 |
| --- | --- |
| `←` 或 `PageUp` | 上一页（向右滑动） |
| `→`、`PageDown` 或 `Space` | 下一页（向左滑动） |
| `Esc` | Android 返回键 |
| `R` | 重新连接视频流 / 强制刷新画面 |

---

## 目录结构

```text
boox-web-remote/
├── package.json        # 零依赖 Node.js 项目配置
├── src/
│   ├── adb.js          # ADB 封装（截屏、PNG 头解析、触控输入、Wi-Fi 配对与连接）
│   ├── scrcpy.js       # scrcpy-server（兼容 2.x/3.x 与 5.x）H.264 视频流与触控桥接
│   ├── ws.js           # 零依赖 RFC 6455 WebSocket 服务端
│   └── server.js       # 本地 HTTP + WebSocket 服务（/ws/stream、/api/*）
└── public/
    ├── index.html      # 网页界面结构
    ├── style.css       # 墨水屏风格极简样式
    └── app.js          # WebCodecs H.264 解码、零闪白 PNG 模式、手势与快捷键控制
```

---

## 常见问题排查

- **提示 `adb not found`**：运行 `brew install android-platform-tools` 后刷新网页即可。服务端会自动检测 `PATH`、`/opt/homebrew/bin/adb`、`/usr/local/bin/adb` 与 `~/Library/Android/sdk/platform-tools/adb`。
- **设备状态显示 `unauthorized`**：解锁 BOOX 并在屏幕弹窗上点击「允许 USB 调试」。
- **无线配对/连接失败**：确认 Mac 与 BOOX 在同一局域网网段；如 BOOX 上开着 VPN 导致局域网被拦截，先临时关闭 VPN 再试；同时注意**配对端口**与**主连接端口**是两个不同的端口。
- **切换视频流 / PNG 模式**：可在右侧 **Display Stream** 卡片随时切换 **Live Video (scrcpy)** 与 **Crisp PNG (screencap)**。
- **中文 / Unicode 输入**：`adb shell input text` 原生仅支持 ASCII；如需直接从 Mac 输入中文，可在 BOOX 安装 `ADBKeyboard` 等辅助输入法。

---

## 开源协议

MIT
