const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWallpaperNative, validBounds, validHwnd, validPackageHeader, validVideoHeader, inspectPaths,
  buildOpenArguments, buildCloseArguments } = require("../wallpaper-native");

// Virtual filesystem + Win32 windows + command relay: these tests cannot start
// Wallpaper Engine, change the user's wallpaper, or touch any user files.
const ENGINE = "C:\\Wallpaper Engine\\wallpaper64.exe";
const PROJECT = "C:\\场景 & samples\\project.json";
const PACKAGE = "C:\\场景 & samples\\scene.pkg";
const BOUNDS = { x: 44, y: 100, width: 2472, height: 1296 };
const PARENT = "123456", CHILD = "987654";
function pkg() { const b = Buffer.alloc(16); b.writeUInt32LE(8); b.write("PKGV0001", 4, "ascii"); return b; }
function videoHeader(extension) {
  const buffer = Buffer.alloc(40);
  if (extension === ".webm") Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(buffer);
  else if (extension === ".ogv") buffer.write("OggS");
  else { buffer.writeUInt32BE(24); buffer.write("ftyp", 4); buffer.write("mp42", 8); }
  return buffer;
}
function filesystem() {
  const files = new Map([[ENGINE, Buffer.from("MZvalid-test-file")], [PROJECT, Buffer.from(JSON.stringify({ type: "scene", file: "scene.json" }))], [PACKAGE, pkg()]]);
  const dirs = new Set(["C:\\Wallpaper Engine\\assets", "C:\\Wallpaper Engine\\ui"]);
  const api = {
    existsSync: name => files.has(name) || dirs.has(name),
    realpathSync(name) { if (!files.has(name) && !dirs.has(name)) throw Error("ENOENT"); return name; },
    statSync(name) { if (!files.has(name) && !dirs.has(name)) throw Error("ENOENT"); return { isFile: () => files.has(name), isDirectory: () => dirs.has(name), size: files.get(name)?.length || 0 }; },
    readFileSync: (name, encoding) => encoding ? files.get(name).toString(encoding) : files.get(name),
    openSync: name => { if (!files.has(name)) throw Error("ENOENT"); return name; },
    readSync: (name, buffer, offset, count, position) => files.get(name).copy(buffer, offset, position, position + count),
    closeSync() {},
  };
  return { api, files, dirs };
}

function harness({ launchDelay = 1, neverCreate = false, spawnFails = false, wrongBounds = false, wrongImage = false } = {}) {
  const disk = filesystem(), windows = new Map(), calls = [], embeds = [], closed = [], timers = [];
  windows.set(PARENT, { pid: 100, title: "毛毡板", parent: "0", image: "C:\\electron.exe" });
  windows.set("777", { pid: 200, title: "Wallpaper Engine", parent: "0", image: ENGINE });
  let controller;
  const native = {
    isWindow: hwnd => windows.has(String(hwnd)),
    getPid: hwnd => windows.get(String(hwnd))?.pid || 0,
    getTitle: hwnd => windows.get(String(hwnd))?.title || "",
    getProcessPath: pid => [...windows.values()].find(w => w.pid === pid)?.image || "",
    getParent: hwnd => windows.get(String(hwnd))?.parent || "0",
    findWindows: title => [...windows].filter(([, w]) => w.title === title && w.parent === "0").map(([hwnd]) => hwnd),
    embed(hwnd, parent, bounds) { embeds.push({ hwnd, parent, bounds }); windows.get(hwnd).parent = parent; windows.get(hwnd).bounds = { ...bounds }; },
    move(hwnd, bounds) { windows.get(hwnd).bounds = { ...bounds }; },
    getBounds: hwnd => ({ ...windows.get(hwnd).bounds, ...(wrongBounds ? { width: 1 } : {}) }),
    postClose(hwnd) { closed.push(hwnd); windows.delete(hwnd); return true; },
  };
  function spawnProcess(executable, args, options) {
    calls.push({ executable, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit(spawnFails ? "error" : "spawn", ...(spawnFails ? [Error("blocked")] : [])));
    if (!spawnFails && args[1] === "openWallpaper" && !neverCreate) {
      timers.push(setTimeout(() => windows.set(CHILD, { pid: 201, title: controller.getState().windowName,
        parent: "0", image: wrongImage ? "C:\\not-wallpaper.exe" : ENGINE, bounds: { ...BOUNDS } }), launchDelay));
    }
    // Deliberately don't close on CLI relay: the native WM_CLOSE fallback is
    // required and must still only touch the unique window owned by this test.
    return child;
  }
  controller = createWallpaperNative({ ownerPid: 100, native, spawnProcess, fsApi: disk.api, platform: "win32", timeoutMs: 120, pollMs: 3 });
  return { controller, calls, windows, embeds, closed, disk,
    open: (changes = {}) => controller.open({ enginePath: ENGINE, playPath: PROJECT, parentHwnd: PARENT, bounds: BOUNDS, ...changes }),
    async finish() { await controller.close(); timers.forEach(clearTimeout); },
  };
}

test("PKGV检测兼容WE标准长度前缀和直接签名，不接受假包", () => {
  assert.equal(validPackageHeader(pkg()), true);
  assert.equal(validPackageHeader(Buffer.from("PKGV0001anything")), true);
  assert.equal(validPackageHeader(Buffer.from("PKGVxxxx")), false);
  assert.equal(validPackageHeader(Buffer.from("MZ executable")), false);
  const malformed = pkg(); malformed.writeUInt32LE(0); assert.equal(validPackageHeader(malformed), false);
});

test("视频兼容入口核对ftyp、WebM EBML及Ogg容器，拒绝伪装扩展名", () => {
  for (const extension of [".mp4", ".m4v", ".mov", ".webm", ".ogv"]) {
    assert.equal(validVideoHeader(videoHeader(extension), extension), true);
    assert.equal(validVideoHeader(Buffer.from("MZ not a video"), extension), false);
  }
  assert.equal(validVideoHeader(videoHeader(".mp4"), ".MP4"), true);
  assert.equal(validVideoHeader(videoHeader(".mp4"), ".webm"), false);
  assert.equal(validVideoHeader(videoHeader(".webm"), ".mp4"), false);
  assert.equal(validVideoHeader(videoHeader(".mp4"), ".exe"), false);
  assert.equal(validVideoHeader(Buffer.from("ftyp"), ".mp4"), false);
});

test("视频路径：只读接受指定本地视频容器，仍拒绝exe/html和任意文件", () => {
  const { api, files } = filesystem();
  for (const extension of [".mp4", ".webm", ".m4v", ".mov", ".ogv"]) {
    const video = "C:\\场景 & samples\\兼容视频" + extension;
    files.set(video, videoHeader(extension));
    assert.equal(inspectPaths(ENGINE, video, api).ok, true, extension);
    files.set(video, Buffer.from("<html>not a video</html>"));
    assert.equal(inspectPaths(ENGINE, video, api).error, "invalid-video");
  }
  for (const extension of [".exe", ".html", ".json", ".txt", ".avi"]) {
    const other = "C:\\场景 & samples\\伪装文件" + extension;
    files.set(other, videoHeader(".mp4"));
    assert.equal(inspectPaths(ENGINE, other, api).error, "unsupported-type", extension);
  }
  files.set(PROJECT, Buffer.from(JSON.stringify({ type: "video", file: "movie.mp4" })));
  assert.equal(inspectPaths(ENGINE, PROJECT, api).error, "unsupported-type", "Video project.json is not a Scene project");
});

test("原生视频兼容沿用唯一窗口/身份/精准关闭，不附加全局音量命令", async () => {
  const h = harness(), video = "C:\\场景 & samples\\言叶之庭.mp4";
  h.disk.files.set(video, videoHeader(".mp4"));
  try {
    const opened = await h.open({ playPath: video });
    assert.equal(opened.ok, true);
    const launch = h.calls.find(call => call.args[1] === "openWallpaper");
    assert.equal(launch.args[launch.args.indexOf("-file") + 1], video);
    assert.equal(launch.args[launch.args.indexOf("-playInWindow") + 1], h.controller.getState().windowName);
    assert.ok(!launch.args.some(argument => /volume|mute|monitor/i.test(argument)));
  } finally { await h.finish(); }
  assert.equal(h.windows.has("777"), true);
  assert.deepEqual(h.closed, [CHILD]);
});

test("伪装视频在派发前被拒绝，不运行引擎", async () => {
  const h = harness(), video = "C:\\场景 & samples\\fake.mp4";
  h.disk.files.set(video, Buffer.from("MZ renamed executable"));
  assert.equal((await h.open({ playPath: video })).error, "invalid-video");
  assert.equal(h.calls.length, 0);
  await h.finish();
});

test("输入限界：HWND仅十进制uint64，范围仅物理client整数矩形", () => {
  assert.equal(validHwnd(PARENT), true);
  for (const value of [0, "0", "0x123", "-1", "18446744073709551616", null]) assert.equal(validHwnd(value), false);
  assert.equal(validBounds(BOUNDS), true);
  for (const bounds of [{ ...BOUNDS, x: -1 }, { ...BOUNDS, width: 0 }, { ...BOUNDS, height: Infinity }, { ...BOUNDS, x: 0.2 }, { ...BOUNDS, other: 3 }]) assert.equal(validBounds(bounds), false);
});

test("路径限界：只接受完整WE引擎与Scene项目/有效场景包", () => {
  const { api, files } = filesystem();
  assert.equal(inspectPaths(ENGINE, PROJECT, api).ok, true);
  assert.equal(inspectPaths(ENGINE, PACKAGE, api).ok, true);
  assert.equal(inspectPaths("C:\\Windows\\cmd.exe", PROJECT, api).ok, false);
  assert.equal(inspectPaths(ENGINE, "https://example.com/project.json", api).ok, false);
  files.set(PROJECT, Buffer.from(JSON.stringify({ type: "application", file: "program.exe" })));
  assert.equal(inspectPaths(ENGINE, PROJECT, api).error, "unsupported-type");
  files.set(PROJECT, Buffer.from(JSON.stringify({ type: "scene", file: "..\\other\\scene.json" })));
  assert.equal(inspectPaths(ENGINE, PROJECT, api).ok, false);
  files.set(PACKAGE, Buffer.from("invalid package"));
  assert.equal(inspectPaths(ENGINE, PACKAGE, api).ok, false);
});

test("CLI独立参数：唯一播放窗口、离屏启动与精准关闭，不拼shell", () => {
  const name = "FeltScenery-123-0123456789abcdef";
  const args = buildOpenArguments(PROJECT, name, BOUNDS);
  assert.equal(args[args.indexOf("-file") + 1], PROJECT);
  assert.equal(args[args.indexOf("-playInWindow") + 1], name);
  assert.equal(args[args.indexOf("-x") + 1], "-10000");
  assert.deepEqual(buildCloseArguments(name), ["-control", "closeWallpaper", "-location", name]);
});

test("真实状态机：核验PID、parent与bounds后才成功；更新位置不重启引擎", async () => {
  const h = harness();
  try {
    const opened = await h.open();
    assert.equal(opened.ok, true); assert.equal(opened.active, true); assert.equal(opened.parentHwnd, PARENT);
    assert.equal(h.embeds.length, 1); assert.equal(h.calls[0].options.shell, false); assert.equal(h.calls[0].options.windowsHide, true);
    const changed = { x: 60, y: 120, width: 1800, height: 900 };
    assert.equal((await h.controller.updateBounds({ parentHwnd: PARENT, bounds: changed })).ok, true);
    assert.deepEqual(h.controller.getState().bounds, changed);
    assert.equal(h.calls.filter(c => c.args[1] === "openWallpaper").length, 1);
    assert.equal(h.controller.setOwnerPid(101).error, "busy");
  } finally { await h.finish(); }
  assert.equal(h.controller.getState().active, false); assert.equal(h.windows.has("777"), true);
  assert.deepEqual(h.closed, [CHILD]);
  assert.ok(h.calls.filter(c => c.args[1] === "closeWallpaper").every(c => c.args[3] === h.controller.getState().windowName));
});

test("错误owner/字段不派发命令；允许启动前设置真正Electron PID", async () => {
  const h = harness();
  assert.equal((await h.open({ parentHwnd: "777" })).error, "invalid-owner");
  assert.equal((await h.open({ bounds: { ...BOUNDS, width: -1 } })).error, "invalid-bounds");
  assert.equal(h.calls.length, 0);
  assert.equal(h.controller.setOwnerPid(0).ok, false);
  assert.equal(h.controller.setOwnerPid(100).ok, true);
  await h.finish();
});

test("连点互斥；close取消正在加载并捕获迟到窗口，从不触碰桌面WE窗口", async () => {
  const h = harness({ launchDelay: 24 });
  const first = h.open();
  assert.equal((await h.open()).error, "busy");
  await new Promise(resolve => setTimeout(resolve, 4));
  const closed = h.controller.close();
  assert.equal((await first).error, "cancelled");
  assert.equal((await closed).ok, true);
  assert.equal(h.windows.has(CHILD), false); assert.equal(h.windows.has("777"), true); assert.equal(h.embeds.length, 0);
  await h.finish();
});

test("超时与派发异常绝不伪报成功，硬截止后仍清理自己的迟到窗口", async () => {
  const h = harness({ neverCreate: true });
  const started = Date.now(), result = await h.open();
  assert.equal(result.ok, false); assert.equal(result.error, "timeout"); assert.ok(Date.now() - started < 400);
  await h.finish();
  const broken = harness({ spawnFails: true });
  assert.equal((await broken.open()).ok, false); await broken.finish();
});

test("同名但不属于WE的窗口不能被嵌入或WM_CLOSE", async () => {
  const h = harness({ wrongImage: true });
  const result = await h.open();
  assert.equal(result.ok, false); assert.equal(h.embeds.length, 0);
  await h.finish();
  assert.equal(h.closed.includes(CHILD), false); assert.equal(h.windows.has(CHILD), true);
});

test("实际显示范围不符时拒绝成功并关闭本次窗口", async () => {
  const h = harness({ wrongBounds: true });
  const result = await h.open();
  assert.equal(result.error, "embed-failed");
  await h.finish(); assert.equal(h.windows.has(CHILD), false); assert.equal(h.windows.has("777"), true);
});

test("平台不支持时不加载koffi或派发任何引擎命令", async () => {
  const controller = createWallpaperNative({ platform: "linux", spawnProcess() { throw Error("must not spawn"); } });
  assert.equal((await controller.open({})).error, "unsupported-platform");
  assert.equal((await controller.close()).ok, true);
});
