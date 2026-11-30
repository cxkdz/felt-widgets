const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise production FFI routing without touching any real HWND or desktop.
const source = fs.readFileSync(path.join(__dirname, "../desktop-layer-bridge.js"), "utf8");
function fixture(options = {}) {
  const posted = [], lookups = [], module = { exports: {} };
  const settings = { shell: 100, progman: 100, view: 200, list: 300,
    bounds: [-1920, -1080, 2560, 1440], boundsOK: true, postOK: true, error: 5, ...options };
  const api = {
    GetShellWindow: () => settings.shell,
    FindWindowW: (name, title) => { lookups.push({ name, title }); return name === "Progman" ? settings.progman : 0; },
    FindWindowExW: (parent, after, name, title) => {
      lookups.push({ parent, after, name, title });
      if (parent === 100 && name === "SHELLDLL_DefView") return settings.view;
      if (parent === 200 && name === "SysListView32" && title === "FolderView") return settings.list;
      return 0;
    },
    IsWindow: handle => [100, 200, 300].includes(Number(handle)),
    GetParent: handle => Number(handle) === 200 ? 100 : Number(handle) === 300 ? (settings.wrongParent ? 999 : 200) : 0,
    GetWindowThreadProcessId: (handle, bytes) => { bytes.writeUInt32LE(Number(handle) === settings.wrongOwner ? 777 : 555); return 1; },
    GetWindowRect: (_handle, bytes) => { settings.bounds.forEach((value, index) => bytes.writeInt32LE(value, index * 4)); return settings.boundsOK; },
    SetLastError: () => {}, GetLastError: () => settings.error,
    PostMessageW: (...args) => { posted.push(args); return settings.postOK; },
  };
  const koffi = { load: () => ({ func(declaration) {
    const name = declaration.match(/__stdcall\s+(\w+)\(/)[1];
    return api[name] || (() => { throw new Error("Unexpected FFI call: " + name); });
  } }) };
  vm.runInNewContext(source, { module, Buffer, __dirname: path.join(__dirname, ".."), process: { platform: "win32" },
    require: name => name === "koffi" ? koffi : require(name) });
  return { native: module.exports.createWindowsNative(), posted, lookups, settings };
}

test("原生桌面菜单：固定真实Shell父链，同PID校验，异步派发屏幕坐标且不承诺已显示", () => {
  const f = fixture();
  const result = f.native.showDesktopContextMenu(-100, -200);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true, dispatched: true });
  assert.equal(f.posted.length, 1);
  const [target, message, sourceWindow, coordinates] = f.posted[0];
  assert.equal(target, 300); assert.equal(message, 0x7b); assert.equal(sourceWindow, 300);
  assert.equal((coordinates << 16) >> 16, -100); assert.equal(coordinates >> 16, -200);
  assert.deepEqual(f.lookups, [{ name: "Progman", title: null },
    { parent: 100, after: 0, name: "SHELLDLL_DefView", title: null },
    { parent: 200, after: 0, name: "SysListView32", title: "FolderView" }]);
  assert.equal("shown" in result, false);
});

test("原生桌面菜单：坐标必须在FolderView物理屏幕矩形内且可安全打包int16", () => {
  const f = fixture();
  for (const [x, y] of [[NaN, 0], [Infinity, 0], [1.5, 0], ["1", 0], [32768, 0], [0, -32769], [-1, -1]]) {
    assert.equal(f.native.showDesktopContextMenu(x, y).reason, "invalid-point");
  }
  for (const [x, y] of [[-1921, 0], [2560, 0], [0, -1081], [0, 1440]]) {
    assert.equal(f.native.showDesktopContextMenu(x, y).reason, "outside-desktop");
  }
  assert.equal(f.posted.length, 0);
  assert.equal(f.native.showDesktopContextMenu(-1920, -1080).dispatched, true);
  assert.equal(f.native.showDesktopContextMenu(2559, 1439).dispatched, true);
});

test("原生桌面菜单：Shell未就绪、伪父链和不同PID目标都不能派发消息", () => {
  for (const [options, reason] of [[{ shell: 0 }, "desktop-window-not-ready"], [{ shell: 999 }, "desktop-window-not-ready"],
    [{ progman: 0 }, "desktop-window-not-ready"], [{ view: 0 }, "desktop-view-not-found"],
    [{ list: 0 }, "desktop-view-not-found"], [{ wrongParent: true }, "desktop-view-not-found"],
    [{ wrongOwner: 300 }, "desktop-owner-mismatch"]]) {
    const f = fixture(options); assert.equal(f.native.showDesktopContextMenu(100, 90).reason, reason);
    assert.equal(f.posted.length, 0);
  }
});

test("原生桌面菜单：GetWindowRect与PostMessage失败返回真实Win32错误", () => {
  const bounds = fixture({ boundsOK: false, error: 1400 });
  const boundsResult = bounds.native.showDesktopContextMenu(100, 90);
  assert.equal(boundsResult.reason, "desktop-bounds-failed"); assert.match(boundsResult.message, /1400/);
  assert.equal(bounds.posted.length, 0);
  const post = fixture({ postOK: false, error: 5 });
  const postResult = post.native.showDesktopContextMenu(100, 90);
  assert.equal(postResult.reason, "context-menu-post-failed"); assert.match(postResult.message, /Win32=5/);
  assert.equal(postResult.ok, false); assert.equal(postResult.dispatched, false);
});
