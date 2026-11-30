const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the actual main/preload source in memory. No native API, mouse,
// process, app, user file or operating-system setting is changed by this test.
const main = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
const preload = fs.readFileSync(path.join(__dirname, "../preload.js"), "utf8");
function section(source, first, after) {
  const start = source.indexOf(first), end = source.indexOf(after, start);
  assert.ok(start >= 0 && end > start, "Production source boundaries changed: " + first);
  return source.slice(start, end);
}
const placementSource = section(main, "  function wallpaperPlacement(rect)", '  ipcMain.handle("wallpapers-open-scene"');
const immersionSource = section(main, "  const wallpaperSender =", "  async function wallpaperState(");
const editSource = section(main, '  ipcMain.on("edit-focus"', "  // ══════════════ IPC：歌曲");
const pinSource = section(main, "  function pin()", "  // ── 前置预览：");
const quitSource = main.match(/^\s*app\.on\("before-quit", \(\) => \{([^\n]+)\}\);/m)?.[1];
assert.ok(quitSource?.includes("clearInterval(aiRemotePollTimer)") && quitSource.includes("clearInterval(wallpaperRevealTimer)"), "The before-quit interval cleanup changed");
assert.ok(quitSource.includes("disableDesktopInputOverlay()"), "The transparent input overlay must be disabled on quit");
const plain = value => JSON.parse(JSON.stringify(value));

function harness({ zoom = 1, scale = 1, width = 1000, height = 800 } = {}) {
  const handlers = new Map(), events = new Map(), timers = new Map(), appHandlers = new Map();
  const focus = [], sent = [], declarations = [], structs = [], pointCalls = [];
  let timerId = 0, destroyed = false, visible = true;
  const pointer = { x: 150, y: 100, root: "123456", boardRoot: "123456", target: "123456" };
  const contents = { getZoomFactor: () => zoom, send: (...args) => sent.push(args), focus: () => focus.push({ type: "web-focus" }) };
  const handle = Buffer.alloc(8); handle.writeBigUInt64LE(123456n);
  const win = {
    webContents: contents, isDestroyed: () => destroyed, isVisible: () => visible,
    getContentBounds: () => ({ x: 0, y: 0, width, height }),
    getBounds: () => ({ x: 100, y: 100, width, height }), getNativeWindowHandle: () => handle,
    setFocusable: on => focus.push({ type: "focusable", on }), focus: () => focus.push({ type: "focus" }),
  };
  const context = vm.createContext({
    win, Buffer, Math, Number, BigInt, String, Object, console,
    wallpaperImmersive: false, wallpaperViewActive: false, wallpaperRevealTimer: null, editFocusRequested: false, aiRemotePollTimer: 999, previewTop: false,
    screen: { getDisplayMatching: () => ({ scaleFactor: scale }) },
    hwndOf: () => 123456,
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => events.set(name, handler) },
    app: { on: (name, handler) => appHandlers.set(name, handler) },
    disableDesktopInputOverlay: () => {},
    setInterval: (callback, interval) => { const id = ++timerId; timers.set(id, { callback, interval }); return id; },
    clearInterval: id => timers.delete(id),
    koffi: { struct: (name, members) => { structs.push({ name, members }); return { name }; } },
    user32: { func: prototype => {
      declarations.push(prototype);
      if (prototype.includes("GetCursorPos")) return buffer => { buffer.writeInt32LE(pointer.x, 0); buffer.writeInt32LE(pointer.y, 4); return true; };
      if (prototype.includes("WindowFromPoint")) return point => { pointCalls.push(point); return pointer.target; };
      if (prototype.includes("GetAncestor")) return (target, mode) => { assert.equal(mode, 2); return target === 123456 ? pointer.boardRoot : pointer.root; };
      if (prototype.includes("ScreenToClient")) return (hwnd, buffer) => { assert.equal(hwnd, 123456); buffer.writeInt32LE(buffer.readInt32LE(0) - 100, 0); buffer.writeInt32LE(buffer.readInt32LE(4) - 100, 4); return true; };
      if (prototype.includes("GetClientRect")) return (hwnd, buffer) => { assert.equal(hwnd, 123456); buffer.writeInt32LE(Math.round(width * scale), 8); buffer.writeInt32LE(Math.round(height * scale), 12); return true; };
      throw Error("Unexpected native declaration: " + prototype);
    } },
  });
  vm.runInContext(immersionSource + placementSource + editSource + `app.on("before-quit", () => { ${quitSource} });`
    + "\nglobalThis.placement = wallpaperPlacement; globalThis.reveal = revealWallpaperControlsAtEdge;", context);
  return { context, win, contents, handlers, events, timers, appHandlers, focus, sent, pointer, declarations, structs, pointCalls,
    place: value => context.placement(value),
    immerse: (on, sender = contents) => handlers.get("wallpapers-set-immersive")({ sender }, on),
    view: (on, sender = contents) => handlers.get("wallpapers-set-view-active")({ sender }, on),
    setDestroyed: value => { destroyed = value; }, setVisible: value => { visible = value; },
  };
}

test("原生壁纸范围：按实际内框定位，不再强制预留48px绿色顶栏", () => {
  const h = harness();
  assert.ok(h.place({ x: 30, y: 30, width: 940, height: 740 }));
  assert.ok(h.place({ x: 0, y: 0, width: 1000, height: 800 }));
  assert.ok(h.place({ x: 0, y: 47.9, width: 100, height: 100 }));
  assert.ok(h.place({ x: 0, y: 48, width: 1000, height: 752 }));
  assert.equal(h.immerse(true).ok, true);
  assert.deepEqual(plain(h.place({ x: 0, y: 0, width: 1000, height: 800 })), {
    parentHwnd: "123456", bounds: { x: 0, y: 0, width: 1000, height: 800 },
  });
  h.immerse(false);
  assert.ok(h.place({ x: 0, y: 0, width: 1000, height: 800 }));
});

test("原生壁纸范围：拒绝负值、NaN、Infinity、错误类型及越过窗口范围", () => {
  const h = harness(); h.immerse(true);
  const base = { x: 10, y: 10, width: 100, height: 100 };
  for (const value of [null, undefined, "rect", { ...base, x: -1 }, { ...base, y: -1 }, { ...base, width: 0 },
    { ...base, height: -1 }, { ...base, x: NaN }, { ...base, y: Infinity }, { ...base, width: "100" },
    { ...base, x: 999, width: 10 }, { ...base, y: 799, height: 10 }]) assert.equal(h.place(value), null);
  h.setDestroyed(true); assert.equal(h.place(base), null);
});

test("原生壁纸范围：按display scale×renderer zoom取整物理client坐标", () => {
  const h = harness({ zoom: 1.25, scale: 1.5 });
  const rect = { x: 4.1, y: 60.2, width: 200.4, height: 100.8 };
  assert.deepEqual(plain(h.place(rect)), { parentHwnd: "123456", bounds: {
    x: Math.round(rect.x * 1.875), y: Math.round(rect.y * 1.875),
    width: Math.round(rect.width * 1.875), height: Math.round(rect.height * 1.875),
  } });
  assert.ok(h.place({ x: 0, y: 38, width: 10, height: 10 }), "Wood-frame controls no longer consume a 48 DIP strip");
  assert.ok(h.place({ x: 0, y: 38.4, width: 10, height: 10 }));
  assert.equal(h.place({ x: 0, y: 48, width: 810, height: 10 }), null, "Zoomed width must stay in content bounds");
});

test("沉浸IPC：只接受本窗口来源和真正boolean，重复进入不会叠加timer", () => {
  const h = harness();
  for (const value of ["true", "false", 1, 0, null, undefined, {}]) assert.equal(h.immerse(value).ok, false);
  assert.equal(h.immerse(true, {}).ok, false);
  assert.equal(h.timers.size, 0); assert.equal(h.focus.length, 0);
  assert.equal(h.immerse(true).ok, true);
  assert.equal(h.timers.size, 1); assert.equal([...h.timers.values()][0].interval, 120);
  const firstTimer = h.context.wallpaperRevealTimer;
  assert.equal(h.immerse(true).ok, true);
  assert.equal(h.timers.size, 1); assert.equal(h.timers.has(firstTimer), false);
  assert.equal(h.immerse(false).ok, true); assert.equal(h.timers.size, 0);
  assert.equal(h.context.wallpaperRevealTimer, null);
  assert.deepEqual(h.focus.at(-1), { type: "focusable", on: false });
  h.setDestroyed(true); assert.equal(h.immerse(true).ok, false);
});

test("风景焦点IPC：仅接受可信来源boolean，只在初次进入时主动focus", () => {
  const h = harness();
  for (const value of ["true", "false", 1, 0, null, undefined, {}]) assert.equal(h.view(value).ok, false);
  assert.equal(h.view(true, {}).ok, false);
  assert.equal(h.focus.length, 0); assert.equal(h.context.wallpaperViewActive, false);
  assert.equal(h.view(true).ok, true);
  assert.equal(h.context.wallpaperViewActive, true);
  assert.equal(h.focus.filter(call => call.type === "focus").length, 1);
  assert.equal(h.view(true).ok, true);
  assert.equal(h.focus.filter(call => call.type === "focus").length, 1, "Repeated view-active must not refocus over another app");
  assert.equal(h.view(false).ok, true);
  assert.equal(h.focus.filter(call => call.type === "focusable").at(-1).on, false);
  h.setDestroyed(true); assert.equal(h.view(true).ok, false);
});

test("风景焦点合并：Esc退出沉浸后view仍保留输入，回板才释放，编辑状态优先保留", () => {
  const h = harness(), edit = on => h.events.get("edit-focus")({ sender: h.contents }, on);
  const focusable = () => h.focus.filter(call => call.type === "focusable").at(-1).on;
  h.view(true); h.immerse(true); h.immerse(false);
  assert.equal(h.context.wallpaperImmersive, false);
  assert.equal(h.context.wallpaperViewActive, true);
  assert.equal(focusable(), true, "First Esc must retain scenery keyboard input for the second Esc");
  assert.equal(h.timers.size, 0);
  edit(false); assert.equal(focusable(), true, "Editor blur must not release an active scenery view");
  h.view(false); assert.equal(focusable(), false);
  h.view(true); edit(true); h.view(false);
  assert.equal(focusable(), true, "Returning to the board must preserve an existing text editor");
  edit(false); assert.equal(focusable(), false);
  h.immerse(true); h.view(false);
  assert.equal(focusable(), true, "View false alone must not release active immersion");
  h.immerse(false); assert.equal(focusable(), false);
});

test("焦点合并：沉浸退出保留正在编辑的焦点，编辑结束保留尚在沉浸的焦点", () => {
  const h = harness(), edit = on => h.events.get("edit-focus")({ sender: h.contents }, on);
  edit(true); assert.ok(h.focus.some(call => call.type === "focusable" && call.on));
  assert.ok(h.focus.some(call => call.type === "focus"));
  h.immerse(true); h.immerse(false);
  assert.deepEqual(h.focus.at(-1), { type: "focusable", on: true });
  edit(false); assert.deepEqual(h.focus.at(-1), { type: "focusable", on: false });
  h.immerse(true); edit(false);
  assert.deepEqual(h.focus.at(-1), { type: "focusable", on: true });
  h.immerse(false); assert.deepEqual(h.focus.at(-1), { type: "focusable", on: false });
});

test("退出清理：before-quit移除沉浸热边和远程轮询timer", () => {
  const h = harness(); h.immerse(true);
  h.timers.set(999, { callback() {}, interval: 300000 });
  h.appHandlers.get("before-quit")();
  assert.equal(h.timers.size, 0);
});

test("桌面watchdog：多次pin保留编辑/风景/沉浸焦点且不重复激活窗口", async () => {
  for (const mode of ["edit", "view", "immerse"]) {
    const h = harness();
    let focusable = false, top = false, shown = 0;
    h.win.isFocusable = () => focusable;
    const setFocusable = h.win.setFocusable;
    h.win.setFocusable = on => { focusable = on; setFocusable(on); };
    Object.assign(h.win, { isMinimized: () => false, isAlwaysOnTop: () => top,
      setAlwaysOnTop: on => { top = on; }, showInactive: () => { shown++; } });
    Object.assign(h.context, { setMousePassthrough() {}, requestDesktopLayer: async () => ({ ok: true, attached: true }),
      recordDesktopLayerStatus() {}, inputOverlayReady: false, desktopLayerNoticeShown: false });
    vm.runInContext(pinSource, h.context);
    if (mode === "edit") h.events.get("edit-focus")({ sender: h.contents }, true);
    else h[mode](true);
    const focusCalls = h.focus.length;
    for (let tick = 0; tick < 3; tick++) { h.context.pin(); await Promise.resolve(); }
    assert.equal(focusable, true, `${mode} must survive the desktop watchdog`);
    assert.equal(h.focus.length, focusCalls, "Watchdog cannot repeat focus or native focus style changes");
    assert.equal(shown, 0, "A visible window must not be shown inactive again");
  }
});

test("前置预览：关闭编辑/风景/沉浸仍保持可聚焦，后台检查不抢焦点", () => {
  const h = harness(); h.context.previewTop = true;
  h.events.get("edit-focus")({ sender: h.contents }, false);
  assert.equal(h.focus.at(-1).on, true);
  h.view(false); assert.equal(h.focus.at(-1).on, true);
  h.immerse(false); assert.equal(h.focus.at(-1).on, true);
  assert.equal(h.focus.some(call => call.type === "focus"), false);
});

test("原生热边：POINT按值传参，只在自身root或其原生子窗顶部8 DIP内提示", () => {
  const h = harness({ scale: 1.5 }); h.immerse(true);
  h.pointer.x = 150; h.pointer.y = 112; h.context.reveal();
  assert.equal(h.sent.length, 1); assert.deepEqual(h.sent[0], ["wallpapers-reveal-controls"]);
  assert.deepEqual(plain(h.structs[0]), { name: "FeltSceneryCursorPoint", members: { x: "int32", y: "int32" } });
  assert.ok(h.declarations.some(value => value === "intptr __stdcall WindowFromPoint(FeltSceneryCursorPoint point)"));
  assert.deepEqual(plain(h.pointCalls[0]), { x: 150, y: 112 });
  h.pointer.target = "987654"; h.pointer.root = "123456"; h.context.reveal();
  assert.equal(h.sent.length, 2, "Our private native child must reveal the renderer controls");
  h.pointer.root = "222222"; h.context.reveal(); assert.equal(h.sent.length, 2, "Other foreground applications must be ignored");
  h.pointer.root = "123456"; h.pointer.y = 113; h.context.reveal(); assert.equal(h.sent.length, 2);
  h.pointer.y = 99; h.context.reveal(); assert.equal(h.sent.length, 2);
  h.pointer.y = 100; h.pointer.x = 99; h.context.reveal(); assert.equal(h.sent.length, 2);
  h.pointer.x = 1600; h.context.reveal(); assert.equal(h.sent.length, 2);
  h.pointer.x = 150; h.setVisible(false); h.context.reveal(); assert.equal(h.sent.length, 2);
  h.setVisible(true); h.immerse(false); h.context.reveal(); assert.equal(h.sent.length, 2);
});

test("桌面沉浸热边：匹配挂接后的Progman根窗口，允许Explorer透传背景并忽略其他应用", () => {
  const h = harness(); h.immerse(true);
  h.pointer.target = "778899"; // Explorer icon view receives background mouse input.
  h.pointer.root = h.pointer.boardRoot = "555555";
  h.context.reveal();
  assert.equal(h.sent.length, 1, "Desktop background must reveal controls after reparenting to WorkerW");
  h.pointer.root = "999999";
  h.context.reveal();
  assert.equal(h.sent.length, 1, "A different foreground application's root must be ignored");
});

test("preload热边事件返回退订函数，退订只移除自己的listener", () => {
  let api, listener, removed;
  const context = vm.createContext({ process: { argv: [] }, require: name => {
    assert.equal(name, "electron"); return {
      contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, "felt"); api = value; } },
      webUtils: {}, ipcRenderer: { on: (channel, fn) => { listener = { channel, fn }; }, removeListener: (channel, fn) => { removed = { channel, fn }; } },
    };
  } });
  vm.runInContext(preload, context);
  let calls = 0;
  const unsubscribe = api.wallpapers.onRevealControls(() => calls++);
  assert.equal(listener.channel, "wallpapers-reveal-controls"); listener.fn(); assert.equal(calls, 1);
  unsubscribe(); assert.equal(removed.channel, listener.channel); assert.equal(removed.fn, listener.fn);
});

test("preload风景焦点：原样转发boolean，非法类型交由可信IPC校验而不强制转真", () => {
  let api;
  const calls = [];
  const context = vm.createContext({ process: { argv: [] }, require: () => ({
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, webUtils: {},
    ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); } },
  }) });
  vm.runInContext(preload, context);
  api.wallpapers.setViewActive(true); api.wallpapers.setViewActive(false); api.wallpapers.setViewActive("false");
  assert.deepEqual(calls, [["wallpapers-set-view-active", true], ["wallpapers-set-view-active", false], ["wallpapers-set-view-active", "false"]]);
});
