// ══════════════════════════════════════════════════════
// 毛毡板桌面 — Electron 主进程
// 目标层级：默认嵌入 Explorer 壁纸 WorkerW（桌面图标之下），让桌面右键交给 Shell；
// 需要操作组件时可临时切换到前置交互模式。
//
// 桌面窗口层由普通 Node 启动器维护；Electron 进程在 Low 完整性下运行，
// 无权直接把自己的 HWND 挂到高完整性的 Explorer。见 desktop-layer-bridge.js。
// ══════════════════════════════════════════════════════
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, dialog, clipboard, shell, net } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const http = require("http");
const os = require("node:os");

const SELFTEST = process.argv.includes("--selftest");

// ══════════════════════════════════════════════
// userData 兜底（必须在 requestSingleInstanceLock 之前）
//
// 实测（2026-11-20）：以低完整性令牌（S-1-16-4096）启动 electron.exe 时，
//   fs.writeFileSync('C:\\Users\\...\\AppData\\Roaming\\<app>\\x') → EPERM
//   而同一个 cmd 里的 node 写同一路径就正常。
// 后果：Chromium 在 userData 下建不了 SingletonLock →
//   requestSingleInstanceLock() 返回 false → 旧写法直接 app.quit() →
//   **双击没反应、也没任何提示**，和“看不见”的症状完全重叠。
// 因此：先探测可写性，不可写就把 userData 搬到项目目录（便携、且一定跟项目同权限）。
// 这样之后锁返回 false 才真的等于“已有实例在跑”，静默退出才是对的。
// ══════════════════════════════════════════════
function ensureUserData() {
  const def = app.getPath("userData");
  try {
    fs.mkdirSync(def, { recursive: true });
    const t = path.join(def, ".write-test");
    fs.writeFileSync(t, "x");
    fs.unlinkSync(t);
    return { dir: def, portable: false };
  } catch (e) {
    const alt = path.join(__dirname, ".userdata");
    try { fs.mkdirSync(alt, { recursive: true }); } catch {}
    try { app.setPath("userData", alt); } catch {}
    return { dir: alt, portable: true, err: e.code };
  }
}

const UD = ensureUserData();
const gotLock = app.requestSingleInstanceLock();

// 单实例锁：不加锁的后果是两个全屏窗口叠在一起、两个看门狗互相抢 SetWindowPos、
// 两个进程同时写 layout.json（最后写入者覆盖，刚拖的位置丢失）。
if (!gotLock) {
  // 到这里 userData 已确定可写 → 锁失败只能是“真有实例”；
  // 已有实例会收到 second-instance 并 pin()，就是用户看到的反馈。
  try {
    fs.appendFileSync(path.join(__dirname, "run-error.log"),
      new Date().toISOString() + " second instance, exiting. userData=" + UD.dir + "\n");
  } catch {}
  app.quit();
} else {
  start();
}

function start() {
  const koffi = require("koffi");
  const user32 = koffi.load("user32.dll");

  const PREVIEW_TOP_TIMEOUT = 60 * 1000;   // 前置预览最长 60s → 自动回桌面（防"盖满屏"事故复发）
  const WATCHDOG_MS = 3000;

  const RENDERER_DIR    = path.join(__dirname, "renderer");
  const LAYOUT_FILE     = path.join(RENDERER_DIR, "layout.json");
  const MAPDATA_DIR     = path.join(RENDERER_DIR, "mapdata");
  const MAP_PHOTOS_FILE = path.join(MAPDATA_DIR, "photo-map.json");
  const MAP_PHOTO_DIR   = path.join(RENDERER_DIR, "photos", "map");
  const PHOTO_DIR       = path.join(RENDERER_DIR, "photos");
  const LYRICS_DIR      = path.join(RENDERER_DIR, "lyrics");
  const MYWIDGETS_DIR   = path.join(require("os").homedir(), ".mywidgets");   // AI 推送小组件：~/.mywidgets/*.json
  const AI_REMOTE_FILE  = path.join(__dirname, "ai-remote.json");            // 本地接口令牌/端口（独立文件，不与 settings.json 混写）
  const SETTINGS_FILE   = path.join(__dirname, "settings.json");
  const TRAY_ICO        = path.join(__dirname, "assets", "tray.ico");

  let win = null, inputOverlay = null, tray = null, watchdog = null, previewTimer = null;
  let desktopInputRects = [], inputOverlayReady = false, desktopInputOverlayActive = false;
  let desktopControlBounds = null, lastDesktopControlPosition = "";
  let wallpaperImmersive = false, wallpaperViewActive = false, wallpaperRevealTimer = null, editFocusRequested = false;
  let ignoreMouseEvents = false;
  let desktopLayerNoticeShown = false;
  let previewTop = process.argv.includes("--preview-top");
  let map2d = true;   // 默认 2D：geo3D 的 click 事件在 echarts-gl 里收不到，3D 仅观赏

  // ── 设置读写 ──
  function loadSettings() {
    try { const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")); if (typeof s.map2d === "boolean") map2d = s.map2d; } catch {}
  }
  function saveSettings() {
    try { writeJsonAtomic(SETTINGS_FILE, { map2d }, true); } catch {}
  }

  // ── 路径安全：解析到 root 内，越界返回 null ──
  // 旧写法 replace(/^(\.\.[\/\\])+/,"") 只剥开头的 ../，"a/../../../x" 照样穿出去
  function resolveInside(root, rel) {
    const base = path.resolve(root);
    const full = path.resolve(base, String(rel == null ? "" : rel));
    if (full !== base && !full.startsWith(base + path.sep)) return null;
    return full;
  }

  // ── 原子写：先写 .tmp 再 rename，避免崩溃留半截 JSON ──
  function writeJsonAtomic(file, data, pretty) {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, pretty ? JSON.stringify(data, null, 1) : JSON.stringify(data), "utf-8");
    fs.renameSync(tmp, file);
  }

  const hwndOf = w => Number(w.getNativeWindowHandle().readBigUInt64LE(0));
  function setMousePassthrough(on) {
    if (!win || win.isDestroyed() || ignoreMouseEvents === on) return;
    try { win.setIgnoreMouseEvents(on, { forward: true }); ignoreMouseEvents = on; } catch {}
  }

  const desktopLayerUrl = process.env.FELT_DESKTOP_LAYER_URL || "";
  const desktopLayerToken = process.env.FELT_DESKTOP_LAYER_TOKEN || "";
  let lastDesktopLayerStatus = "";
  function recordDesktopLayerStatus(mode, result) {
    const detail = [
      mode,
      result?.ok ? "ok" : "failed",
      result?.attached ? "attached" : "detached",
      result?.reason || "",
      result?.message || "",
      result?.hwnd || "",
      result?.host || "",
    ].join(" ");
    if (detail === lastDesktopLayerStatus) return;
    lastDesktopLayerStatus = detail;
    try { fs.appendFileSync(path.join(__dirname, "run-error.log"), new Date().toISOString() + " desktop-layer-request: " + detail + "\n"); } catch {}
  }
  async function requestDesktopLayer(mode, regions = [], point = null) {
    if (!desktopLayerUrl || !desktopLayerToken) return { ok: false, mode, attached: false, reason: "bridge-unavailable" };
    const display = screen.getPrimaryDisplay();
    const { width, height } = display.workArea;
    const scaleFactor = display.scaleFactor || 1;
    const zoom = typeof win !== "undefined" && win?.webContents?.getZoomFactor?.() || 1;
    const inputScale = scaleFactor * zoom;
    const physicalWidth = Math.round(width * scaleFactor), physicalHeight = Math.round(height * scaleFactor);
    const physicalRect = rect => {
      const x = Math.min(physicalWidth, Math.max(0, Math.round(rect.x * inputScale)));
      const y = Math.min(physicalHeight, Math.max(0, Math.round(rect.y * inputScale)));
      const right = Math.min(physicalWidth, Math.max(0, Math.round((rect.x + rect.width) * inputScale)));
      const bottom = Math.min(physicalHeight, Math.max(0, Math.round((rect.y + rect.height) * inputScale)));
      return { x, y, width: right - x, height: bottom - y };
    };
    const controls = typeof desktopControlBounds !== "undefined" && desktopControlBounds ? physicalRect(desktopControlBounds) : null;
    const body = JSON.stringify(["wallpaper", "input-overlay"].includes(mode) ? {
      mode, width: physicalWidth, height: physicalHeight,
      ...(mode === "input-overlay" ? { regions: regions.map(rect => {
        // Round both edges together: rounding the origin and size separately
        // can exceed the work area by 1px at fractional display scales, which
        // makes the authenticated bridge reject the entire input region batch.
        return physicalRect(rect);
      }).filter(rect => rect.width > 0 && rect.height > 0),
        ...(controls?.width > 0 && controls?.height > 0 ? { controlBounds: controls } : {}) } : {}),
    } : mode === "context-menu" ? { mode, x: point.x, y: point.y } : { mode });
    return new Promise(resolve => {
      let settled = false;
      const finish = value => { if (!settled) { settled = true; resolve(value); } };
      let req;
      try {
        req = http.request(desktopLayerUrl + "/desktop-layer", {
          method: "POST", timeout: mode === "input-overlay" ? 10_000 : 1500,
          headers: { authorization: "Bearer " + desktopLayerToken, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        }, res => {
          let raw = "";
          res.on("data", chunk => { raw += chunk.toString("utf8"); if (raw.length > 4096) req.destroy(); });
          res.on("end", () => { try { finish(JSON.parse(raw)); } catch { finish(null); } });
        });
        req.on("timeout", () => req.destroy(new Error("desktop bridge timeout")));
        req.on("error", () => finish({ ok: false, mode, attached: false, reason: "bridge-request-failed" }));
        req.end(body);
      } catch { finish(null); }
    });
  }

  function setInputOverlayMouse(enabled) {
    if (!inputOverlay || inputOverlay.isDestroyed()) return;
    try { inputOverlay.setIgnoreMouseEvents(!enabled, { forward: true }); } catch {}
    desktopInputOverlayActive = !!enabled;
  }

  async function applyDesktopInputRegions(regions = desktopInputRects) {
    desktopInputRects = regions;
    if (!inputOverlay || inputOverlay.isDestroyed() || !inputOverlayReady || previewTop) return;
    // The overlay is shown only after the high-integrity bridge has attached it
    // and applied a region which excludes Explorer's live desktop icon bounds.
    if (!desktopInputOverlayActive) setInputOverlayMouse(false);
    const requestedControls = desktopControlBounds;
    const result = await requestDesktopLayer("input-overlay", desktopInputRects);
    recordDesktopLayerStatus("input-overlay", result);
    if (previewTop || !inputOverlay || inputOverlay.isDestroyed()) return;
    if (result?.ok && result.attached) {
      if (requestedControls === desktopControlBounds && Object.prototype.hasOwnProperty.call(result, "controlPosition")) {
        const point = result.controlPosition;
        if (point === null || point && [point.x, point.y].every(Number.isFinite)) {
          const scale = (screen.getPrimaryDisplay().scaleFactor || 1) * (win.webContents.getZoomFactor?.() || 1);
          const position = point === null ? null : { x: point.x / scale, y: point.y / scale };
          const signature = JSON.stringify({ bounds: requestedControls, position });
          if (signature !== lastDesktopControlPosition) {
            lastDesktopControlPosition = signature;
            win.webContents.send("desktop-control-position", position);
          }
        }
      }
      setInputOverlayMouse(true);
      if (!inputOverlay.isVisible()) inputOverlay.showInactive();
    } else {
      setInputOverlayMouse(false);
      inputOverlay.hide();
    }
  }

  function disableDesktopInputOverlay() {
    setInputOverlayMouse(false);
    try { if (inputOverlay && !inputOverlay.isDestroyed()) inputOverlay.hide(); } catch {}
    if (desktopLayerUrl && desktopLayerToken) void requestDesktopLayer("input-overlay-off");
  }

  function createDesktopInputOverlay() {
    const { width, height } = screen.getPrimaryDisplay().workArea;
    inputOverlay = new BrowserWindow({
      x: 0, y: 0, width, height, show: false, frame: false, transparent: true,
      resizable: false, movable: false, skipTaskbar: true, focusable: false,
      hasShadow: false, backgroundColor: "#00000000", title: "Felt Board Input Overlay",
      webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
    });
    inputOverlay.setMenuBarVisibility(false);
    inputOverlay.setAlwaysOnTop(false);
    inputOverlay.setIgnoreMouseEvents(true, { forward: true });
    inputOverlay.loadFile(path.join(RENDERER_DIR, "input-overlay.html"));
    inputOverlay.webContents.once("did-finish-load", () => {
      inputOverlayReady = true;
      if (desktopInputRects.length && !previewTop) void applyDesktopInputRegions();
    });
    inputOverlay.on("closed", () => { inputOverlay = null; inputOverlayReady = false; desktopInputOverlayActive = false; });
  }

  ipcMain.on("desktop-input-regions", (event, regions, controlBounds = null) => {
    if (!win || event.sender !== win.webContents || !Array.isArray(regions) || regions.length > 256) return;
    const valid = regions.every(rect => rect && typeof rect === "object" &&
      [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
      rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 && rect.width <= 8192 && rect.height <= 8192);
    const validControls = controlBounds === null || controlBounds && typeof controlBounds === "object" && !Array.isArray(controlBounds) &&
      Object.keys(controlBounds).every(key => ["x", "y", "width", "height"].includes(key)) &&
      [controlBounds.x, controlBounds.y, controlBounds.width, controlBounds.height].every(Number.isFinite) &&
      controlBounds.x >= 0 && controlBounds.y >= 0 && controlBounds.width > 0 && controlBounds.height > 0 && controlBounds.width <= 8192 && controlBounds.height <= 8192;
    if (valid && validControls) {
      if (controlBounds === null && desktopControlBounds !== null) {
        lastDesktopControlPosition = "";
        win.webContents.send("desktop-control-position", null);
      }
      desktopControlBounds = controlBounds;
      void applyDesktopInputRegions(regions);
    }
  });

  const OVERLAY_INPUT_TYPES = new Set(["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerenter", "pointerleave", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "wheel"]);
  ipcMain.on("desktop-overlay-input", (event, packet) => {
    if (!inputOverlay || event.sender !== inputOverlay.webContents || !win || win.isDestroyed() || !packet ||
        !OVERLAY_INPUT_TYPES.has(packet.type) || ![packet.x, packet.y].every(Number.isFinite)) return;
    const forwarded = {
      type: packet.type, x: packet.x, y: packet.y,
      screenX: Number.isFinite(packet.screenX) ? packet.screenX : packet.x,
      screenY: Number.isFinite(packet.screenY) ? packet.screenY : packet.y,
      button: Number.isInteger(packet.button) ? packet.button : 0,
      buttons: Number.isInteger(packet.buttons) ? packet.buttons : 0,
      pointerId: Number.isInteger(packet.pointerId) ? packet.pointerId : 1,
      pointerType: packet.pointerType === "pen" || packet.pointerType === "touch" ? packet.pointerType : "mouse",
      deltaX: Number.isFinite(packet.deltaX) ? packet.deltaX : 0,
      deltaY: Number.isFinite(packet.deltaY) ? packet.deltaY : 0,
      ctrlKey: !!packet.ctrlKey, shiftKey: !!packet.shiftKey, altKey: !!packet.altKey, metaKey: !!packet.metaKey,
    };
    win.webContents.send("desktop-overlay-input", forwarded);
  });

  let desktopContextMenuPending = false;
  ipcMain.handle("desktop-context-menu", async (event, point) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !point || typeof point !== "object" ||
        Array.isArray(point) || Object.keys(point).some(key => !["x", "y"].includes(key)) ||
        ![point.x, point.y].every(Number.isFinite)) return { ok: false, message: "桌面右键请求无效" };
    const bounds = win.getContentBounds(), zoom = win.webContents.getZoomFactor();
    if (point.x < 0 || point.y < 0 || point.x * zoom >= bounds.width || point.y * zoom >= bounds.height) {
      return { ok: false, message: "右键位置不在毛毡板内" };
    }
    if (desktopContextMenuPending) return { ok: false, message: "正在打开桌面菜单" };
    desktopContextMenuPending = true;
    try {
      const physical = screen.dipToScreenPoint({ x: Math.round(bounds.x + point.x * zoom), y: Math.round(bounds.y + point.y * zoom) });
      // A second launch temporarily floats the whole board above Explorer.
      // Return it to the desktop before asking the real Shell to show its menu.
      if (previewTop) {
        setPreviewTop(false);
        const placement = await requestDesktopLayer("wallpaper");
        if (!placement?.ok || !placement.attached) return { ok: false, message: "桌面层未连接，暂时无法打开系统菜单" };
      }
      const result = await requestDesktopLayer("context-menu", [], physical);
      return result?.ok && result.dispatched ? result : { ok: false, message: "未能打开系统桌面菜单：" + (result?.reason || "桌面桥接不可用") };
    } catch { return { ok: false, message: "打开系统桌面菜单失败" }; }
    finally { desktopContextMenuPending = false; }
  });

  function pin() {
    if (!win || win.isDestroyed()) return "no-window";
    if (win.isMinimized()) win.restore();
    if (previewTop) {
      disableDesktopInputOverlay();
      setMousePassthrough(false);
      try { if (!win.isAlwaysOnTop()) win.setAlwaysOnTop(true); if (!win.isVisible()) win.showInactive(); } catch {}
      void requestDesktopLayer("interaction").then(result => {
        recordDesktopLayerStatus("interaction", result);
        if (!previewTop) return;
        if (win && !win.isDestroyed()) {
          if (!result?.attached) win.setAlwaysOnTop(true);
          else desktopLayerNoticeShown = false;
        }
      });
      syncWindowFocusability();
      return "interaction";
    }
    syncWindowFocusability();
    setMousePassthrough(true);
    void requestDesktopLayer("wallpaper").then(result => {
      recordDesktopLayerStatus("wallpaper", result);
      if (!previewTop && win && !win.isDestroyed()) {
        if (result?.attached) {
          setMousePassthrough(true);
          if (win.isAlwaysOnTop()) win.setAlwaysOnTop(false);
          if (!win.isVisible()) win.showInactive();
          desktopLayerNoticeShown = false;
          if (inputOverlayReady) void applyDesktopInputRegions();
        } else {
          // A detached full-screen HWND sits above Explorer's icon view even
          // when mouse-transparent. Hide it rather than strand or block the
          // desktop while Explorer/the bridge recovers.
          setMousePassthrough(true);
          if (win.isAlwaysOnTop()) win.setAlwaysOnTop(false);
          win.hide();
          if (tray && !desktopLayerNoticeShown) {
            const reason = result?.reason || "bridge-unavailable";
            try { tray.displayBalloon({ title: "毛毡板 · 桌面层未连接", content: "桌面图标和右键已保留。可在托盘选择“进入交互模式”打开毛毡板。原因：" + reason }); } catch {}
            desktopLayerNoticeShown = true;
          }
        }
      }
    });
    return "wallpaper-requested";
  }

  // ── 前置预览：带 60s 自动超时 ──
  function setPreviewTop(on) {
    previewTop = !!on;
    clearTimeout(previewTimer); previewTimer = null;
    if (previewTop && !SELFTEST) {
      previewTimer = setTimeout(() => {
        previewTop = false; previewTimer = null;
        pin(); buildTrayMenu();
        if (tray) { try { tray.displayBalloon({ title: "毛毡板", content: "前置预览已到 60 秒，自动回到桌面模式。" }); } catch {} }
      }, PREVIEW_TOP_TIMEOUT);
    }
    pin(); buildTrayMenu();
  }

  function setMap2d(on) {
    map2d = !!on;
    saveSettings();
    if (win && !win.isDestroyed()) win.webContents.send("map-mode", map2d ? "2d" : "3d");
    buildTrayMenu();
  }

  function createWindow() {
    const { width, height } = screen.getPrimaryDisplay().workArea;   // 不盖任务栏
    win = new BrowserWindow({
      x: 0, y: 0, width, height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      focusable: false,                       // WS_EX_NOACTIVATE：点它不抢当前窗口焦点
      backgroundColor: "#00000000",
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        // preload 用 process.argv 读初始 3D/2D：3D 在部分显卡上会渲染成竖条纹
        additionalArguments: ["--felt-map-2d=" + (map2d ? "1" : "0")],
      },
    });
    win.setMenuBarVisibility(false);
    win.setAlwaysOnTop(false);
    win.loadFile(path.join(RENDERER_DIR, "index.html"));
    createDesktopInputOverlay();
    win.webContents.on("did-finish-load", () => pin());
    win.webContents.on("render-process-gone", (e, d) => {
      wallpaperImmersive = false; wallpaperViewActive = false; editFocusRequested = false;
      syncWindowFocusability();
      clearInterval(wallpaperRevealTimer); wallpaperRevealTimer = null;
      void wallpaperClient.request("close");
      try { fs.appendFileSync(path.join(__dirname, "run-error.log"), "renderer gone: " + JSON.stringify(d) + "\n"); } catch {}
    });
    win.webContents.on("did-start-loading", () => {
      wallpaperImmersive = false; wallpaperViewActive = false; editFocusRequested = false;
      clearInterval(wallpaperRevealTimer); wallpaperRevealTimer = null;
      syncWindowFocusability();
      void wallpaperClient.request("close");
    });
    watchdog = setInterval(pin, WATCHDOG_MS);
    win.on("closed", () => {
      wallpaperImmersive = false; wallpaperViewActive = false; editFocusRequested = false;
      clearInterval(wallpaperRevealTimer); wallpaperRevealTimer = null;
      try { inputOverlay?.close(); } catch {}
      win = null;
    });
  }

  // ══════════════ IPC：窗口焦点（编辑文字用）══════════════
  // focusable:false 的窗口拿不到键盘焦点 → 双击改字时临时放开，改完收回
  ipcMain.on("edit-focus", (e, on) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || typeof on !== "boolean") return;
    editFocusRequested = !!on;
    try {
      syncWindowFocusability();
      if (on) { win.focus(); win.webContents.focus(); }
    } catch {}
  });

  // ══════════════ IPC：歌曲 ══════════════
  // ══════════════ IPC：AI 推送小组件（~/.mywidgets/*.json）══════════════
  // 第一阶段：文件夹入口。其他 AI 助手把 JSON 写进该目录，毛毡板自动读取展示。
  const aiRemoteWidgetsByUrl = new Map();
  function listAIWidgets() {
    const byId = new Map();
    function addWidget(widget) {
      if (widget.id === "news") {
        const current = byId.get(widget.id);
        const currentTime = Date.parse(current?.updated);
        const nextTime = Date.parse(widget.updated);
        if (Number.isFinite(currentTime) && (!Number.isFinite(nextTime) || currentTime > nextTime)) return;
      }
      byId.set(widget.id, widget);
    }
    const dirs = [MYWIDGETS_DIR, path.join(RENDERER_DIR, "aiwidgets-fallback")];
    for (const DIR of dirs) {
      try {
        fs.mkdirSync(DIR, { recursive: true });
        for (const f of fs.readdirSync(DIR)) {
          if (!f.toLowerCase().endsWith(".json")) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf-8"));
            const arr = Array.isArray(raw) ? raw : [raw];
            for (const w of arr) {
              if (!w || typeof w !== "object" || !w.id || w.__deleted) continue;
              const n = normalizeAIWidget(w);
              if (n) addWidget(n);
            }
          } catch (e) { /* 单个坏 JSON 跳过，不影响其他 */ }
        }
      } catch (e) { /* 目录不可读 → 跳过 */ }
    }
    // 热点资讯优先使用时间较新的内容。其余卡片仍按远程源配置顺序覆盖。
    for (const url of aiRemote.urls || []) {
      const widgets = aiRemoteWidgetsByUrl.get(url) || [];
      for (const w of widgets) addWidget(w);
    }
    return [...byId.values()];
  }
  let aiWatchTimer = null;
  function pushAIUpdate() {
    clearTimeout(aiWatchTimer);                       // 编辑器常触发连发，300ms 去抖
    aiWatchTimer = setTimeout(() => {
      if (win && !win.isDestroyed()) win.webContents.send("aiwidgets-changed", listAIWidgets(), getAIRemoteNewsWarnings());
    }, 300);
  }
  function ensureAIWatch() {
    try {
      fs.mkdirSync(MYWIDGETS_DIR, { recursive: true });
      fs.watch(MYWIDGETS_DIR, { persistent: false }, () => pushAIUpdate());
    } catch (e) { /* watch 失败不影响应用 */ }
  }

  ipcMain.handle("list-aiwidgets", () => listAIWidgets());
  ipcMain.handle("refresh-aiwidgets", async () => {
    const results = await pollAIRemoteWidgets();
    return { widgets: listAIWidgets(), failed: results.failed, warnings: results.warnings };
  });

  // 令牌备用入口：托盘找不到时从毛毡板编辑菜单复制
  ipcMain.handle("get-ai-token", () => ({ token: aiRemote.token, port: aiRemote.port }));
  // 复制必须在主进程做：渲染层 navigator.clipboard 需要窗口焦点，而毛毡板永不抢焦点 → 永远失败
  ipcMain.handle("copy-ai-token", () => {
    clipboard.writeText(aiRemote.token);
    return { port: aiRemote.port };
  });
  // 桌面快捷方式：用户环境（无沙箱）里 shell.writeShortcutLink 正常；返回结果让 UI 如实反馈
  ipcMain.handle("create-desktop-shortcut", () => new Promise(resolve => {
    // 多目录降级：桌面常被安全软件的"勒索防护"拦截（拦非常见进程写桌面 .lnk）
    // → 依次尝试 桌面 → 主目录 → 应用目录，谁成功用谁；powershell 引擎输出强制 UTF-8 保证诊断可读
    const dirs = [
      { dir: app.getPath("desktop"), label: "桌面" },
      { dir: path.join(require("os").homedir()), label: "主目录" },
      { dir: __dirname, label: "应用目录" }
    ];
    const target = path.join(process.env.WINDIR || "C:\\Windows", "System32", "wscript.exe");
    const shortcutArgs = '//nologo "' + path.join(__dirname, "start.vbs") + '"';
    const cwd = __dirname;
    const icon = path.join(__dirname, "assets", "tray.ico");
    const errs = [];
    let i = 0;
    const tryOne = () => {
      if (i >= dirs.length) { resolve({ ok: false, path: "", err: ("全部位置被拦截：" + errs.join(" | ")).slice(0, 180) }); return; }
      const { dir, label } = dirs[i];
      const lnk = path.join(dir, "毛毡板.lnk");
      let ok = false, err = "";
      try {
        ok = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? "update" : "create", { target, cwd, icon, args: shortcutArgs, description: "毛毡板桌面（双击启动）" });
      } catch (e) { err = e.message; }
      if (ok && fs.existsSync(lnk)) { resolve({ ok: true, path: lnk, where: label, err: "" }); return; }
      // 第二引擎：powershell（WScript.Shell 系统原生）
      const ps =
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
        "try { " +
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('" + lnk.replace(/'/g, "''") + "'); " +
        "$s.TargetPath='" + target.replace(/'/g, "''") + "'; " +
        "$s.Arguments='" + shortcutArgs.replace(/'/g, "''") + "'; " +
        "$s.WorkingDirectory='" + cwd.replace(/'/g, "''") + "'; " +
        "$s.IconLocation='" + icon.replace(/'/g, "''") + ",0'; " +
        "$s.Description='毛毡板桌面'; " +
        "$s.Save(); Write-Output DONE " +
        "} catch { Write-Output ('FAIL: ' + $_.Exception.GetType().Name + ' | ' + $_.Exception.Message + ' | HResult=' + ('{0:X}' -f $_.Exception.HResult)) }";
      const { spawn } = require("child_process");
      const p = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], { windowsHide: true });
      let out = "", attemptFinished = false;
      p.stdout.on("data", c => { out += c; });
      p.on("close", code => {
        if (attemptFinished) return;
        attemptFinished = true;
        // An old direct-Electron shortcut may remain after a denied Save.
        // Existence alone cannot prove it now uses the Node launcher.
        if (code === 0 && /(?:^|\r?\n)DONE\s*(?:\r?\n|$)/.test(out) && fs.existsSync(lnk)) { resolve({ ok: true, path: lnk, where: label, err: "" }); return; }
        errs.push(label + ": " + (out.replace(/FAIL: /, "").trim().slice(0, 90) || "writeShortcutLink false"));
        i++; tryOne();
      });
      p.on("error", e => { if (attemptFinished) return; attemptFinished = true; errs.push(label + ": " + e.message); i++; tryOne(); });
    };
    tryOne();
  }));

  function copyNewsText(text) {
    try {
      clipboard.writeText(text);
      return clipboard.readText().replace(/\r\n/g, "\n") === text;
    } catch {
      return false;
    }
  }
  ipcMain.handle("copy-news-link", (event, url) => {
    const link = normalizeNewsUrl(url);
    return link ? copyNewsText(link) : false;
  });
  ipcMain.handle("copy-news-prompt", () => copyNewsText([
    "请整理最近的 3 到 10 条可核实的资讯，最多 10 条。若我附上了主题或材料，请优先按它们整理，否则整理当天要闻。",
    "每条提供简短标题、一两句中文摘要和可信来源。核实原文链接后填写 url；无法核实时省略该字段。不要编造事实、来源或链接。",
    "如果你不能联网且我没有提供可核实材料，请先说明需要材料，不要用示例或过时消息冒充当天资讯。",
    "只输出一个合法的 JSON 对象，不加额外解释。id 固定为 news，title 固定为 热点资讯，updated 填当前时间（ISO 8601，+08:00 时区）。",
    '格式：{"id":"news","title":"热点资讯","updated":"当前时间","items":[{"title":"标题","summary":"摘要","source":"来源","url":"核实过的原文链接"}]}',
  ].join("\n")));
  ipcMain.handle("import-news-from-clipboard", () => {
    let text;
    try { text = clipboard.readText(); }
    catch { return { ok: false, message: "无法读取剪贴板，请重新复制后再试" }; }
    if (!text.trim()) return { ok: false, message: "请先复制 AI 生成的资讯 JSON" };
    if (text.length > 64 * 1024) return { ok: false, message: "资讯内容过长，请让 AI 缩短后再导入" };
    text = text.trim();
    const fenced = text.match(/^\x60{3}(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i);
    let record;
    try { record = JSON.parse(fenced ? fenced[1] : text); }
    catch { return { ok: false, message: "无法读取 JSON，请完整复制 AI 输出的 JSON 对象" }; }
    if (record?.id !== "news") return { ok: false, message: "资讯数据的 id 必须为 news" };
    const suppliedTime = record.updated;
    if (suppliedTime != null && suppliedTime !== "" &&
        (typeof suppliedTime !== "string" || !Number.isFinite(Date.parse(suppliedTime)))) {
      return { ok: false, message: "updated 需填写有效的 ISO 8601 时间，例如 2026-11-21T16:00:00+08:00" };
    }
    if (Date.parse(suppliedTime) > Date.now() + 5 * 60 * 1000) {
      return { ok: false, message: "资讯整理时间超前，请核对 updated 的日期和时区后重试" };
    }
    const normalized = normalizeAIWidget({ ...record, updated: suppliedTime || new Date().toISOString() });
    if (!normalized?.items.length) return { ok: false, message: "至少需要一条带标题的资讯" };
    try {
      if (!upsertAIWidget(normalized)) return { ok: false, message: "无法保存资讯，请重试" };
      pushAIUpdate();
      const widgets = listAIWidgets();
      const showingImported = JSON.stringify(widgets.find(widget => widget.id === "news")) === JSON.stringify(normalized);
      return { ok: true, widgets, message: showingImported ? "资讯已导入" : "资讯已保存，当前显示时间更新的简报" };
    } catch {
      return { ok: false, message: "无法保存资讯，请重试" };
    }
  });

  // 卡片外链只允许 http/https
  ipcMain.on("open-external", (e, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  // 应用内退出：托盘/任务栏都不可见时的兜底（毛毡板全屏铺满时任务栏是隐藏的）
  ipcMain.on("app-quit", () => app.quit());

  // ══════════════ AI 推送小组件 · 第二阶段：本地 HTTP 接口 ══════════════
  // 127.0.0.1:7355（被占则顺延）· Bearer 令牌 · POST /widgets · DELETE /widgets/{id}
  let aiRemote = { token: "", port: 7355, urls: [] };
  let aiServer = null;
  const AI_REMOTE_POLL_MS = 5 * 60 * 1000;
  const AI_REMOTE_TIMEOUT_MS = 15000;
  const AI_REMOTE_MAX_BYTES = 1024 * 1024;
  const AI_REMOTE_MAX_URLS = 10;
  const AI_REMOTE_MAX_WIDGETS = 500;
  let aiRemotePollTimer = null;
  let aiRemotePollPromise = null;
  const aiRemoteNewsWarningsByUrl = new Map();
  function normalizeAIRemoteUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      const u = new URL(value.trim());
      if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null;
      u.hash = "";
      return u.href;
    } catch { return null; }
  }
  function loadAIRemote() {
    try {
      const s = JSON.parse(fs.readFileSync(AI_REMOTE_FILE, "utf-8"));
      if (s.token) aiRemote.token = String(s.token);
      if (s.port) aiRemote.port = Number(s.port) || 7355;
      const urls = Array.isArray(s.urls) ? s.urls.map(normalizeAIRemoteUrl).filter(Boolean) : [];
      aiRemote.urls = [...new Set(urls)].slice(0, AI_REMOTE_MAX_URLS);
    } catch (e) {}
    if (!aiRemote.token) aiRemote.token = crypto.randomBytes(24).toString("hex");
    saveAIRemote();
  }
  function saveAIRemote() {
    try { writeJsonAtomic(AI_REMOTE_FILE, aiRemote, true); } catch (e) {}
  }
  function normalizeNewsUrl(value) {
    if (typeof value !== "string" || value.length > 2048) return "";
    try {
      const url = new URL(value.trim());
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return "";
      return url.href.length <= 2048 ? url.href : "";
    } catch { return ""; }
  }
  function normalizeNewsText(value, max) {
    return typeof value === "string" ? value.trim().slice(0, max) : "";
  }
  function normalizeNewsItems(items) {
    if (!Array.isArray(items)) return [];
    const result = [];
    for (const item of items) {
      const title = normalizeNewsText(typeof item === "string" ? item : item?.title, 160);
      if (!title) continue;
      result.push({
        title,
        summary: normalizeNewsText(item?.summary, 600),
        source: normalizeNewsText(item?.source, 80),
        url: normalizeNewsUrl(item?.url),
      });
      if (result.length === 10) break;
    }
    return result;
  }
  function normalizeAIWidget(w) {
    if (!w || typeof w !== "object" || !w.id) return null;
    const id = String(w.id);
    if (id === "news") {
      const items = normalizeNewsItems(w.items);
      const updated = typeof w.updated === "string" && Number.isFinite(Date.parse(w.updated)) ? w.updated : "";
      if (!items.length || Date.parse(updated) > Date.now() + 5 * 60 * 1000) return null;
      return {
        id,
        title: normalizeNewsText(w.title, 160),
        value: normalizeNewsText(w.value, 160),
        sub: normalizeNewsText(w.sub, 600),
        items,
        link: normalizeNewsUrl(w.link),
        updated,
      };
    }
    return {
      id,
      title: w.title == null ? "" : String(w.title),
      value: w.value == null ? "" : String(w.value),
      sub: w.sub == null ? "" : String(w.sub),
      items: Array.isArray(w.items) ? w.items.map(x => String(x)) : [],
      link: typeof w.link === "string" ? w.link : "",
      updated: typeof w.updated === "string" ? w.updated : new Date().toISOString()
    };
  }
  const aiSafeId = id => String(id).replace(/[^\w.-]/g, "_").slice(0, 80) || "unnamed";
  const AI_FALLBACK_DIR = path.join(RENDERER_DIR, "aiwidgets-fallback");   // ~/.mywidgets 不可写时降级到这里（罕见：沙箱/权限受限环境）
  function aiWriteTarget(id) {
    // 实测写探针：accessSync 探不出沙箱/杀软的实际写拦截，必须真写一次
    const primary = path.join(MYWIDGETS_DIR, "api-" + aiSafeId(id) + ".json");
    try {
      fs.mkdirSync(MYWIDGETS_DIR, { recursive: true });
      const probe = path.join(MYWIDGETS_DIR, ".probe-" + Date.now());
      fs.writeFileSync(probe, "x", "utf-8");
      fs.unlinkSync(probe);
      return primary;
    } catch (e) {}
    try { fs.mkdirSync(AI_FALLBACK_DIR, { recursive: true }); } catch (e) {}
    return path.join(AI_FALLBACK_DIR, "api-" + aiSafeId(id) + ".json");
  }
  function upsertAIWidget(w) {
    const n = normalizeAIWidget(w);
    if (!n) return false;
    // 直接写目标文件，不走 writeJsonAtomic 的 tmp+rename：
    // 杀软实时扫描会短暂占住新建的 .tmp 句柄，rename 立刻执行会 EPERM（实测）。
    // 单文件写坏的风险由 listAIWidgets 的坏 JSON 跳过兜底。
    fs.writeFileSync(aiWriteTarget(n.id), JSON.stringify(n, null, 1), "utf-8");
    return true;
  }
  function deleteAIWidget(id) {
    // 不真删文件（杀软会锁住刚创建的文件导致 unlink EPERM），改写"墓碑"标记：
    // listAIWidgets 跳过 __deleted，渲染层卡片随之消失；同 id 再次 POST 会覆盖墓碑复活。
    let ok = false;
    for (const dir of [MYWIDGETS_DIR, AI_FALLBACK_DIR]) {
      const p = path.join(dir, "api-" + aiSafeId(id) + ".json");
      try {
        if (fs.existsSync(p)) {
          fs.writeFileSync(p, JSON.stringify({ id: String(id), __deleted: true }), "utf-8");
          ok = true;
        }
      } catch (e) {}
    }
    return ok;
  }
  function parseAIRemoteWidgets(body) {
    const raw = JSON.parse(body);
    if (!Array.isArray(raw) && (!raw || typeof raw !== "object")) throw new Error("expected an object or array");
    const items = Array.isArray(raw) ? raw : [raw];
    if (items.length > AI_REMOTE_MAX_WIDGETS) throw new Error("too many widget entries");
    const widgets = [], warnings = [];
    for (const widget of items) {
      if (!widget || typeof widget !== "object" || widget.__deleted) continue;
      const warningsBefore = warnings.length;
      if (widget.id === "news") {
        const updated = typeof widget.updated === "string" ? Date.parse(widget.updated) : NaN;
        if (!normalizeNewsItems(widget.items).length) {
          warnings.push({ id: "news", code: "news-items-invalid", updated: String(widget.updated ?? "") });
        } else if (!Number.isFinite(updated)) {
          warnings.push({ id: "news", code: "news-time-invalid", updated: String(widget.updated ?? "") });
        } else if (updated > Date.now() + 5 * 60 * 1000) {
          warnings.push({ id: "news", code: "news-time-future", updated: widget.updated,
            retryAfter: new Date(updated - 5 * 60 * 1000).toISOString() });
        }
      }
      const normalized = normalizeAIWidget(widget);
      if (normalized && warnings.length === warningsBefore) widgets.push(normalized);
    }
    if (items.length && !widgets.length && !warnings.length) throw new Error("no valid widget entries");
    return { widgets, warnings };
  }
  async function fetchAIRemoteUrl(url, redirects = 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_REMOTE_TIMEOUT_MS);
    try {
      const res = await net.fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        redirect: "manual",
        signal: controller.signal,
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        if (res.body) await res.body.cancel();
        if (!location || redirects >= 3) throw new Error("too many or invalid redirects");
        let next = null;
        try { next = normalizeAIRemoteUrl(new URL(location, url).href); } catch {}
        if (!next) throw new Error("redirect must use HTTPS");
        clearTimeout(timer);
        return fetchAIRemoteUrl(next, redirects + 1);
      }
      if (res.status !== 200) {
        if (res.body) await res.body.cancel();
        throw new Error("HTTP " + res.status);
      }
      const contentLength = Number(res.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > AI_REMOTE_MAX_BYTES) {
        if (res.body) await res.body.cancel();
        throw new Error("response exceeds 1 MB");
      }
      if (!res.body) throw new Error("empty response body");
      const reader = res.body.getReader();
      const chunks = [];
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > AI_REMOTE_MAX_BYTES) {
          await reader.cancel();
          throw new Error("response exceeds 1 MB");
        }
        chunks.push(Buffer.from(value));
      }
      try { return parseAIRemoteWidgets(Buffer.concat(chunks).toString("utf-8")); }
      catch (e) { throw new Error(e.message === "too many widget entries" ? e.message : "invalid widget JSON"); }
    } catch (e) {
      if (controller.signal.aborted) throw new Error("request timed out");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  function pollAIRemoteWidgets() {
    if (!aiRemotePollPromise) {
      aiRemotePollPromise = updateAIRemoteWidgets().finally(() => { aiRemotePollPromise = null; });
    }
    return aiRemotePollPromise;
  }
  async function updateAIRemoteWidgets() {
    let changed = false;
    let failed = false;
    try {
      const urls = aiRemote.urls || [];
      for (const cachedUrl of aiRemoteWidgetsByUrl.keys()) {
        if (!urls.includes(cachedUrl)) {
          aiRemoteWidgetsByUrl.delete(cachedUrl);
          aiRemoteNewsWarningsByUrl.delete(cachedUrl);
          changed = true;
        }
      }
      const results = await Promise.all(urls.map(async url => {
        try {
          const { widgets, warnings } = await fetchAIRemoteUrl(url);
          aiRemoteNewsWarningsByUrl.set(url, warnings);
          const previous = aiRemoteWidgetsByUrl.get(url) || [];
          const warnedIds = new Set(warnings.map(warning => warning.id));
          const incomingIds = new Set(widgets.map(widget => widget.id));
          const retained = previous.filter(widget => warnedIds.has(widget.id) && !incomingIds.has(widget.id));
          const snapshot = [...widgets, ...retained];
          // 空但有效的数组可清除旧快照；无效 news 不得清除其上次有效版本。
          if (widgets.length || !warnings.length) {
            aiRemoteWidgetsByUrl.set(url, snapshot);
            changed = true;
          }
          return true;
        } catch (e) {
          // 保留该源上次成功的快照；单个源故障不影响其他源。
          aiRemoteNewsWarningsByUrl.delete(url);
          console.warn("[ai-remote] source poll failed:", new URL(url).hostname, e.message);
          return false;
        }
      }));
      failed = results.some(ok => !ok);
    } finally {
      if (changed) pushAIUpdate();
    }
    return { failed, warnings: getAIRemoteNewsWarnings() };
  }
  function getAIRemoteNewsWarnings() {
    const warnings = [];
    for (const [url, sourceWarnings] of aiRemoteNewsWarningsByUrl) {
      if (!(aiRemote.urls || []).includes(url)) continue;
      let host;
      try { host = new URL(url).hostname; } catch { host = "远程源"; }
      for (const warning of sourceWarnings) {
        const minutesAhead = Math.max(1, Math.ceil((Date.parse(warning.updated) - Date.now()) / 60000));
        const retryTime = warning.retryAfter ? new Intl.DateTimeFormat("zh-CN", {
          year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
          hour12: false, timeZone: "Asia/Shanghai",
        }).format(new Date(warning.retryAfter)) : "";
        let message = warning.code === "news-time-future"
          ? `${host} 的 news 暂未显示：updated ${warning.updated} 比电脑时间快约 ${minutesAhead} 分钟，超过 5 分钟容差。请核对 GitHub widgets.json 中 news.updated 的真实日期与时区后，再点「同步」${retryTime ? `（时间正确的话，${retryTime} 北京时间后可重试）` : ""}。`
          : warning.code === "news-time-invalid"
            ? `${host} 的 news 暂未显示：updated 缺失或无效。请修正 GitHub widgets.json 中 news.updated 为带时区的 ISO 8601 真实整理时间后，再点「同步」。`
            : `${host} 的 news 暂未显示：items 中没有有效的资讯标题。请修正 GitHub widgets.json 后，再点「同步」。`;
        warnings.push({ host, updated: warning.updated, retryAfter: warning.retryAfter || "", message });
      }
    }
    return warnings;
  }
  function startAIRemotePolling() {
    clearInterval(aiRemotePollTimer);
    aiRemotePollTimer = setInterval(pollAIRemoteWidgets, AI_REMOTE_POLL_MS);
    pollAIRemoteWidgets();
  }
  function startAIServer() {
    if (aiServer) return;
    const srv = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      const auth = req.headers["authorization"] || "";
      if (auth !== "Bearer " + aiRemote.token) {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/widgets") {
        let body = "";
        req.on("data", c => { body += c; if (body.length > 1e6) req.destroy(); });   // 限 1MB
        req.on("end", () => {
          try {
            const raw = JSON.parse(body);
            const arr = Array.isArray(raw) ? raw : [raw];
            let n = 0;
            for (const w of arr) if (upsertAIWidget(w)) n++;
            pushAIUpdate();
            res.end(JSON.stringify({ ok: true, count: n }));
          } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: "bad json: " + (e && e.message), bodyHead: body.slice(0, 80), bodyLen: body.length })); }
        });
        return;
      }
      const del = req.url && req.url.match(/^\/widgets\/(.+)$/);
      if (req.method === "DELETE" && del) {
        const ok = deleteAIWidget(decodeURIComponent(del[1]));
        pushAIUpdate();
        res.end(JSON.stringify({ ok, deleted: decodeURIComponent(del[1]) }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    // 7355 起尝试 6 个端口，都占用则放弃（毛毡板其余功能不受影响）
    let port = aiRemote.port || 7355, tries = 0;
    const tryListen = () => {
      srv.once("error", () => {
        tries++;
        if (tries < 6) { port++; aiRemote.port = port; tryListen(); }
      });
      srv.listen(port, "127.0.0.1", () => {
        aiRemote.port = port;
        saveAIRemote();
      });
    };
    tryListen();
  }

  ipcMain.handle("get-system-stats", () => ({
    version: os.version(),
    totalMemory: os.totalmem(),
    availableMemory: os.freemem(),
    uptimeSeconds: os.uptime(),
  }));

  // The normal-Node launcher owns the catalogue and this board's Scene window.
  const wallpaperClient = require("./wallpaper-client").createWallpaperClient();
  const wallpaperSender = event => win && !win.isDestroyed() && event.sender === win.webContents;
  function syncWindowFocusability() {
    if (!win || win.isDestroyed()) return;
    const focusable = previewTop || wallpaperViewActive || wallpaperImmersive || editFocusRequested;
    try {
      // Reapplying the native focus style can discard the renderer's keyboard
      // focus. The desktop watchdog only needs to change it on a state change.
      if (typeof win.isFocusable !== "function" || win.isFocusable() !== focusable) win.setFocusable(focusable);
    } catch {}
  }
  let wallpaperPointerApi = null;
  function revealWallpaperControlsAtEdge() {
    if (!wallpaperImmersive || !win || win.isDestroyed() || !win.isVisible()) return;
    try {
      if (!wallpaperPointerApi) {
        // POINT is passed by value to WindowFromPoint. Match the current root:
        // in desktop mode both our WorkerW child and Explorer's icon view live
        // under Progman. The mouse-transparent background hits Explorer there.
        const Point = koffi.struct("FeltSceneryCursorPoint", { x: "int32", y: "int32" });
        wallpaperPointerApi = {
          cursor: user32.func("bool __stdcall GetCursorPos(void *point)"),
          at: user32.func("intptr __stdcall WindowFromPoint(FeltSceneryCursorPoint point)"),
          ancestor: user32.func("intptr __stdcall GetAncestor(intptr hwnd, uint flags)"),
          client: user32.func("bool __stdcall ScreenToClient(intptr hwnd, void *point)"),
          rect: user32.func("bool __stdcall GetClientRect(intptr hwnd, void *rect)"),
        };
      }
      const api = wallpaperPointerApi, point = Buffer.alloc(8), rect = Buffer.alloc(16), hwnd = hwndOf(win);
      if (!api.cursor(point)) return;
      const target = api.at({ x: point.readInt32LE(0), y: point.readInt32LE(4) });
      if (!target || String(api.ancestor(target, 2)) !== String(api.ancestor(hwnd, 2))) return;
      if (!api.client(hwnd, point) || !api.rect(hwnd, rect)) return;
      const x = point.readInt32LE(0), y = point.readInt32LE(4);
      const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor;
      if (x >= 0 && x < rect.readInt32LE(8) && y >= 0 && y <= Math.ceil(8 * scale)) {
        win.webContents.send("wallpapers-reveal-controls");
      }
    } catch (error) {
      // DOM mouse movement still supports normal videos/images if an older
      // Windows build cannot supply the optional native-window hotspot.
      console.warn("[wallpaper] immersion hotspot:", error.message);
      clearInterval(wallpaperRevealTimer); wallpaperRevealTimer = null;
    }
  }
  // A scenery view keeps local keyboard input after leaving immersion. Windows
  // removes focus on setFocusable(false), which otherwise swallowed the next Esc.
  ipcMain.handle("wallpapers-set-view-active", (event, on) => {
    if (!wallpaperSender(event) || typeof on !== "boolean") return { ok: false, message: "风景焦点请求无效" };
    const entered = on && !wallpaperViewActive;
    wallpaperViewActive = on;
    try { syncWindowFocusability(); if (entered) { win.focus(); win.webContents.focus(); } } catch {}
    return { ok: true, active: on };
  });
  ipcMain.handle("wallpapers-set-immersive", (event, on) => {
    if (!wallpaperSender(event) || typeof on !== "boolean") return { ok: false, message: "沉浸模式请求无效" };
    wallpaperImmersive = on;
    clearInterval(wallpaperRevealTimer); wallpaperRevealTimer = null;
    if (on) wallpaperRevealTimer = setInterval(revealWallpaperControlsAtEdge, 120);
    try { syncWindowFocusability(); if (on) { win.focus(); win.webContents.focus(); } } catch {}
    return { ok: true, immersive: on };
  });
  async function wallpaperState(action, data) {
    const result = await wallpaperClient.request(action, data);
    return result.ok ? { ...result.state, nativeAvailable: wallpaperClient.available } : result;
  }
  for (const [channel, action] of [["wallpapers-get", "get"], ["wallpapers-refresh", "refresh"], ["wallpapers-restore", "restore"]]) {
    ipcMain.handle(channel, event => wallpaperSender(event) ? wallpaperState(action) : { ok: false, message: "壁纸请求来源无效" });
  }
  ipcMain.handle("wallpapers-preference", (event, id, patch) => wallpaperSender(event) ? wallpaperState("preference", { id, patch }) : { ok: false });
  ipcMain.handle("wallpapers-select", (event, id) => wallpaperSender(event) ? wallpaperState("select", { id }) : { ok: false });
  ipcMain.handle("wallpapers-import", async (event, kind) => {
    if (!wallpaperSender(event) || !["directory", "project"].includes(kind)) return { ok: false, message: "导入类型无效" };
    await wallpaperClient.request("close");
    const picked = await dialog.showOpenDialog({
      title: kind === "directory" ? "选择 Wallpaper Engine 壁纸目录" : "选择壁纸项目、场景包、视频或图片",
      properties: kind === "directory" ? ["openDirectory"] : ["openFile"],
      ...(kind === "project" ? { filters: [{ name: "本地壁纸", extensions: ["json", "pkg", "mp4", "webm", "m4v", "mov", "ogv", "jpg", "jpeg", "png", "webp", "gif", "bmp"] }] } : {}),
    });
    return picked.canceled || !picked.filePaths[0] ? wallpaperState("get") : wallpaperState("add", { path: picked.filePaths[0] });
  });
  function wallpaperPlacement(rect) {
    if (!win || win.isDestroyed() || !rect || typeof rect !== "object") return null;
    if (!["x", "y", "width", "height"].every(key => typeof rect[key] === "number" && Number.isFinite(rect[key]))) return null;
    const zoom = win.webContents.getZoomFactor(), content = win.getContentBounds();
    if (rect.x < 0 || rect.y < 0 || rect.width < 1 || rect.height < 1 ||
        (rect.x + rect.width) * zoom > content.width + 2 || (rect.y + rect.height) * zoom > content.height + 2) return null;
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor * zoom;
    const handle = win.getNativeWindowHandle();
    return { parentHwnd: (handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))).toString(),
      bounds: Object.fromEntries(["x", "y", "width", "height"].map(key => [key, Math.round(rect[key] * scale)])) };
  }
  ipcMain.handle("wallpapers-open-scene", (event, id, rect) => {
    const placement = wallpaperSender(event) && wallpaperPlacement(rect);
    return placement ? wallpaperClient.request("open", { id, ...placement }) : { ok: false, message: "场景范围无效，请重新打开看风景" };
  });
  ipcMain.handle("wallpapers-open-native-video", (event, id, rect) => {
    const placement = wallpaperSender(event) && wallpaperPlacement(rect);
    return placement ? wallpaperClient.request("openVideo", { id, ...placement }) : { ok: false, message: "兼容视频范围无效，请重新打开看风景" };
  });
  ipcMain.handle("wallpapers-scene-bounds", (event, rect) => {
    const placement = wallpaperSender(event) && wallpaperPlacement(rect);
    return placement ? wallpaperClient.request("bounds", placement) : { ok: false, message: "场景范围无效" };
  });
  ipcMain.handle("wallpapers-close-scene", event => wallpaperSender(event) ? wallpaperClient.request("close") : { ok: false });

  // 系统播放器：读取媒体信息并控制当前跟随的会话，不访问音乐账号或代播音频。
  const { createSystemMedia } = require("./system-media");
  const appIconFor = require("./app-icon").createAppIconProvider(app);
  let iconKey = "", iconData = null;   // 当前会话的 App 图标缓存
  const withAppIcon = snapshot => {
    if (!snapshot || snapshot.thumbnail) return snapshot;   // 有真封面就不覆盖
    // 只复用"当前会话"缓存过的图标：否则切歌/切播放器时会拿上一个 App 的图标冒充封面。
    const key = String(snapshot.sessionId || "") + "|" + String(snapshot.appName || "");
    return iconKey === key && iconData ? { ...snapshot, appIcon: iconData } : snapshot;
  };
  const ensureAppIcon = snapshot => {
    if (!snapshot || snapshot.thumbnail) return;
    const key = String(snapshot.sessionId || "") + "|" + String(snapshot.appName || "");
    if (key === iconKey) return;
    appIconFor(snapshot.sessionId, snapshot.appName).then(data => {
      if (!data) return;
      iconKey = key; iconData = data;
      const cur = systemMedia.getSnapshot();
      if (cur && String(cur.sessionId || "") + "|" + String(cur.appName || "") === key &&
          win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("system-media-changed", withAppIcon(cur), cur.revision);
      }
    }).catch(() => {});
  };
  const systemMedia = createSystemMedia({
    lyricsDir: LYRICS_DIR,
    fetch: (...args) => net.fetch(...args),
    cacheDir: path.join(app.getPath("userData"), "media-cache"),
    neteaseSeeker: require("./netease-seek-client").createNeteaseSeekClient(),
    onChange: (snapshot, revision) => {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("system-media-changed", withAppIcon(snapshot), revision);
      }
      ensureAppIcon(snapshot);
    },
    onError: error => console.warn("[system-media]", error.message),
  });
  ipcMain.handle("get-system-media", () => withAppIcon(systemMedia.getSnapshot()));
  ipcMain.handle("control-system-media", (event, action, sessionId) => systemMedia.control(action, sessionId));
  ipcMain.handle("seek-system-media", (event, positionMs, sessionId, trackKey) => systemMedia.seek(positionMs, sessionId, trackKey));
  ipcMain.handle("retry-system-media", (event, sessionId, trackKey) => systemMedia.retry(sessionId, trackKey));

  ipcMain.handle("list-songs", () => {    const out = [];
    try {
      const AUDIO = [".mp3", ".flac", ".wav", ".m4a", ".ogg"];
      for (const f of fs.readdirSync(LYRICS_DIR)) {
        const ext = path.extname(f).toLowerCase();
        if (!AUDIO.includes(ext)) continue;
        const base = f.slice(0, -ext.length);
        const lrc = path.join(LYRICS_DIR, base + ".lrc");
        out.push({ title: base, audio: "lyrics/" + f, lrc: fs.existsSync(lrc) ? "lyrics/" + base + ".lrc" : null });
      }
    } catch (e) { /* 目录不存在 → 空列表，渲染层走演示模式 */ }
    return out;
  });

  // 歌词读取：file:// 页面 fetch 会被 CORS 拦，必须走主进程
  ipcMain.handle("read-lrc", (e, rel) => {
    if (!rel || typeof rel !== "string") throw new Error("read-lrc: bad arg");
    const full = resolveInside(RENDERER_DIR, rel);
    if (!full) throw new Error("read-lrc: path out of bounds");
    return fs.readFileSync(full, "utf-8");
  });

  // ══════════════ IPC：布局持久化 ══════════════
  ipcMain.handle("load-layout", () => {
    try { return JSON.parse(fs.readFileSync(LAYOUT_FILE, "utf-8")); } catch { return null; }
  });
  let saveTimer = null;
  ipcMain.on("save-layout", (e, data) => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {                          // 合流：连续拖动只落一次盘
      try { writeJsonAtomic(LAYOUT_FILE, data, false); } catch {}
    }, 150);
  });

  // ══════════════ IPC：照片导入 ══════════════
  function importPhotoFile(src) {
    const ext = (path.extname(src) || ".png").toLowerCase();
    const name = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) + ext;
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    fs.copyFileSync(src, path.join(PHOTO_DIR, name));
    return "photos/" + name;
  }
  // 列出 photos/ 里实际存在的图片（排序后）
  // 用途：CONFIG.PHOTOS 里写的 1.jpg~4.jpg 是槽位占位名，
  // 用户双击换图后真实文件名变成 pmw...；一旦布局被重置（不记得 file 映射），
  // 槽位就会回到不存在的 1.jpg 而变成占位图 —— 照片明明还在目录里。
  ipcMain.handle("list-photos", () => {
    try {
      const IMG = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"];
      return fs.readdirSync(PHOTO_DIR)
        .filter(f => IMG.includes(path.extname(f).toLowerCase()))
        .sort();
    } catch { return []; }
  });
  ipcMain.handle("import-photo", (e, srcPath) => {
    try { return importPhotoFile(srcPath); } catch { return null; }
  });
  ipcMain.handle("pick-photo", async () => {
    const r = await dialog.showOpenDialog({
      title: "选择要钉上毛毡板的照片",
      filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "gif", "webp", "bmp"] }],
      properties: ["openFile", "multiSelections"],
    });
    if (r.canceled) return [];
    return r.filePaths.map(p => { try { return importPhotoFile(p); } catch { return null; } }).filter(Boolean);
  });

  // ══════════════ IPC：足迹地图 ══════════════
  ipcMain.handle("read-data", (e, name) => {
    const safe = path.basename(String(name));               // 只允许 mapdata 根目录单文件
    const full = resolveInside(MAPDATA_DIR, safe);
    if (!full) throw new Error("read-data: path out of bounds");
    return fs.readFileSync(full, "utf-8");
  });
  ipcMain.handle("load-map-photos", () => {
    try { return JSON.parse(fs.readFileSync(MAP_PHOTOS_FILE, "utf-8")); } catch { return {}; }
  });
  ipcMain.handle("save-map-photos", (e, obj) => {
    try { writeJsonAtomic(MAP_PHOTOS_FILE, obj, true); } catch {}
  });
  ipcMain.handle("pick-city-photo", async (e, adcode) => {
    const r = await dialog.showOpenDialog({
      title: "插入照片到该市",
      filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "gif", "webp", "bmp"] }],
      properties: ["openFile", "multiSelections"],
    });
    if (r.canceled) return [];
    fs.mkdirSync(MAP_PHOTO_DIR, { recursive: true });
    const ad = String(adcode || "x").replace(/\D/g, "").slice(0, 6) || "x";
    return r.filePaths.map((p, i) => {
      try {
        const name = ad + "_" + Date.now().toString(36) + "_" + i + (path.extname(p) || ".png").toLowerCase();
        fs.copyFileSync(p, path.join(MAP_PHOTO_DIR, name));
        return "photos/map/" + name;
      } catch { return null; }
    }).filter(Boolean);
  });
  // 旧写法 full.startsWith(MAP_PHOTO_DIR) 会放过 "photos/map_evil/x" → 改目录边界校验
  ipcMain.handle("delete-map-photo", (e, rel) => {
    try {
      const full = resolveInside(MAP_PHOTO_DIR, rel);
      if (!full || full === path.resolve(MAP_PHOTO_DIR)) return false;
      fs.unlinkSync(full);
      return true;
    } catch { return false; }
  });

  // ══════════════ 托盘 ══════════════
  function trayIcon() {
    try {
      if (fs.existsSync(TRAY_ICO)) {
        const img = nativeImage.createFromPath(TRAY_ICO);
        if (!img.isEmpty()) return img;
      }
    } catch {}
    return null;
  }
  function createTray() {
    const local = trayIcon();
    const ready = local ? Promise.resolve(local) : app.getFileIcon(process.execPath, { size: "normal" });
    ready.then(icon => {
      tray = new Tray(icon);
      tray.setToolTip("毛毡板桌面");
      tray.on("double-click", () => setPreviewTop(!previewTop));
      buildTrayMenu();
    }).catch(() => {});
  }
  function buildTrayMenu() {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: previewTop ? "回到桌面壁纸层（恢复桌面右键）" : "进入交互模式（临时置顶，60s 后自动回）",
        click: () => setPreviewTop(!previewTop),
      },
      {
        label: "层级自检（我到底在不在桌面上）",
        click: () => {
          void requestDesktopLayer("check").then(r => {
            const mode = r?.mode === "wallpaper" ? "已挂在桌面壁纸层；桌面图标和右键交给 Explorer" : r?.mode === "interaction" ? "当前为临时交互模式" : "桌面层服务尚未连接";
            const msg = r?.ok && r?.attached ? "层级正常 ✅\n" + mode : "层级未就绪 ⚠️\n" + (r?.message || r?.reason || "请从桌面快捷方式启动毛毡板");
            try { tray.displayBalloon({ title: "毛毡板 · 层级自检", content: msg }); } catch {}
          });
        },
      },
      { type: "separator" },
      { label: "地图 3D 地形", type: "radio", checked: !map2d, click: () => setMap2d(false) },
      { label: "地图 2D 兼容（花屏时选这个）", type: "radio", checked: map2d, click: () => setMap2d(true) },
      { type: "separator" },
      {
        label: "AI 推送",
        submenu: [
          {
            label: "复制推送令牌",
            click: () => {
              clipboard.writeText(aiRemote.token);
              try { tray.displayBalloon({ title: "毛毡板 · AI 推送", content: "令牌已复制到剪贴板（Bearer 用）\n端口 " + aiRemote.port + " · 只监听本机 127.0.0.1" }); } catch {}
            },
          },
          { label: "端口 " + aiRemote.port + "（只听 127.0.0.1）", enabled: false },
          { label: "令牌文件 ai-remote.json（应用目录）", enabled: false },
          { label: "重置令牌", click: () => { aiRemote.token = crypto.randomBytes(24).toString("hex"); saveAIRemote(); try { tray.displayBalloon({ title: "毛毡板 · AI 推送", content: "令牌已重置，旧令牌立即失效" }); } catch {} } },
        ],
      },
      { type: "separator" },
      { label: "毛毡板运行中", enabled: false },
      { label: "退出", click: () => app.quit() },
    ]));
  }

  app.on("second-instance", () => { setPreviewTop(true); }); // 双击桌面快捷方式 → 显示并临时进入交互模式
  app.on("before-quit", () => { clearInterval(aiRemotePollTimer); clearInterval(wallpaperRevealTimer); disableDesktopInputOverlay(); });
  let stoppingSystemMedia = false;
  app.on("before-quit", event => {
    if (stoppingSystemMedia) return;
    event.preventDefault();
    stoppingSystemMedia = true;
    // 等 helper 退出再结束 Electron，避免后台残留媒体读取进程。
    const timeout = setTimeout(() => app.quit(), 9000);
    Promise.allSettled([systemMedia.stop(), wallpaperClient.request("close")]).finally(() => {
      clearTimeout(timeout);
      app.quit();
    });
  });
  app.on("window-all-closed", () => { clearInterval(watchdog); app.quit(); });

  loadSettings();

  app.whenReady().then(async () => {
    createWindow();
    ensureAIWatch();                     // AI 推送小组件：监听 ~/.mywidgets 变化
    loadAIRemote();                      // 令牌（无则生成）→ ai-remote.json
    startAIServer();                     // 127.0.0.1 本地接口（第二阶段）
    startAIRemotePolling();               // HTTPS JSON 远程源（每 5 分钟轮询）
    systemMedia.start();                 // Windows SMTC 会话 → 播放器跟随模式
    if (!SELFTEST) createTray();
    // 桌面快捷方式与 start.cmd 共用隐藏 Node 启动入口；旧快捷方式也更新。
    try {
      const lnk = path.join(app.getPath("desktop"), "毛毡板.lnk");
      {
        const shortcutOK = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? "update" : "create", {
          target: path.join(process.env.WINDIR || "C:\\Windows", "System32", "wscript.exe"),
          args: '//nologo "' + path.join(__dirname, "start.vbs") + '"',
          cwd: __dirname,
          icon: path.join(__dirname, "assets", "tray.ico"),
          description: "毛毡板桌面（双击启动，无 SmartScreen 确认）"
        });
        if (!shortcutOK) throw new Error("Unable to create or update desktop launcher shortcut");
        console.log("[shortcut] updated launcher:", lnk);
      }
    } catch (e) {
      console.error("[shortcut] FAILED:", e.message);
      try { fs.appendFileSync(path.join(__dirname, "run-error.log"), new Date().toISOString() + " shortcut fail: " + (e && e.message) + "\n"); } catch {}
    }
    if (previewTop) setPreviewTop(true);

    if (SELFTEST) {
      // 无头自检：等窗口真的画出来后实测 Z 序，写日志后退出
      await new Promise(r => setTimeout(r, 2500));
      const r1 = await requestDesktopLayer("check");
      pin();
      await new Promise(r => setTimeout(r, 400));
      const r2 = await requestDesktopLayer("check");
      // 照片列表自检：复位布局靠它把真实照片回填到槽位，
      // 它一旦返回空数组，复位后四个相框就全变占位图。
      let photos = [];
      try {
        const IMG = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"];
        photos = fs.readdirSync(PHOTO_DIR)
          .filter(f => IMG.includes(path.extname(f).toLowerCase())).sort();
      } catch (e) {}
      // 路径校验自检：越界读取必须被拒，合法文件必须能读。
      // 旧写法只剥开头 ../，"a/../../../x" 能穿出去；这里固定把它钉住。
      const probes = [
        ["../package.json", false],
        ["a/../../../package.json", false],
        ["..\\package.json", false],
        ["china.json", true],
      ];
      const pathChecks = probes.map(function (p) {
        const r = resolveInside(MAPDATA_DIR, p[0]);
        return { rel: p[0], escaped: r === null, want: p[1], pass: (r !== null) === p[1] };
      });
      const pathOk = pathChecks.every(function (c) { return c.pass; });
      const out = {
        first: r1, afterPin: r2,
        photos,
        pathChecks, pathOk,
        ok: !!(r1.ok && r2.ok && photos.length > 0 && pathOk),
      };
      try { fs.writeFileSync(path.join(__dirname, "selftest.log"), JSON.stringify(out, null, 1), "utf-8"); } catch {}
      app.quit();
    }
  }).catch(e => {
    try { fs.appendFileSync(path.join(__dirname, "run-error.log"), String((e && e.stack) || e) + "\n"); } catch {}
    if (SELFTEST) { try { fs.writeFileSync(path.join(__dirname, "selftest.log"), JSON.stringify({ ok: false, error: String(e) }, null, 1), "utf-8"); } catch {} }
    app.quit();
  });
}
