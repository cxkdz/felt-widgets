// High-integrity per-launch bridge for Explorer desktop window layering.
// The Electron UI runs at Low integrity on this machine and cannot reparent
// its own HWND to Explorer. scripts/launch.cjs owns this service at High.
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const WINDOW_TITLE = "Felt Board 毛毡板桌面";
const INPUT_WINDOW_TITLE = "Felt Board Input Overlay";
const WINDOW_CLASS = "Chrome_WidgetWin_1";
const WM_SPAWN_WORKERW = 0x052c;
const GWL_STYLE = -16;
const WS_CHILD = 0x40000000n;
const WS_POPUP = 0x80000000n;

function findUnobstructedControlPosition(bounds, icons, width, height, clearance = 6) {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height, width, height, clearance].every(Number.isFinite) ||
      bounds.width <= 0 || bounds.height <= 0 || width < bounds.width || height < bounds.height || clearance < 0 || !Array.isArray(icons)) return null;
  const maxX = width - bounds.width, maxY = height - bounds.height;
  const clamp = (value, maximum) => Math.max(0, Math.min(maximum, Math.round(value)));
  const original = { x: clamp(bounds.x, maxX), y: clamp(bounds.y, maxY) };
  const obstacles = icons.filter(rect => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0)
    .sort((a, b) => a.x - b.x);
  const overlaps = (position, icon) => position.x < icon.x + icon.width + clearance && position.x + bounds.width + clearance > icon.x &&
    position.y < icon.y + icon.height + clearance && position.y + bounds.height + clearance > icon.y;
  if (!obstacles.some(icon => overlaps(original, icon))) return original;
  const rows = new Set([original.y, 0, maxY]);
  for (const icon of obstacles) {
    rows.add(clamp(icon.y - bounds.height - clearance, maxY));
    rows.add(clamp(icon.y + icon.height + clearance, maxY));
  }
  let best = null, distance = Infinity;
  const consider = (left, right, y) => {
    if (right < left || left > maxX || right < 0) return;
    const x = Math.max(left, Math.min(right, original.x));
    const score = (x - original.x) ** 2 + (y - original.y) ** 2;
    if (score < distance || score === distance && (y > best.y || y === best.y && x > best.x)) { best = { x, y }; distance = score; }
  };
  // Sweep icon edges by row and merge their forbidden horizontal intervals.
  // This avoids a quadratic candidate grid for desktops with many icons.
  for (const y of rows) {
    let cursor = 0;
    for (const icon of obstacles) {
      if (y >= icon.y + icon.height + clearance || y + bounds.height + clearance <= icon.y) continue;
      const left = icon.x - bounds.width - clearance, right = icon.x + icon.width + clearance;
      if (right <= cursor) continue;
      if (left >= cursor) consider(cursor, Math.min(maxX, left), y);
      cursor = Math.max(cursor, right);
      if (cursor > maxX) break;
    }
    if (cursor <= maxX) consider(cursor, maxX, y);
  }
  return best;
}

function createWindowsNative() {
  if (process.platform !== "win32") throw new Error("桌面壁纸层仅支持 Windows");
  const koffi = require("koffi");
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const gdi32 = koffi.load("gdi32.dll");
  const api = {
    SetWindowPos: user32.func("bool __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int cx, int cy, uint flags)"),
    SetParent: user32.func("intptr __stdcall SetParent(intptr child, intptr parent)"),
    GetParent: user32.func("intptr __stdcall GetParent(intptr hwnd)"),
    GetWindowLongPtrW: user32.func("intptr __stdcall GetWindowLongPtrW(intptr hwnd, int index)"),
    SetWindowLongPtrW: user32.func("intptr __stdcall SetWindowLongPtrW(intptr hwnd, int index, intptr value)"),
    FindWindowW: user32.func("intptr __stdcall FindWindowW(str16 cls, str16 name)"),
    FindWindowExW: user32.func("intptr __stdcall FindWindowExW(intptr parent, intptr childAfter, str16 cls, str16 name)"),
    GetShellWindow: user32.func("intptr __stdcall GetShellWindow()"),
    GetWindow: user32.func("intptr __stdcall GetWindow(intptr hwnd, uint cmd)"),
    IsWindow: user32.func("bool __stdcall IsWindow(intptr hwnd)"),
    IsWindowVisible: user32.func("bool __stdcall IsWindowVisible(intptr hwnd)"),
    GetClassNameW: user32.func("int __stdcall GetClassNameW(intptr hwnd, void* buf, int n)"),
    GetWindowThreadProcessId: user32.func("uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, void* pid)"),
    GetClientRect: user32.func("bool __stdcall GetClientRect(intptr hwnd, void* rect)"),
    GetWindowRect: user32.func("bool __stdcall GetWindowRect(intptr hwnd, void* rect)"),
    ClientToScreen: user32.func("bool __stdcall ClientToScreen(intptr hwnd, void* point)"),
    SetWindowRgn: user32.func("int __stdcall SetWindowRgn(intptr hwnd, intptr region, bool redraw)"),
    SendMessageW: user32.func("intptr __stdcall SendMessageW(intptr hwnd, uint msg, uintptr wParam, intptr lParam)"),
    SendMessageTimeoutW: user32.func("intptr __stdcall SendMessageTimeoutW(intptr hwnd, uint msg, uintptr wParam, intptr lParam, uint flags, uint timeout, void* result)"),
    CreateRectRgn: gdi32.func("intptr __stdcall CreateRectRgn(int left, int top, int right, int bottom)"),
    CombineRgn: gdi32.func("int __stdcall CombineRgn(intptr dest, intptr src1, intptr src2, int mode)"),
    DeleteObject: gdi32.func("bool __stdcall DeleteObject(intptr object)"),
    OpenProcess: kernel32.func("intptr __stdcall OpenProcess(uint access, bool inherit, uint pid)"),
    VirtualAllocEx: kernel32.func("intptr __stdcall VirtualAllocEx(intptr process, intptr address, uint64 size, uint type, uint protect)"),
    VirtualFreeEx: kernel32.func("bool __stdcall VirtualFreeEx(intptr process, intptr address, uint64 size, uint type)"),
    WriteProcessMemory: kernel32.func("bool __stdcall WriteProcessMemory(intptr process, intptr address, void* buffer, uint64 size, void* written)"),
    ReadProcessMemory: kernel32.func("bool __stdcall ReadProcessMemory(intptr process, intptr address, void* buffer, uint64 size, void* read)"),
    CloseHandle: kernel32.func("bool __stdcall CloseHandle(intptr handle)"),
    PostMessageW: user32.func("bool __stdcall PostMessageW(intptr hwnd, uint msg, uintptr wParam, intptr lParam)"),
    GetLastError: kernel32.func("uint32 __stdcall GetLastError()"),
    SetLastError: kernel32.func("void __stdcall SetLastError(uint32 error)"),
  };
  // Koffi maps intptr to a JS number on Windows. Normalize HWNDs at this
  // boundary so bridge state never mixes number 0 with BigInt 0n.
  const toHwnd = value => BigInt(value || 0);
  const toNativeHandle = value => Number(value || 0n);
  const SWP_NOMOVE = 0x1, SWP_NOSIZE = 0x2, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20;
  const HWND_TOP = 0n, HWND_TOPMOST = -1n;
  const LVM_GETITEMCOUNT = 0x1004, LVM_GETITEMRECT = 0x100e;
  const SMTO_ABORTIFHUNG = 0x2, PROCESS_VM_OPERATION = 0x8, PROCESS_VM_READ = 0x10,
    PROCESS_VM_WRITE = 0x20, PROCESS_QUERY_INFORMATION = 0x400;
  const MEM_COMMIT_RESERVE = 0x3000, MEM_RELEASE = 0x8000, PAGE_READWRITE = 0x04;
  const RGN_OR = 2, RGN_DIFF = 4;
  let spawnRequestedAt = 0;

  const className = hwnd => {
    try { const b = Buffer.alloc(512); const n = api.GetClassNameW(hwnd, b, 256); return b.toString("ucs2", 0, n * 2); }
    catch { return ""; }
  };
  function findWindow(pid, title = WINDOW_TITLE) {
    const hwnd = api.FindWindowW(WINDOW_CLASS, title);
    if (!hwnd || !api.IsWindow(hwnd)) return 0n;
    const actual = Buffer.alloc(4);
    api.GetWindowThreadProcessId(hwnd, actual);
    return actual.readUInt32LE(0) === Number(pid) ? toHwnd(hwnd) : 0n;
  }
  function findProgman() { return toHwnd(api.FindWindowW("Progman", null)); }
  function showDesktopContextMenu(x, y) {
    const fail = (reason, message) => ({ ok: false, dispatched: false, reason, ...(message ? { message } : {}) });
    if (![x, y].every(value => Number.isInteger(value) && value >= -32768 && value <= 32767) || x === -1 && y === -1) {
      return fail("invalid-point", "桌面菜单坐标必须是有效的物理屏幕坐标");
    }
    // Resolve only the actual shell's fixed desktop chain. The caller can
    // provide neither a window handle nor an arbitrary Windows message.
    const shell = toHwnd(api.GetShellWindow()), progman = findProgman();
    if (!shell || shell !== progman || !api.IsWindow(toNativeHandle(progman))) return fail("desktop-window-not-ready");
    const defView = api.FindWindowExW(toNativeHandle(progman), 0, "SHELLDLL_DefView", null);
    const list = defView && api.FindWindowExW(defView, 0, "SysListView32", "FolderView");
    if (!defView || !list || !api.IsWindow(defView) || !api.IsWindow(list) ||
        toHwnd(api.GetParent(defView)) !== progman || toHwnd(api.GetParent(list)) !== toHwnd(defView)) return fail("desktop-view-not-found");
    const pid = hwnd => { const bytes = Buffer.alloc(4); api.GetWindowThreadProcessId(toNativeHandle(hwnd), bytes); return bytes.readUInt32LE(0); };
    const shellPid = pid(progman);
    if (!shellPid || pid(defView) !== shellPid || pid(list) !== shellPid) return fail("desktop-owner-mismatch");
    const rect = Buffer.alloc(16);
    if (!api.GetWindowRect(list, rect)) return fail("desktop-bounds-failed", "无法读取桌面范围，Win32=" + api.GetLastError());
    const left = rect.readInt32LE(0), top = rect.readInt32LE(4), right = rect.readInt32LE(8), bottom = rect.readInt32LE(12);
    if (right <= left || bottom <= top || x < left || x >= right || y < top || y >= bottom) return fail("outside-desktop");
    // WM_CONTEXTMENU packs signed 16-bit SCREEN coordinates. (-1,-1) is
    // reserved by Windows for a keyboard invocation, and is rejected above.
    const position = (x & 0xffff) | ((y & 0xffff) << 16);
    api.SetLastError(0);
    if (!api.PostMessageW(list, 0x007b, list, position)) return fail("context-menu-post-failed", "桌面菜单消息派发失败，Win32=" + api.GetLastError());
    return { ok: true, dispatched: true };
  }
  function getDesktopIconRects() {
    const progman = findProgman();
    const defView = progman && api.FindWindowExW(toNativeHandle(progman), 0, "SHELLDLL_DefView", null);
    const list = defView && api.FindWindowExW(defView, 0, "SysListView32", "FolderView");
    if (!list) throw new Error("Explorer 桌面图标列表不可用");
    const count = Number(api.SendMessageW(list, LVM_GETITEMCOUNT, 0, 0));
    if (!Number.isInteger(count) || count < 0 || count > 2048) throw new Error("Explorer 桌面图标数量无效");
    if (!count) return [];
    const pidBuffer = Buffer.alloc(4);
    api.GetWindowThreadProcessId(list, pidBuffer);
    const process = api.OpenProcess(PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_QUERY_INFORMATION, false, pidBuffer.readUInt32LE(0));
    if (!process) throw new Error("无法读取 Explorer 桌面图标位置，Win32=" + api.GetLastError());
    let remote = 0;
    try {
      remote = api.VirtualAllocEx(process, 0, 16, MEM_COMMIT_RESERVE, PAGE_READWRITE);
      if (!remote) throw new Error("无法分配桌面图标查询缓冲区，Win32=" + api.GetLastError());
      const origin = Buffer.alloc(8);
      if (!api.ClientToScreen(list, origin)) throw new Error("无法读取桌面图标屏幕位置");
      const offsetX = origin.readInt32LE(0), offsetY = origin.readInt32LE(4);
      const rects = [];
      for (let index = 0; index < count; index++) {
        const rect = Buffer.alloc(16), written = Buffer.alloc(8), result = Buffer.alloc(8), read = Buffer.alloc(8);
        // LVM_GETITEMRECT reads the RECT in Explorer's address space.
        // left=LVIR_BOUNDS (0) requests the complete icon+label hit rectangle.
        rect.writeInt32LE(0, 0);
        if (!api.WriteProcessMemory(process, remote, rect, 16, written) ||
            !api.SendMessageTimeoutW(list, LVM_GETITEMRECT, index, remote, SMTO_ABORTIFHUNG, 40, result) ||
            !api.ReadProcessMemory(process, remote, rect, 16, read)) {
          throw new Error("无法读取第 " + (index + 1) + " 个桌面图标位置");
        }
        const left = rect.readInt32LE(0) + offsetX, top = rect.readInt32LE(4) + offsetY;
        const right = rect.readInt32LE(8) + offsetX, bottom = rect.readInt32LE(12) + offsetY;
        if (right > left && bottom > top) rects.push({ x: left, y: top, width: right - left, height: bottom - top });
      }
      return rects;
    } finally {
      if (remote) api.VirtualFreeEx(process, remote, 0, MEM_RELEASE);
      api.CloseHandle(process);
    }
  }
  function setInputRegion(hwnd, width, height, widgetRects, iconRects) {
    const region = api.CreateRectRgn(0, 0, 0, 0);
    if (!region) throw new Error("无法创建组件命中区域");
    let owned = true;
    try {
      const addRect = (rect, mode) => {
        const left = Math.max(0, Math.floor(rect.x));
        const top = Math.max(0, Math.floor(rect.y));
        const right = Math.min(width, Math.ceil(rect.x + rect.width));
        const bottom = Math.min(height, Math.ceil(rect.y + rect.height));
        if (right <= left || bottom <= top) return;
        const part = api.CreateRectRgn(left, top, right, bottom);
        if (!part) throw new Error("无法创建组件命中区域片段");
        try {
          if (!api.CombineRgn(region, region, part, mode)) throw new Error("无法合并组件命中区域");
        } finally { api.DeleteObject(part); }
      };
      for (const rect of widgetRects) addRect(rect, RGN_OR);
      for (const rect of iconRects) addRect(rect, RGN_DIFF);
      if (!api.SetWindowRgn(toNativeHandle(hwnd), region, true)) throw new Error("无法应用组件命中区域，Win32=" + api.GetLastError());
      owned = false; // SetWindowRgn takes ownership after success.
    } finally { if (owned) api.DeleteObject(region); }
  }
  function clearWindowRegion(hwnd) {
    api.SetLastError(0);
    if (!api.SetWindowRgn(toNativeHandle(hwnd), 0, true)) throw new Error("无法清除窗口命中区域，Win32=" + api.GetLastError());
  }
  function attachInputOverlay(hwnd, width, height, widgetRects, iconRects) {
    const progman = findProgman();
    if (!progman) throw new Error("Explorer 桌面窗口不可用");
    hwnd = toNativeHandle(hwnd); const host = toNativeHandle(progman);
    if (toHwnd(api.GetParent(hwnd)) !== toHwnd(host)) {
      setChildStyle(hwnd, true);
      api.SetLastError(0); api.SetParent(hwnd, host);
      if (toHwnd(api.GetParent(hwnd)) !== toHwnd(host)) throw new Error("无法把输入层挂到 Explorer 桌面，Win32=" + api.GetLastError());
    }
    setBounds(hwnd, host, width, height);
    setInputRegion(hwnd, width, height, widgetRects, iconRects);
    return toHwnd(host);
  }
  function findHost() {
    const progman = api.FindWindowW("Progman", null);
    if (!progman) return 0n;
    const defView = api.FindWindowExW(progman, 0n, "SHELLDLL_DefView", null);
    if (defView) {
      let host = api.FindWindowExW(progman, defView, "WorkerW", null);
      let guard = 0;
      while (host && guard++ < 64) {
        const hasIcons = !!api.FindWindowExW(host, 0n, "SHELLDLL_DefView", null);
        if (!hasIcons && api.IsWindow(host) && api.IsWindowVisible(host)) return toHwnd(host);
        host = api.FindWindowExW(progman, host, "WorkerW", null);
      }
    }
    // Create a host only when none exists, rate-limited while Explorer starts.
    const now = Date.now();
    if (now - spawnRequestedAt >= 15000) {
      spawnRequestedAt = now;
      try { api.PostMessageW(progman, WM_SPAWN_WORKERW, 0, 0n); } catch {}
    }
    return 0n;
  }
  function setChildStyle(hwnd, child) {
    hwnd = toNativeHandle(hwnd);
    const old = BigInt(api.GetWindowLongPtrW(hwnd, GWL_STYLE));
    const next = child ? ((old & ~WS_POPUP) | WS_CHILD) : ((old & ~WS_CHILD) | WS_POPUP);
    api.SetLastError(0);
    api.SetWindowLongPtrW(hwnd, GWL_STYLE, next);
    const applied = BigInt(api.GetWindowLongPtrW(hwnd, GWL_STYLE));
    const ok = child ? !!(applied & WS_CHILD) : !(applied & WS_CHILD);
    if (!ok) throw new Error("无法切换桌面窗口样式，Win32=" + api.GetLastError());
  }
  function setBounds(hwnd, parent, width, height) {
    const rect = Buffer.alloc(16);
    if (!api.GetClientRect(toNativeHandle(parent), rect)) throw new Error("无法读取桌面壁纸层尺寸");
    const parentWidth = rect.readInt32LE(8), parentHeight = rect.readInt32LE(12);
    const w = Math.min(width, parentWidth), h = Math.min(height, parentHeight);
    if (!api.SetWindowPos(toNativeHandle(hwnd), toNativeHandle(HWND_TOP), 0, 0, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED)) throw new Error("无法调整桌面窗口尺寸，Win32=" + api.GetLastError());
  }
  return {
    findWindow, findHost, findProgman, getDesktopIconRects, showDesktopContextMenu,
    isWindow: hwnd => !!api.IsWindow(toNativeHandle(hwnd)),
    getWindowPid(hwnd) {
      const pid = Buffer.alloc(4);
      api.GetWindowThreadProcessId(toNativeHandle(hwnd), pid);
      return pid.readUInt32LE(0);
    },
    getParent: hwnd => toHwnd(api.GetParent(toNativeHandle(hwnd))),
    attachInputOverlay,
    setInputRegion,
    clearWindowRegion,
    attach(hwnd, host, width, height) {
      hwnd = toNativeHandle(hwnd);
      host = toNativeHandle(host);
      setChildStyle(hwnd, true);
      api.SetLastError(0);
      api.SetParent(hwnd, host);
      if (toHwnd(api.GetParent(hwnd)) !== toHwnd(host)) {
        const error = api.GetLastError();
        try { api.SetParent(hwnd, 0); setChildStyle(hwnd, false); } catch {}
        throw new Error("Explorer 拒绝挂载桌面窗口，Win32=" + error);
      }
      try { setBounds(hwnd, host, width, height); }
      catch (error) {
        try { api.SetParent(hwnd, 0); setChildStyle(hwnd, false); } catch {}
        throw error;
      }
    },
    detach(hwnd) {
      hwnd = toNativeHandle(hwnd);
      setChildStyle(hwnd, false);
      api.SetLastError(0);
      api.SetParent(hwnd, 0);
      if (toHwnd(api.GetParent(hwnd)) !== 0n) throw new Error("无法退出桌面壁纸层，Win32=" + api.GetLastError());
      if (!api.SetWindowPos(hwnd, toNativeHandle(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED)) {
        throw new Error("无法进入组件交互层，Win32=" + api.GetLastError());
      }
    },
  };
}

function createDesktopLayerBridge({ native = createWindowsNative(), token = crypto.randomBytes(32).toString("hex"), intervalMs = 1200 } = {}) {
  const toHwnd = value => {
    try { return BigInt(value || 0); } catch { return 0n; }
  };
  let ownerPid = 0, mode = "wallpaper", attachedHwnd = 0n, attachedHost = 0n, lastWidth = 0, lastHeight = 0, lastError = "";
  let inputHwnd = 0n, inputHost = 0n, inputEnabled = false;
  let inputWidth = 0, inputHeight = 0, appliedInputWidth = 0, appliedInputHeight = 0;
  let inputRects = [], inputControlBounds = null, iconRects = [], lastIconQueryAt = 0, lastInputRegionSignature = "";
  let lastLogged = "";
  let tickBusy = false, closed = false, server = null, monitor = null, url = "";
  const ICON_REFRESH_MS = 900;
  const isLoopback = address => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  function logOnce(key, message) {
    if (key === lastLogged) return;
    lastLogged = key;
    try {
      const logFile = process.env?.FELT_DATA_DIR ? require("./runtime-paths").getRuntimePaths().logFile : path.join(__dirname, "run-error.log");
      fs.appendFileSync(logFile, new Date().toISOString() + " desktop-bridge: " + message + "\n");
    } catch {}
  }

  function clearInputOverlay() {
    inputEnabled = false;
    if (!inputHwnd || !native.isWindow?.(inputHwnd)) return { ok: true, mode: "input-overlay-off", attached: false };
    try { native.setInputRegion(inputHwnd, inputWidth || lastWidth, inputHeight || lastHeight, [], []); lastInputRegionSignature = ""; }
    catch (error) { return { ok: false, mode: "input-overlay-off", attached: false, reason: "input-overlay-clear-failed", message: error.message }; }
    return { ok: true, mode: "input-overlay-off", attached: false, hwnd: String(inputHwnd) };
  }

  function applyInputOverlay() {
    if (!inputEnabled) return { ok: true, mode: "input-overlay", attached: false };
    if (closed || !ownerPid) return { ok: false, mode: "input-overlay", attached: false, reason: "window-not-ready" };
    if (mode !== "wallpaper") return { ok: false, mode: "input-overlay", attached: false, reason: "wallpaper-mode-required" };
    let hwnd = 0n, host = 0n;
    try {
      const known = inputHwnd && native.isWindow(inputHwnd) &&
        (typeof native.getWindowPid !== "function" || Number(native.getWindowPid(inputHwnd)) === ownerPid)
        ? inputHwnd : 0n;
      hwnd = toHwnd(known || native.findWindow(ownerPid, INPUT_WINDOW_TITLE));
      if (!hwnd) return { ok: false, mode: "input-overlay", attached: false, reason: "input-window-not-found" };
      inputHwnd = hwnd;
      if (Date.now() - lastIconQueryAt >= ICON_REFRESH_MS || !lastIconQueryAt) {
        iconRects = native.getDesktopIconRects();
        lastIconQueryAt = Date.now();
      }
      if (!Array.isArray(iconRects)) throw new Error("Explorer 桌面图标位置无效");
      host = toHwnd(native.findProgman());
      if (!host) return { ok: false, mode: "input-overlay", attached: false, reason: "desktop-window-not-ready" };
      const width = inputWidth, height = inputHeight;
      const needsAttach = toHwnd(native.getParent(hwnd)) !== host || inputHost !== host || inputWidth !== appliedInputWidth || inputHeight !== appliedInputHeight;
      const signature = JSON.stringify([width, height, inputRects, iconRects]);
      if (needsAttach) {
        if (typeof native.attachInputOverlay !== "function") throw new Error("输入层原生桥接不可用");
        const attachedHost = toHwnd(native.attachInputOverlay(hwnd, width, height, inputRects, iconRects));
        if (attachedHost !== host || toHwnd(native.getParent(hwnd)) !== host) throw new Error("输入层未能挂到桌面图标层上方");
        inputHost = host;
        appliedInputWidth = width; appliedInputHeight = height;
        lastInputRegionSignature = signature;
      } else if (signature !== lastInputRegionSignature) {
        native.setInputRegion(hwnd, width, height, inputRects, iconRects);
        lastInputRegionSignature = signature;
      }
      lastError = "";
      return { ok: true, mode: "input-overlay", attached: true, hwnd: String(hwnd), host: String(host), iconCount: iconRects.length,
        ...(inputControlBounds ? { controlPosition: findUnobstructedControlPosition(inputControlBounds, iconRects, width, height) } : {}) };
    } catch (error) {
      lastError = error.message;
      try { if (hwnd && native.setInputRegion) native.setInputRegion(hwnd, inputWidth, inputHeight, [], []); } catch {}
      lastInputRegionSignature = "";
      logOnce("input-overlay-failed-" + String(hwnd) + "-" + error.message, "input overlay failed hwnd=" + hwnd + " reason=" + error.message);
      return { ok: false, mode: "input-overlay", attached: false, reason: "input-overlay-failed", message: lastError };
    }
  }

  function apply(width = lastWidth, height = lastHeight) {
    if (closed || tickBusy || !ownerPid) return { ok: false, mode, attached: false, reason: "window-not-ready" };
    tickBusy = true;
    let currentHwnd = 0n, currentHost = 0n;
    try {
      // FindWindow only enumerates top-level windows. Once SetParent attaches
      // Electron to WorkerW, its HWND becomes a child and disappears from that
      // search, so keep the verified handle and validate its live PID instead.
      const knownHwnd = attachedHwnd && native.isWindow(attachedHwnd) &&
        (typeof native.getWindowPid !== "function" || Number(native.getWindowPid(attachedHwnd)) === ownerPid)
        ? attachedHwnd : 0n;
      const hwnd = toHwnd(knownHwnd || native.findWindow(ownerPid));
      currentHwnd = hwnd;
      if (!hwnd) return { ok: false, mode, attached: false, reason: "window-not-found" };
      if (mode === "interaction") {
        clearInputOverlay();
        if (toHwnd(native.getParent(hwnd)) !== 0n || attachedHwnd !== hwnd) native.detach(hwnd);
        attachedHwnd = hwnd; attachedHost = 0n; lastError = "";
        return { ok: true, mode, attached: true, hwnd: String(hwnd) };
      }

      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        return { ok: false, mode, attached: false, reason: "size-not-ready" };
      }

      if (attachedHwnd === hwnd && attachedHost && native.isWindow(attachedHost) && toHwnd(native.getParent(hwnd)) === attachedHost) {
        return { ok: true, mode, attached: true, hwnd: String(hwnd), host: String(attachedHost) };
      }
      const host = toHwnd(native.findHost());
      currentHost = host;
      if (!host) { logOnce("no-host", "Explorer WorkerW host not ready; retrying without z-order changes"); return { ok: false, mode, attached: false, reason: "wallpaper-host-not-ready" }; }
      const existingParent = toHwnd(native.getParent(hwnd));
      if (existingParent !== host || attachedHost !== host || attachedHwnd !== hwnd || width !== lastWidth || height !== lastHeight) {
        // Use the host's actual client bounds; the app itself chooses its size
        // through Electron's primary display geometry before this call.
        if (native.clearWindowRegion) native.clearWindowRegion(hwnd);
        native.attach(hwnd, host, width, height);
        attachedHwnd = hwnd; attachedHost = host; lastWidth = width; lastHeight = height; lastError = "";
        logOnce("attached-" + String(hwnd) + "-" + String(host), "wallpaper attached hwnd=" + hwnd + " host=" + host + " size=" + width + "x" + height);
      }
      return { ok: true, mode, attached: true, hwnd: String(hwnd), host: String(host) };
    } catch (error) {
      lastError = error.message;
      logOnce("failed-" + currentHwnd + "-" + currentHost + "-" + error.message,
        "attach failed pid=" + ownerPid + " hwnd=" + currentHwnd + " host=" + currentHost + " reason=" + error.message);
      return { ok: false, mode, attached: false, reason: "native-layer-failed", message: lastError };
    } finally { tickBusy = false; }
  }

  function respond(res, status, value) {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, "cache-control": "no-store" });
    res.end(body);
  }
  async function listen() {
    if (server) return { url, token, close };
    server = http.createServer((req, res) => {
      if (!isLoopback(req.socket.remoteAddress) || req.method !== "POST" || req.url !== "/desktop-layer" || req.headers.origin || req.headers.authorization !== "Bearer " + token) {
        respond(res, 404, { ok: false, reason: "request-rejected" }); return;
      }
      let body = "", overflow = false;
      req.on("data", chunk => { body += chunk.toString("utf8"); if (body.length > 32768) overflow = true; });
      req.on("end", () => {
        if (overflow) { respond(res, 413, { ok: false, reason: "request-too-large" }); return; }
        let record;
        try { record = JSON.parse(body); } catch { respond(res, 400, { ok: false, reason: "invalid-json" }); return; }
        if (!record || typeof record !== "object" || Array.isArray(record) || Object.keys(record).some(key => !(record.mode === "context-menu" ? ["mode", "x", "y"] : record.mode === "input-overlay" ? ["mode", "width", "height", "regions", "controlBounds"] : ["mode", "width", "height", "regions"]).includes(key)) || !["wallpaper", "interaction", "check", "input-overlay", "input-overlay-off", "context-menu"].includes(record.mode)) {
          respond(res, 400, { ok: false, reason: "invalid-request" }); return;
        }
        if (record.mode === "context-menu") {
          if (![record.x, record.y].every(value => Number.isInteger(value) && value >= -32768 && value <= 32767) || record.x === -1 && record.y === -1) {
            respond(res, 400, { ok: false, mode: "context-menu", dispatched: false, reason: "invalid-point" }); return;
          }
          if (closed || !ownerPid) { respond(res, 200, { ok: false, mode: "context-menu", dispatched: false, reason: "window-not-ready" }); return; }
          if (typeof native.showDesktopContextMenu !== "function") { respond(res, 200, { ok: false, mode: "context-menu", dispatched: false, reason: "context-menu-unavailable" }); return; }
          try {
            const result = native.showDesktopContextMenu(record.x, record.y);
            respond(res, 200, result?.ok === true && result.dispatched === true
              ? { ok: true, mode: "context-menu", dispatched: true }
              : { ok: false, mode: "context-menu", dispatched: false, reason: result?.reason || "context-menu-failed", ...(result?.message ? { message: result.message } : {}) });
          } catch (error) { respond(res, 200, { ok: false, mode: "context-menu", dispatched: false, reason: "context-menu-failed", message: error.message }); }
          return;
        }
        if (["wallpaper", "input-overlay"].includes(record.mode) && (!Number.isInteger(record.width) || !Number.isInteger(record.height) || record.width < 1 || record.width > 8192 || record.height < 1 || record.height > 8192)) {
          respond(res, 400, { ok: false, reason: "invalid-size" }); return;
        }
        if (record.mode === "input-overlay" && (!Array.isArray(record.regions) || record.regions.length > 256 || record.regions.some(rect =>
          !rect || typeof rect !== "object" || Array.isArray(rect) || Object.keys(rect).some(key => !["x", "y", "width", "height"].includes(key)) ||
          ![rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) || rect.x < 0 || rect.y < 0 || rect.width < 1 || rect.height < 1 ||
          rect.x + rect.width > record.width || rect.y + rect.height > record.height))) {
          respond(res, 400, { ok: false, reason: "invalid-regions" }); return;
        }
        if (record.mode === "input-overlay-off") {
          respond(res, 200, clearInputOverlay()); return;
        }
        if (record.mode === "input-overlay") {
          if (Object.prototype.hasOwnProperty.call(record, "controlBounds") && (!record.controlBounds || typeof record.controlBounds !== "object" || Array.isArray(record.controlBounds) ||
              Object.keys(record.controlBounds).some(key => !["x", "y", "width", "height"].includes(key)) ||
              ![record.controlBounds.x, record.controlBounds.y, record.controlBounds.width, record.controlBounds.height].every(Number.isInteger) ||
              record.controlBounds.x < 0 || record.controlBounds.y < 0 || record.controlBounds.width < 1 || record.controlBounds.height < 1 ||
              record.controlBounds.x + record.controlBounds.width > record.width || record.controlBounds.y + record.controlBounds.height > record.height)) {
            respond(res, 400, { ok: false, reason: "invalid-control-bounds" }); return;
          }
          inputWidth = record.width; inputHeight = record.height; inputRects = record.regions; inputControlBounds = record.controlBounds || null; inputEnabled = true;
          respond(res, 200, applyInputOverlay()); return;
        }
        if (record.mode !== "check") mode = record.mode;
        respond(res, 200, apply(record.width ?? lastWidth, record.height ?? lastHeight));
      });
    });
    server.on("clientError", (_error, socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    url = "http://127.0.0.1:" + server.address().port;
    monitor = setInterval(() => { apply(); if (inputEnabled && mode === "wallpaper") applyInputOverlay(); }, intervalMs);
    monitor.unref?.();
    return { url, token, close };
  }
  function setOwnerPid(pid) { ownerPid = Number.isInteger(Number(pid)) ? Number(pid) : 0; }
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(monitor); monitor = null;
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    server = null;
    // Do not detach/reparent during shutdown: Electron is exiting and Explorer
    // owns this desktop relationship.
  }
  return { listen, setOwnerPid, close, getState: () => ({ ownerPid, mode, attachedHwnd: String(attachedHwnd), attachedHost: String(attachedHost), inputHwnd: String(inputHwnd), inputHost: String(inputHost), inputEnabled, lastError }) };
}

module.exports = { createDesktopLayerBridge, createWindowsNative, findUnobstructedControlPosition };
