// Owns one uniquely named Wallpaper Engine pop-out. Never changes a monitor
// wallpaper or terminates Wallpaper Engine. The ordinary-Node launcher hosts it.
const fs = require("node:fs");
const path = require("node:path").win32;
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const MAX_OPERATION_MS = 8000;
const failure = (error, message) => ({ ok: false, error, message });
const validPid = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const validHwnd = value => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
const localAbsolute = value => typeof value === "string" && value.length < 32760 && /^[a-z]:[\\/]/i.test(value) && !value.includes("\0");
const canonical = value => path.normalize(value).toLowerCase();
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".m4v", ".mov", ".ogv"]);

function validBounds(bounds) {
  return !!bounds && typeof bounds === "object" && !Array.isArray(bounds) &&
    Object.keys(bounds).length === 4 && ["x", "y", "width", "height"].every(key => Number.isInteger(bounds[key])) &&
    bounds.x >= 0 && bounds.y >= 0 && bounds.x <= 131072 && bounds.y <= 131072 &&
    bounds.width > 0 && bounds.height > 0 && bounds.width <= 32768 && bounds.height <= 32768;
}

function validPackageHeader(buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  // WE packages start with an LE string length and then PKGV0001, etc.
  // Some standalone packages omit the length prefix.
  if (/^PKGV\d{4}/.test(buffer.subarray(0, 16).toString("ascii"))) return true;
  if (buffer.length < 12) return false;
  const length = buffer.readUInt32LE(0);
  return length >= 8 && length <= 32 && /^PKGV\d{4}/.test(buffer.subarray(4, 4 + length).toString("ascii"));
}

function validVideoHeader(buffer, extension) {
  if (!Buffer.isBuffer(buffer) || typeof extension !== "string") return false;
  const ext = extension.toLowerCase();
  if ([".mp4", ".m4v", ".mov"].includes(ext)) {
    return buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp";
  }
  if (ext === ".webm") return buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (ext === ".ogv") return buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "OggS";
  return false;
}

function readHeader(file, fsApi, count = 40) {
  const fd = fsApi.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(count);
    return buffer.subarray(0, fsApi.readSync(fd, buffer, 0, count, 0));
  } finally { fsApi.closeSync(fd); }
}

function inspectPaths(enginePath, playPath, fsApi = fs) {
  if (!localAbsolute(enginePath) || !/^wallpaper(?:32|64)\.exe$/i.test(path.basename(enginePath))) {
    return failure("invalid-engine", "只能使用本机 Wallpaper Engine 的 wallpaper32.exe 或 wallpaper64.exe。");
  }
  if (!localAbsolute(playPath)) return failure("invalid-project", "请选择本机的 Wallpaper Engine 场景、场景包或兼容播放视频。");
  try {
    enginePath = fsApi.realpathSync(enginePath);
    playPath = fsApi.realpathSync(playPath);
    if (!localAbsolute(playPath)) return failure("invalid-project", "壁纸兼容播放仅支持本机文件。");
    if (!localAbsolute(enginePath) || !/^wallpaper(?:32|64)\.exe$/i.test(path.basename(enginePath)) ||
        !fsApi.statSync(enginePath).isFile() || readHeader(enginePath, fsApi, 2).toString("ascii") !== "MZ") {
      return failure("invalid-engine", "Wallpaper Engine 可执行文件无效。");
    }
    const root = path.dirname(enginePath);
    if (!fsApi.statSync(path.join(root, "assets")).isDirectory() || !fsApi.statSync(path.join(root, "ui")).isDirectory()) {
      return failure("invalid-engine", "请选择完整安装目录中的 Wallpaper Engine 引擎。");
    }
    if (!fsApi.statSync(playPath).isFile()) return failure("invalid-project", "壁纸项目文件不存在。");
    const extension = path.extname(playPath).toLowerCase();
    if (VIDEO_EXTENSIONS.has(extension)) {
      if (!validVideoHeader(readHeader(playPath, fsApi), extension)) {
        return failure("invalid-video", "视频扩展名与容器格式不符，无法交给 Wallpaper Engine 兼容播放。");
      }
    } else if (/\.pkg$/i.test(playPath)) {
      if (!validPackageHeader(readHeader(playPath, fsApi))) return failure("invalid-project", "场景包不是有效的 PKGV 格式。");
    } else if (path.basename(playPath).toLowerCase() === "project.json") {
      if (fsApi.statSync(playPath).size > 1024 * 1024) return failure("invalid-project", "壁纸项目描述文件过大。");
      const project = JSON.parse(fsApi.readFileSync(playPath, "utf8"));
      if (project?.type?.toLowerCase() !== "scene" || typeof project.file !== "string" ||
          !/\.(?:json|pkg)$/i.test(project.file) || /^(?:[a-z]:|[\\/])/i.test(project.file)) {
        return failure("unsupported-type", "项目入口只接受 Scene 场景；视频兼容播放需选择原始视频文件。");
      }
      const folder = path.dirname(playPath), referenced = path.resolve(folder, project.file);
      if (referenced !== folder && !referenced.startsWith(folder + path.sep)) return failure("invalid-project", "场景路径超出了所选项目目录。");
      const packed = path.join(folder, "scene.pkg");
      if (!fsApi.existsSync(referenced) && !(fsApi.existsSync(packed) && validPackageHeader(readHeader(packed, fsApi)))) {
        return failure("invalid-project", "项目中的场景文件和 scene.pkg 均不可用。");
      }
    } else return failure("unsupported-type", "只支持 Scene project.json、有效 .pkg 场景包或 mp4/webm/m4v/mov/ogv 视频。");
    return { ok: true, enginePath, playPath };
  } catch { return failure("invalid-project", "无法读取引擎或场景项目，请确认文件仍在本机且可以访问。"); }
}

function buildOpenArguments(playPath, windowName, bounds) {
  return ["-control", "openWallpaper", "-file", playPath, "-playInWindow", windowName,
    "-width", String(bounds.width), "-height", String(bounds.height), "-x", "-10000", "-y", "-10000", "-borderless"];
}
const buildCloseArguments = windowName => ["-control", "closeWallpaper", "-location", windowName];

let defaultNative;
function createWin32Native() {
  if (defaultNative) return defaultNative;
  const koffi = require("koffi"), user32 = koffi.load("user32.dll"), kernel32 = koffi.load("kernel32.dll");
  const IsWindow = user32.func("bool __stdcall IsWindow(intptr hwnd)");
  const GetParent = user32.func("intptr __stdcall GetParent(intptr hwnd)");
  const GetWindowTextW = user32.func("int __stdcall GetWindowTextW(intptr hwnd, void *text, int count)");
  const GetWindowThreadProcessId = user32.func("uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, _Out_ uint32 *pid)");
  const EnumProc = koffi.proto("bool __stdcall FeltWallpaperEnumProc(intptr hwnd, intptr data)");
  const EnumWindows = user32.func("bool __stdcall EnumWindows(FeltWallpaperEnumProc *callback, intptr data)");
  const GetWindowLongPtr = user32.func("intptr __stdcall GetWindowLongPtrW(intptr hwnd, int index)");
  const SetWindowLongPtr = user32.func("intptr __stdcall SetWindowLongPtrW(intptr hwnd, int index, intptr value)");
  const SetParent = user32.func("intptr __stdcall SetParent(intptr child, intptr parent)");
  const SetWindowPos = user32.func("bool __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int width, int height, uint32 flags)");
  const ShowWindow = user32.func("bool __stdcall ShowWindow(intptr hwnd, int command)");
  const PostMessage = user32.func("bool __stdcall PostMessageW(intptr hwnd, uint32 message, uintptr wParam, intptr lParam)");
  const GetWindowRect = user32.func("bool __stdcall GetWindowRect(intptr hwnd, void *rect)");
  const ScreenToClient = user32.func("bool __stdcall ScreenToClient(intptr hwnd, void *point)");
  const OpenProcess = kernel32.func("intptr __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)");
  const QueryImage = kernel32.func("bool __stdcall QueryFullProcessImageNameW(intptr process, uint32 flags, void *name, _Inout_ uint32 *size)");
  const CloseHandle = kernel32.func("bool __stdcall CloseHandle(intptr handle)");
  const SetLastError = kernel32.func("void __stdcall SetLastError(uint32 error)");
  const GetLastError = kernel32.func("uint32 __stdcall GetLastError()");
  let SetThreadDpi;
  try { SetThreadDpi = user32.func("intptr __stdcall SetThreadDpiAwarenessContext(intptr context)"); } catch {}
  function physical(fn) {
    let previous;
    try { if (SetThreadDpi) previous = SetThreadDpi(-4n); return fn(); }
    finally { if (previous) SetThreadDpi(previous); }
  }
  function title(hwnd) {
    const buffer = Buffer.alloc(2048), length = GetWindowTextW(BigInt(hwnd), buffer, 1024);
    return buffer.toString("utf16le", 0, length * 2);
  }
  function pid(hwnd) { const out = [0]; GetWindowThreadProcessId(BigInt(hwnd), out); return out[0]; }
  function processPath(processId) {
    const handle = OpenProcess(0x1000, false, processId);
    if (!handle) return "";
    try { const name = Buffer.alloc(65536), size = [32768]; return QueryImage(handle, 0, name, size) ? name.toString("utf16le", 0, size[0] * 2) : ""; }
    finally { CloseHandle(handle); }
  }
  function move(hwnd, bounds) {
    return physical(() => {
      if (!SetWindowPos(BigInt(hwnd), 0n, bounds.x, bounds.y, bounds.width, bounds.height, 0x10 | 0x20 | 0x40)) throw Error("无法设置场景窗口位置：" + GetLastError());
      ShowWindow(BigInt(hwnd), 4);
    });
  }
  defaultNative = {
    isWindow: hwnd => IsWindow(BigInt(hwnd)), getPid: pid, getTitle: title, getProcessPath: processPath,
    getParent: hwnd => String(GetParent(BigInt(hwnd))),
    findWindows(windowName) {
      const matches = [];
      EnumWindows(hwnd => { if (title(hwnd) === windowName) matches.push(String(hwnd)); return true; }, 0n);
      return matches;
    },
    embed(hwnd, parentHwnd, bounds) {
      physical(() => {
        const child = BigInt(hwnd), parent = BigInt(parentHwnd);
        const style = BigInt.asUintN(32, BigInt(GetWindowLongPtr(child, -16)));
        SetLastError(0);
        SetWindowLongPtr(child, -16, (style & ~0x80cf0000n) | 0x40000000n);
        if (GetLastError()) throw Error("无法去除场景窗口边框：" + GetLastError());
        const exstyle = BigInt.asUintN(32, BigInt(GetWindowLongPtr(child, -20)));
        SetLastError(0);
        SetWindowLongPtr(child, -20, (exstyle & ~0x00040008n) | 0x08000080n);
        if (GetLastError()) throw Error("无法设置场景窗口属性：" + GetLastError());
        SetLastError(0); SetParent(child, parent);
        if (GetLastError() || String(GetParent(child)) !== String(parent)) throw Error("无法将场景嵌入毛毡板：" + GetLastError());
      });
      move(hwnd, bounds);
    },
    move,
    getBounds(hwnd, parentHwnd) {
      return physical(() => {
        const rect = Buffer.alloc(16), point = Buffer.alloc(8);
        if (!GetWindowRect(BigInt(hwnd), rect)) throw Error("无法核对场景窗口范围。");
        point.writeInt32LE(rect.readInt32LE(0), 0); point.writeInt32LE(rect.readInt32LE(4), 4);
        if (!ScreenToClient(BigInt(parentHwnd), point)) throw Error("无法转换毛毡板内坐标。");
        return { x: point.readInt32LE(0), y: point.readInt32LE(4), width: rect.readInt32LE(8) - rect.readInt32LE(0), height: rect.readInt32LE(12) - rect.readInt32LE(4) };
      });
    },
    postClose: hwnd => PostMessage(BigInt(hwnd), 0x10, 0n, 0n),
  };
  return defaultNative;
}

function createWallpaperNative({ ownerPid = 0, windowName = `FeltScenery-${process.pid}-${crypto.randomBytes(8).toString("hex")}`,
  native: injectedNative, spawnProcess = spawn, fsApi = fs, platform = process.platform,
  timeoutMs = MAX_OPERATION_MS, pollMs = 70 } = {}) {
  if (!/^FeltScenery-\d+-[\w-]{8,64}$/.test(windowName)) throw Error("Invalid wallpaper window name");
  timeoutMs = Math.max(25, Math.min(MAX_OPERATION_MS, timeoutMs));
  const state = { active: false, phase: "idle", windowName, hwnd: null, parentHwnd: null, bounds: null };
  let native, generation = 0, opening = null, cleanupPromise = null, enginePath = null;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const getNative = () => native || (native = injectedNative || createWin32Native());
  const copy = () => JSON.parse(JSON.stringify(state));
  function setOwnerPid(pid) {
    if (!validPid(pid)) return failure("invalid-owner", "毛毡板进程身份无效。");
    if (opening || cleanupPromise || state.active) return failure("busy", "场景运行期间不能更换所属进程。");
    ownerPid = pid; return { ok: true };
  }
  function validateParent(parentHwnd) {
    if (!validPid(ownerPid) || !validHwnd(parentHwnd)) return false;
    const n = getNative(); return n.isWindow(parentHwnd) && n.getPid(parentHwnd) === ownerPid;
  }
  function ownWindow(hwnd, expectedEngine) {
    const n = getNative();
    if (!validHwnd(String(hwnd)) || !n.isWindow(hwnd) || n.getTitle(hwnd) !== windowName) return false;
    const image = n.getProcessPath(n.getPid(hwnd));
    return canonical(image) === canonical(expectedEngine) ||
      (canonical(path.dirname(image)) === canonical(path.dirname(expectedEngine)) && /^wallpaper(?:32|64)\.exe$/i.test(path.basename(image)));
  }
  function candidates(expectedEngine) {
    const result = new Set(getNative().findWindows(windowName).map(String));
    if (state.hwnd) result.add(state.hwnd);
    return [...result].filter(hwnd => ownWindow(hwnd, expectedEngine));
  }
  function command(executable, args, deadline) {
    return new Promise((resolve, reject) => {
      let child, done = false;
      const finish = error => { if (done) return; done = true; clearTimeout(timer); error ? reject(error) : resolve(); };
      const timer = setTimeout(() => finish(Error("引擎命令启动超时。")), Math.max(1, Math.min(1000, deadline - Date.now())));
      try {
        child = spawnProcess(executable, args, { cwd: path.dirname(executable), windowsHide: true, shell: false, stdio: "ignore" });
        child.once("error", error => finish(error));
        child.once("spawn", () => finish());
      } catch (error) { finish(error); }
    });
  }
  function clearState() { state.active = false; state.phase = "idle"; state.hwnd = null; state.parentHwnd = null; state.bounds = null; }
  function closeOwned(expectedEngine, watchUntil = Date.now()) {
    if (cleanupPromise) return cleanupPromise;
    state.active = false; state.phase = "closing";
    const deadline = Date.now() + timeoutMs;
    cleanupPromise = (async () => {
      let seen = !!state.hwnd, closeSent = false;
      try {
        await command(expectedEngine, buildCloseArguments(windowName), deadline).catch(() => {});
        while (Date.now() < deadline) {
          const owned = candidates(expectedEngine);
          if (owned.length) {
            seen = true;
            for (const hwnd of owned) getNative().postClose(hwnd);
            if (!closeSent) { closeSent = true; void command(expectedEngine, buildCloseArguments(windowName), deadline).catch(() => {}); }
          } else if (seen || Date.now() >= watchUntil) { clearState(); return { ok: true, ...copy() }; }
          await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        }
        if (!candidates(expectedEngine).length) { clearState(); return { ok: true, ...copy() }; }
        state.phase = "error";
        return failure("close-timeout", "本次场景窗口尚未退出，请重试关闭；未终止 Wallpaper Engine。");
      } catch { state.phase = "error"; return failure("native-error", "无法核对本次场景窗口是否已关闭。"); }
    })().finally(() => { cleanupPromise = null; });
    return cleanupPromise;
  }
  async function open(input) {
    if (platform !== "win32") return failure("unsupported-platform", "原生场景只支持 Windows。");
    if (opening || cleanupPromise) return failure("busy", "正在切换场景，请稍候。");
    if (!input || !validHwnd(input.parentHwnd) || !validBounds(input.bounds)) return failure("invalid-bounds", "毛毡板窗口或场景显示范围无效。");
    const checked = inspectPaths(input.enginePath, input.playPath, fsApi);
    if (!checked.ok) return checked;
    try { if (!validateParent(input.parentHwnd)) return failure("invalid-owner", "目标窗口不属于本次毛毡板进程。"); }
    catch { return failure("native-unavailable", "无法加载 Windows 场景嵌入接口。"); }
    const operation = { generation: ++generation, deadline: Date.now() + timeoutMs, launched: false, cancel: null, promise: null };
    let timer;
    const guard = () => {
      if (operation.generation !== generation) throw Object.assign(Error("场景加载已取消。"), { code: "cancelled" });
      if (Date.now() >= operation.deadline) throw Object.assign(Error("场景加载超过 8 秒，已取消本次窗口。"), { code: "timeout" });
      if (!validateParent(input.parentHwnd)) throw Object.assign(Error("毛毡板窗口已经关闭或更换。"), { code: "owner-changed" });
    };
    const cancellation = new Promise((_, reject) => { operation.cancel = () => reject(Object.assign(Error("场景加载已取消。"), { code: "cancelled" })); });
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(Error("场景加载超过 8 秒，已取消本次窗口。"), { code: "timeout" })), timeoutMs); });
    const execute = async () => {
      if (state.active && enginePath) { const closed = await closeOwned(enginePath); if (!closed.ok) throw Object.assign(Error(closed.message), { code: closed.error }); }
      guard();
      const collisions = candidates(checked.enginePath);
      if (collisions.length) throw Object.assign(Error("本次场景窗口名称已占用。"), { code: "window-conflict" });
      enginePath = checked.enginePath; state.phase = "opening"; state.parentHwnd = input.parentHwnd; state.bounds = { ...input.bounds };
      operation.launched = true;
      await command(enginePath, buildOpenArguments(checked.playPath, windowName, input.bounds), operation.deadline);
      while (true) {
        guard();
        const matches = candidates(enginePath);
        if (matches.length > 1) throw Object.assign(Error("发现多个同名场景窗口，无法安全选择。"), { code: "ambiguous-window" });
        if (matches.length === 1) {
          state.hwnd = matches[0]; guard();
          getNative().embed(state.hwnd, input.parentHwnd, input.bounds);
          guard();
          const actual = getNative().getBounds(state.hwnd, input.parentHwnd);
          if (String(getNative().getParent(state.hwnd)) !== input.parentHwnd || ["x", "y", "width", "height"].some(key => Math.abs(actual[key] - input.bounds[key]) > 2)) {
            throw Object.assign(Error("场景窗口的父窗口或实际显示范围核验失败。"), { code: "embed-failed" });
          }
          state.active = true; state.phase = "active";
          return { ok: true, ...copy() };
        }
        await delay(pollMs);
      }
    };
    operation.promise = Promise.race([execute(), cancellation, timeout]).catch(error => {
      if (operation.generation === generation) ++generation;
      if (operation.launched) void closeOwned(checked.enginePath, operation.deadline);
      // A failed replacement close may leave the old embedded child alive.
      // Preserve its verified handle so another close can still target it.
      else if (!cleanupPromise && !state.hwnd) clearState();
      else if (!cleanupPromise) state.phase = "error";
      return failure(error.code || "open-failed", error.message || "无法运行本次壁纸场景。");
    }).finally(() => { clearTimeout(timer); if (opening === operation) opening = null; });
    opening = operation;
    return operation.promise;
  }
  async function updateBounds({ parentHwnd, bounds } = {}) {
    if (!validHwnd(parentHwnd) || !validBounds(bounds)) return failure("invalid-bounds", "场景显示范围无效。");
    if (opening || cleanupPromise) return failure("busy", "正在切换场景，请稍候。");
    if (!state.active || !state.hwnd || !enginePath) return failure("not-active", "当前没有运行原生场景。");
    try {
      if (state.parentHwnd !== parentHwnd || !validateParent(parentHwnd) || !ownWindow(state.hwnd, enginePath) || String(getNative().getParent(state.hwnd)) !== parentHwnd) {
        return failure("owner-changed", "场景窗口身份或所属毛毡板已变化。");
      }
      getNative().move(state.hwnd, bounds);
      const actual = getNative().getBounds(state.hwnd, parentHwnd);
      if (["x", "y", "width", "height"].some(key => Math.abs(actual[key] - bounds[key]) > 2)) return failure("bounds-failed", "场景实际显示范围核验失败。");
      state.bounds = { ...bounds }; return { ok: true, ...copy() };
    } catch { return failure("bounds-failed", "无法调整本次场景窗口。"); }
  }
  async function close() {
    ++generation;
    const pending = opening;
    pending?.cancel();
    if (pending) await pending.promise;
    if (cleanupPromise) return cleanupPromise;
    if (!enginePath) { clearState(); return { ok: true, ...copy() }; }
    return closeOwned(enginePath);
  }
  return { setOwnerPid, open, updateBounds, close, getState: copy };
}

module.exports = { createWallpaperNative, validBounds, validHwnd, validPackageHeader, validVideoHeader, inspectPaths, buildOpenArguments, buildCloseArguments };
