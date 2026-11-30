const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { filterItems, sceneRect } = require("../renderer/wallpaper-ui");

// Run the actual renderer module against an in-memory DOM/media adapter.
// No Electron process, decoder, audio device, user file or native window is used.
const source = fs.readFileSync(path.join(__dirname, "../renderer/wallpaper-ui.js"), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
function harness({ videoWidth = 1280, pendingNative = false, pendingPlay = false } = {}) {
  let document, root, closeFails = false, timerId = 0;
  const videos = [], pendingPlays = [], pendingNatives = [], revealListeners = new Set(), timers = new Map(), rootListeners = new Map();
  class Element {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attrs = {};
      this.className = ""; this.style = { setProperty() {} }; this.listeners = new Map();
      this.textContent = ""; this.value = ""; this.hidden = false; this.isConnected = true;
      this.paused = true; this.videoWidth = this.tagName === "VIDEO" ? videoWidth : 0;
      this.readyState = 4; this.loadCalls = 0; this.playCalls = 0; this.pauseCalls = 0; this.currentTime = 0;
      if (this.tagName === "IMG") { this.complete = true; this.naturalWidth = 1280; this.naturalHeight = 720; }
      if (this.tagName === "VIDEO") videos.push(this);
      const tokens = () => new Set(this.className.split(/\s+/).filter(Boolean));
      this.classList = {
        contains: name => tokens().has(name),
        add: (...names) => { const set = tokens(); names.forEach(name => set.add(name)); this.className = [...set].join(" "); },
        remove: (...names) => { const set = tokens(); names.forEach(name => set.delete(name)); this.className = [...set].join(" "); },
        toggle: (name, force) => { const set = tokens(), add = force ?? !set.has(name); add ? set.add(name) : set.delete(name); this.className = [...set].join(" "); return add; },
      };
    }
    get childNodes() { return this.children; }
    append(...children) {
      for (const child of children) {
        if (child.tagName === "FRAGMENT") { this.append(...child.children.splice(0)); continue; }
        if (child.parentNode) {
          const siblings = child.parentNode.children, index = siblings.indexOf(child);
          if (index >= 0) siblings.splice(index, 1);
        }
        this.children.push(child); child.parentNode = this; child.isConnected = true;
      }
    }
    replaceChildren(...children) { this.children.forEach(child => { child.isConnected = false; child.parentNode = null; }); this.children.length = 0; this.append(...children); }
    cloneNode(deep) { const clone = new Element(this.tagName); clone.textContent = this.textContent; if (deep) clone.append(...this.children.map(child => child.cloneNode(true))); return clone; }
    remove() { const siblings = this.parentNode?.children, index = siblings?.indexOf(this); if (index >= 0) siblings.splice(index, 1); this.isConnected = false; }
    setAttribute(name, value) { this.attrs[name] = value; }
    getAttribute(name) { return name === "src" ? this.src || null : this.attrs[name] ?? null; }
    removeAttribute(name) { delete this.attrs[name]; if (name === "src") this.src = ""; }
    addEventListener(name, callback, options) { const list = this.listeners.get(name) || []; list.push({ callback, once: !!options?.once }); this.listeners.set(name, list); }
    removeEventListener(name, callback) { this.listeners.set(name, (this.listeners.get(name) || []).filter(item => item.callback !== callback)); }
    async fire(name, properties = {}) {
      const event = { type: name, target: this, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.immediateStopped = true; }, ...properties };
      for (const listener of [...(this.listeners.get(name) || [])]) {
        if (listener.once) this.removeEventListener(name, listener.callback);
        await listener.callback(event);
        if (event.immediateStopped) break;
      }
      return event;
    }
    querySelectorAll(selector) {
      const matches = element => selector.startsWith(".") ? element.classList.contains(selector.slice(1))
        : selector.startsWith("#") ? element.id === selector.slice(1) : element.tagName.toLowerCase() === selector;
      return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    contains(element) { return this === element || this.children.some(child => child.contains(element)); }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { if (this.id === "scenery" && document.body.classList.contains("scenery-immersive")) return { x: 0, y: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
      return this.id === "sceneryBtn" ? { x: 450, y: 48, right: 550, bottom: 72, width: 100, height: 24 }
      : { x: 40, y: 40, right: 960, bottom: 760, width: 920, height: 720 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    pause() { this.pauseCalls++; this.paused = true; }
    load() { this.loadCalls++; if (!this.src) this.currentTime = 0; }
    async play() {
      this.playCalls++;
      if (pendingPlay) await new Promise(resolve => pendingPlays.push({ video: this, resolve }));
      this.paused = false;
    }
  }
  document = new Element("document"); document.body = new Element("body"); document.activeElement = document.body;
  for (const id of ["scenery", "sceneryBtn", "sceneryMenu", "scLibrary", "scCustom", "scDefault"]) {
    const element = new Element(id === "scenery" ? "div" : "button"); element.id = id; document.body.append(element);
  }
  document.getElementById = id => document.body.querySelector("#" + id);
  document.createElement = tag => new Element(tag);
  document.createDocumentFragment = () => new Element("fragment");
  document.getElementById("scenery").append(new Element("svg"));
  document.getElementById("sceneryMenu").hidden = true;
  let state = { selectedId: null, nativeAvailable: true, enginePath: "D:/fixtures/wallpaper64.exe", hiddenCount: 0,
    items: [{ id: "video", title: "合成视频验收", mode: "video", available: true, mediaUrl: "file:///fixtures/sample.mp4", previewUrl: "file:///fixtures/preview.jpg" },
      { id: "video2", title: "另一视频", mode: "video", available: true, mediaUrl: "file:///fixtures/second.mp4", previewUrl: "file:///fixtures/second.jpg" },
      { id: "image", title: "静态图片", mode: "image", available: true, mediaUrl: "file:///fixtures/image.jpg" },
      { id: "scene", title: "原生场景", mode: "scene", available: true, previewUrl: "file:///fixtures/scene.jpg" }], stats: { total: 4, video: 2, scene: 1, image: 1 } };
  const storage = new Map(), calls = { nativeOpen: 0, nativeClose: 0, sceneOpen: 0, nativeRects: [], bounds: [], immersive: [], viewActive: [], focus: [] }, toasts = [];
  const deferNative = () => pendingNative ? new Promise(resolve => pendingNatives.push(resolve)) : Promise.resolve({ ok: true });
  root = {
    document, innerWidth: 1000, innerHeight: 800,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    addEventListener: (name, callback) => { const list = rootListeners.get(name) || []; list.push(callback); rootListeners.set(name, list); },
    removeEventListener: (name, callback) => rootListeners.set(name, (rootListeners.get(name) || []).filter(fn => fn !== callback)),
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    MutationObserver: class { observe() {} disconnect() {} },
    felt: { editFocus: on => calls.focus.push(on), wallpapers: {
      get: async () => state,
      select: async id => { state = { ...state, selectedId: id }; return state; },
      openNativeVideo: async (id, rect) => { calls.nativeOpen++; calls.nativeRects.push({ id, ...rect }); return deferNative(); },
      openScene: async (id, rect) => { calls.sceneOpen++; calls.nativeRects.push({ id, ...rect }); return deferNative(); },
      closeScene: async () => { calls.nativeClose++; return closeFails ? { ok: false, message: "合成原生关闭失败" } : { ok: true }; },
      setImmersive: async on => { calls.immersive.push(on); return { ok: true }; },
      setViewActive: async on => { calls.viewActive.push(on); return { ok: true }; },
      sceneBounds: async rect => { calls.bounds.push(rect); return { ok: true }; },
      onRevealControls: callback => { revealListeners.add(callback); return () => revealListeners.delete(callback); },
    } },
  };
  vm.runInContext(source, vm.createContext({ window: root, clearTimeout: root.clearTimeout, setTimeout: root.setTimeout }));
  const controller = root.initSceneryWallpapers({ showToast: value => toasts.push(value) });
  return { document, root, controller, calls, toasts, videos, timers,
    resolveNative: (value, index = 0) => { assert.ok(pendingNatives[index], "Expected a deferred native request"); pendingNatives[index](value); },
    resolvePlay: (index = 0) => { assert.ok(pendingPlays[index], "Expected a deferred video.play()"); pendingPlays[index].resolve(); },
    pendingPlayCount: () => pendingPlays.length,
    failClose: value => { closeFails = value; },
    reveal: async value => { for (const callback of revealListeners) await callback(value); await settle(); },
    runTimers: async (minimum = 0) => { for (const [id, timer] of [...timers]) { if (timer.delay < minimum) continue; timers.delete(id); await timer.callback(); } await settle(); },
    surface: () => document.getElementById("wallpaperSurface"),
    toolbar: () => document.body.querySelector(".wp-scenery-toolbar"),
    mute: () => document.getElementById("wallpaperMuteButton"),
    ready: settle,
  };
}

test("壁纸UI筛选：中文搜索、收藏置顶与隐藏不改变原目录顺序", () => {
  const items = [{ id: "a", title: "初音未来" }, { id: "b", title: "山谷", favorite: true }, { id: "c", title: "初音隐藏", hidden: true }];
  assert.deepEqual(filterItems(items).map(item => item.id), ["b", "a"]);
  assert.deepEqual(filterItems(items, "初音").map(item => item.id), ["a"]);
  assert.deepEqual(filterItems(items, "", true).map(item => item.id), ["b"]);
  assert.deepEqual(items.map(item => item.id), ["a", "b", "c"]);
});

test("壁纸UI原生区域：完整使用传入木框内区，工具条和中央按钮不侵占画面", () => {
  const frame = { x: 40, y: 40, width: 920, height: 720 };
  assert.deepEqual(sceneRect(frame, 90), frame);
  assert.deepEqual(sceneRect(frame, 60), frame);
  assert.deepEqual(sceneRect(frame, 2000), frame, "Frame controls must overlay instead of shrinking playback");
  assert.deepEqual(sceneRect(frame, 2000, { immersive: false, controlsVisible: true, reserveControls: true }), frame);
  assert.equal(sceneRect({ x: 0, y: 0, width: 0, height: 500 }), null);
  assert.equal(sceneRect({ x: NaN, y: 0, width: 500, height: 500 }), null);
});

test("壁纸UI普通视频：默认静音循环，返回暂停保留节点和42秒进度，再开继续播放", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready();
  await h.controller.choose("video");
  const video = h.surface().querySelector("video");
  assert.equal(h.controller.getState().mode, "video");
  assert.equal(video.paused, false); assert.equal(video.loop, true); assert.equal(video.muted, true);
  await video.fire("loadedmetadata");
  assert.equal(h.surface().querySelector(".wp-native-video"), null);
  assert.equal(h.calls.nativeOpen, 0);
  video.currentTime = 42;
  const src = video.src, loads = video.loadCalls;
  await h.controller.setOpen(false);
  assert.equal(video.paused, true); assert.equal(video.src, src); assert.equal(video.currentTime, 42);
  assert.equal(video.loadCalls, loads, "Returning to the board must not unload the video");
  assert.ok(h.surface().querySelector("video") === video, "Returning must retain the video node");
  await h.controller.setOpen(true);
  assert.ok(h.surface().querySelector("video") === video, "Reopening must resume the same video node");
  assert.equal(video.paused, false); assert.equal(video.currentTime, 42);
  assert.equal(h.videos.length, 1, "Reopening the same video must not construct a new node");
  assert.equal(h.calls.nativeClose, 0, "Direct video must not send native engine commands");
});

test("壁纸UI视频暂停：开关壁纸库保留同一视频及42秒进度", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready(); await h.controller.choose("video");
  const video = h.surface().querySelector("video"), src = video.src; video.currentTime = 42;
  await h.controller.openLibrary();
  assert.equal(video.paused, true); assert.equal(video.src, src); assert.equal(video.currentTime, 42);
  assert.equal(h.controller.getState().libraryOpened, true);
  await h.controller.closeLibrary();
  assert.ok(h.surface().querySelector("video") === video, "Closing the library must reuse the video node"); assert.equal(video.paused, false); assert.equal(video.currentTime, 42);
  assert.equal(h.videos.length, 1);
});

test("壁纸UI木框工具条：独立挂到body并在dispose回收，多次返回重开不重建视频或重置进度", async t => {
  const h = harness(); let disposed = false;
  t.after(() => { if (!disposed) h.controller.dispose(); }); await h.ready();
  const toolbar = h.toolbar(), scenery = h.document.getElementById("scenery");
  assert.ok(toolbar, "The frame toolbar must exist");
  assert.ok(toolbar.parentNode === h.document.body, "Frame controls must sit outside the scenery surface");
  assert.equal(scenery.contains(toolbar), false);
  await h.controller.choose("video");
  const video = h.surface().querySelector("video"), src = video.src; video.currentTime = 42;
  const loads = video.loadCalls;
  for (let iteration = 0; iteration < 3; iteration++) {
    await h.controller.setOpen(false); assert.equal(video.paused, true);
    await h.controller.setOpen(true);
    assert.ok(h.surface().querySelector("video") === video, "Repeated return/reopen must keep the same video node");
    assert.equal(video.src, src); assert.equal(video.currentTime, 42); assert.equal(video.loadCalls, loads);
    assert.equal(video.paused, false);
  }
  assert.equal(h.videos.length, 1);
  h.controller.dispose(); disposed = true;
  assert.equal(h.toolbar(), null, "Disposal must remove the body-level frame toolbar");
  assert.equal(toolbar.isConnected, false);
});

test("壁纸UI视图通知：真正进入退出各通知一次，同视频恢复和关库不重复激活，dispose通知关闭", async t => {
  const h = harness(); let disposed = false;
  t.after(() => { if (!disposed) h.controller.dispose(); }); await h.ready();
  assert.deepEqual(h.calls.viewActive, []);
  await h.controller.choose("video");
  assert.deepEqual(h.calls.viewActive, [true]);
  await h.controller.setOpen(true);
  h.surface().querySelector("video").pause();
  await h.controller.setOpen(true);
  await h.controller.openLibrary(); await h.controller.closeLibrary();
  assert.deepEqual(h.calls.viewActive, [true], "Resuming an existing scenery view must not notify another entry");
  await h.controller.setOpen(false);
  assert.deepEqual(h.calls.viewActive, [true, false]);
  await h.controller.setOpen(true);
  assert.deepEqual(h.calls.viewActive, [true, false, true]);
  h.controller.dispose(); disposed = true;
  assert.deepEqual(h.calls.viewActive, [true, false, true, false]);
});

test("壁纸UI视频释放：真正换视频id、换图片和dispose才清除旧源", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready(); await h.controller.choose("video");
  const first = h.surface().querySelector("video"); first.currentTime = 42;
  await h.controller.choose("video2");
  const second = h.surface().querySelector("video");
  assert.notEqual(second, first); assert.equal(first.paused, true); assert.equal(first.src, ""); assert.ok(first.loadCalls > 0);
  second.currentTime = 17;
  await h.controller.choose("image");
  assert.equal(second.paused, true); assert.equal(second.src, ""); assert.ok(second.loadCalls > 0);
  assert.equal(h.controller.getState().mode, "image"); assert.equal(h.surface().querySelector("video"), null);
  await h.controller.choose("video");
  const last = h.surface().querySelector("video");
  h.controller.dispose();
  assert.equal(last.paused, true); assert.equal(last.src, ""); assert.ok(last.loadCalls > 0);
});

test("壁纸UI迟到play：返回后才成功的play必须再暂停，不可在毛毡板后继续播放", async t => {
  const h = harness({ pendingPlay: true }); t.after(() => h.controller.dispose()); await h.ready();
  const choosing = h.controller.choose("video"); await settle();
  const video = h.surface().querySelector("video"); assert.ok(video); video.currentTime = 42;
  assert.equal(h.pendingPlayCount(), 1);
  await h.controller.setOpen(false);
  h.resolvePlay(0); await choosing; await settle();
  assert.equal(h.controller.getState().opened, false);
  assert.equal(video.paused, true, "Late play fulfillment must not resurrect playback behind the board");
  assert.equal(video.currentTime, 42); assert.equal(video.src, "file:///fixtures/sample.mp4");
});

test("壁纸UI快速开关：旧play迟于新play完成也不替换节点、不重置进度或暂停新会话", async t => {
  const h = harness({ pendingPlay: true }); t.after(() => h.controller.dispose()); await h.ready();
  const choosing = h.controller.choose("video"); await settle();
  const first = h.surface().querySelector("video"); first.currentTime = 42;
  await h.controller.setOpen(false);
  const reopening = h.controller.setOpen(true); await settle();
  const resumed = h.surface().querySelector("video");
  assert.equal(h.pendingPlayCount(), 2);
  h.resolvePlay(1); await reopening;
  h.resolvePlay(0); await choosing; await settle();
  assert.ok(resumed === first && h.surface().querySelector("video") === first, "Rapid reopening must keep one video node");
  assert.equal(h.controller.getState().opened, true); assert.equal(first.paused, false); assert.equal(first.currentTime, 42);
});

test("壁纸UI原生区域：普通内框和普通视频显控不缩放，仅原生沉浸显控时预留48px", () => {
  const viewport = { x: 0, y: 0, width: 1000, height: 800 };
  assert.deepEqual(sceneRect(viewport, 72, { immersive: true, controlsVisible: false }), { x: 0, y: 0, width: 1000, height: 800 });
  const revealed = sceneRect(viewport, 72, { immersive: true, controlsVisible: true });
  assert.deepEqual(revealed, { x: 0, y: 0, width: 1000, height: 800 }, "Direct-video controls overlay the full viewport");
  assert.deepEqual(sceneRect(viewport, 72, { immersive: true, controlsVisible: true, reserveControls: true }),
    { x: 0, y: 48, width: 1000, height: 752 }, "Native child windows must leave clickable toolbar space when revealed");
  assert.deepEqual(sceneRect(viewport, 72, { immersive: true, controlsVisible: false, reserveControls: true }),
    { x: 0, y: 0, width: 1000, height: 800 });
  assert.deepEqual(sceneRect({ x: 40, y: 40, width: 920, height: 720 }, 72, { immersive: false, controlsVisible: true }),
    { x: 40, y: 40, width: 920, height: 720 });
});

test("壁纸UI沉浸：调用后端切换body类，Esc先退出沉浸，再次Esc才返回毛毡板", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready(); await h.controller.choose("video");
  const video = h.surface().querySelector("video"); video.currentTime = 42;
  assert.equal(typeof h.controller.setImmersive, "function");
  await h.controller.setImmersive(true);
  assert.equal(h.document.body.classList.contains("scenery-immersive"), true);
  assert.equal(h.calls.immersive.at(-1), true);
  assert.equal(h.controller.getState().immersive, true);
  assert.ok(h.surface().querySelector("video") === video, "Immersive mode must retain direct video"); assert.equal(video.currentTime, 42);
  const playCalls = video.playCalls, loadCalls = video.loadCalls;
  await h.reveal({ visible: true });
  assert.equal(h.controller.getState().controlsVisible, true);
  await h.runTimers(300);
  assert.equal(h.controller.getState().controlsVisible, false);
  assert.deepEqual(h.calls.bounds, [], "Direct-video control overlays must not send native resize requests");
  assert.ok(h.surface().querySelector("video") === video);
  assert.equal(video.currentTime, 42); assert.equal(video.playCalls, playCalls); assert.equal(video.loadCalls, loadCalls);
  const escape = await h.document.fire("keydown", { key: "Escape" }); await settle();
  assert.equal(escape.defaultPrevented, true);
  assert.equal(h.controller.getState().opened, true, "First Esc must leave scenery open");
  assert.equal(h.controller.getState().immersive, false);
  assert.equal(h.document.body.classList.contains("scenery-immersive"), false);
  assert.equal(h.calls.immersive.at(-1), false);
  assert.ok(h.surface().querySelector("video") === video, "Leaving immersive mode must retain direct video"); assert.equal(video.currentTime, 42);
  await h.document.fire("keydown", { key: "Escape" }); await settle();
  assert.equal(h.controller.getState().opened, false); assert.equal(video.paused, true);
});

test("壁纸UI沉浸：悬停显控停止隐藏，离开到透传背景后恢复自动隐藏", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready(); await h.controller.choose("video");
  await h.controller.setImmersive(true); await h.reveal({ visible: true });
  await h.toolbar().fire("pointerenter"); await h.toolbar().fire("pointermove");
  await h.runTimers(300);
  assert.equal(h.controller.getState().controlsVisible, true, "Hovering a control must keep it reachable");
  await h.toolbar().fire("pointerleave", { relatedTarget: null });
  await h.runTimers(300);
  assert.equal(h.controller.getState().controlsVisible, false, "Native input-region departure must restart auto-hide");
});

test("壁纸UI沉浸原生：显控预留48px供操作，隐藏恢复全视口且不重启场景", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready(); await h.controller.choose("scene");
  assert.equal(h.calls.sceneOpen, 1);
  assert.deepEqual(plain(h.calls.nativeRects[0]), { id: "scene", x: 40, y: 40, width: 920, height: 720 });
  assert.equal(typeof h.controller.setImmersive, "function");
  await h.controller.setImmersive(true); await h.runTimers(300);
  const opens = h.calls.sceneOpen, closes = h.calls.nativeClose;
  assert.equal(h.controller.getState().controlsVisible, false);
  assert.deepEqual(plain(h.calls.bounds.at(-1)), { x: 0, y: 0, width: 1000, height: 800 });
  await h.reveal({ visible: true });
  assert.equal(h.controller.getState().controlsVisible, true);
  assert.equal(h.toolbar().hidden, false);
  assert.deepEqual(plain(h.calls.bounds.at(-1)), { x: 0, y: 48, width: 1000, height: 752 });
  await h.runTimers(300);
  assert.equal(h.controller.getState().controlsVisible, false);
  assert.deepEqual(plain(h.calls.bounds.at(-1)), { x: 0, y: 0, width: 1000, height: 800 });
  assert.equal(h.calls.sceneOpen, opens); assert.equal(h.calls.nativeClose, closes);
  await h.controller.setImmersive(false);
  assert.equal(h.controller.getState().immersive, false);
  assert.deepEqual(plain(h.calls.bounds.at(-1)), { x: 40, y: 40, width: 920, height: 720 });
});

test("壁纸UI无画面视频：先停止清源，只有手动确认才原生兼容播放且不冒称静音", async t => {
  const h = harness({ videoWidth: 0 }); t.after(() => h.controller.dispose()); await h.ready();
  await h.controller.choose("video"); const video = h.videos[0];
  assert.ok(video, "Direct playback was inspected before choosing a fallback");
  assert.equal(video.paused, true); assert.equal(video.src, "");
  assert.equal(h.controller.getState().mode, "video-preview");
  assert.match(h.surface().querySelector(".wp-native-video-title").textContent, /编码不支持直接播放/);
  const compatibility = h.surface().querySelector(".wp-native-video");
  assert.equal(compatibility.textContent, "使用 Wallpaper Engine 兼容播放");
  assert.equal(h.surface().querySelector(".wp-native-video-audio").textContent, "声音沿用 Wallpaper Engine 设置");
  assert.equal(h.calls.nativeOpen, 0, "Decoder failure must never silently enable native audio");
  await compatibility.fire("click");
  assert.equal(h.calls.nativeOpen, 1); assert.equal(h.controller.getState().mode, "video-native");
  assert.equal(h.mute().disabled, true); assert.equal(h.mute().textContent, "WE 声音");
  assert.equal(h.mute().attrs["aria-pressed"], "false"); assert.match(h.mute().title, /声音沿用 Wallpaper Engine 设置/);
  await h.controller.openLibrary(); assert.equal(h.calls.nativeClose, 1);
  await h.controller.closeLibrary(); assert.equal(h.calls.nativeOpen, 2);
  assert.equal(h.controller.getState().mode, "video-native");
  await h.controller.setOpen(false); assert.equal(h.calls.nativeClose, 2);
  assert.equal(h.controller.getState().opened, false);
});

test("壁纸UI解码错误：同样保留静态预览及手动兼容入口，不自动启动引擎", async t => {
  const h = harness(); t.after(() => h.controller.dispose()); await h.ready();
  await h.controller.choose("video"); const video = h.surface().querySelector("video");
  await video.fire("error");
  assert.equal(video.paused, true); assert.equal(video.src, "");
  assert.equal(h.controller.getState().mode, "video-preview");
  assert.ok(h.surface().querySelector(".wp-native-video")); assert.equal(h.calls.nativeOpen, 0);
});

test("壁纸UI迟到响应：兼容播放等待期间返回毛毡板，旧成功不能复活画面", async t => {
  const h = harness({ videoWidth: 0, pendingNative: true }); t.after(() => h.controller.dispose()); await h.ready();
  await h.controller.choose("video");
  const request = h.surface().querySelector(".wp-native-video").fire("click"); await settle();
  assert.equal(h.calls.nativeOpen, 1);
  await h.controller.setOpen(false); assert.equal(h.calls.nativeClose, 1);
  h.resolveNative({ ok: true }); await request;
  assert.equal(h.controller.getState().opened, false);
  assert.notEqual(h.controller.getState().mode, "video-native");
});

test("壁纸UI迟到兼容播放：打开返回再打开后，旧nativeOpen成功不覆盖当前显示", async t => {
  const h = harness({ videoWidth: 0, pendingNative: true }); t.after(() => h.controller.dispose()); await h.ready();
  await h.controller.choose("video");
  const request = h.surface().querySelector(".wp-native-video").fire("click"); await settle();
  await h.controller.setOpen(false); await h.controller.setOpen(true);
  const resumedMedia = h.surface().children[0], mode = h.controller.getState().mode;
  h.resolveNative({ ok: true }); await request; await settle();
  assert.equal(h.controller.getState().opened, true);
  assert.equal(h.controller.getState().mode, mode);
  assert.ok(h.surface().children[0] === resumedMedia, "Late native reply cannot replace the resumed media node");
  assert.notEqual(mode, "video-native");
});

test("壁纸UI关闭失败：原生close失败保留风景及返回入口，不能隐藏为遮挡毛毡板的窗口", async t => {
  const h = harness(); t.after(() => { h.failClose(false); h.controller.dispose(); }); await h.ready();
  await h.controller.choose("scene"); assert.equal(h.calls.sceneOpen, 1);
  assert.deepEqual(h.calls.viewActive, [true]);
  h.failClose(true); await h.controller.setOpen(false);
  assert.equal(h.controller.getState().opened, true);
  assert.equal(h.document.body.classList.contains("scenery-open"), true);
  assert.notEqual(h.document.getElementById("scenery").hidden, true);
  assert.notEqual(h.toolbar().hidden, true);
  assert.deepEqual(h.calls.viewActive, [true], "Failed native close must not notify that the scenery view exited");
  assert.ok(h.toasts.some(message => /关闭失败|未能关闭/.test(message)), "Failed native close needs actionable feedback");
  h.failClose(false); await h.controller.setOpen(false);
  assert.equal(h.controller.getState().opened, false);
  assert.deepEqual(h.calls.viewActive, [true, false]);
});
