const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { findUnobstructedControlPosition: find } = require("../desktop-layer-bridge");
const main = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));

test("控件空位搜索：保持原位，优先最近位移，同距离偏向下方和右方", () => {
  const bounds = { x: 430, y: 250, width: 60, height: 40 };
  assert.deepEqual(find(bounds, [], 500, 300), { x: 430, y: 250 });
  assert.deepEqual(find(bounds, [{ x: 400, y: 0, width: 100, height: 300 }], 500, 300), { x: 334, y: 250 });
  assert.deepEqual(find({ x: 200, y: 200, width: 40, height: 40 }, [{ x: 200, y: 200, width: 40, height: 40 }], 500, 500), { x: 200, y: 246 });
  assert.equal(find(bounds, [{ x: 0, y: 0, width: 500, height: 300 }], 500, 300), null);
  assert.equal(find({ ...bounds, width: 600 }, [], 500, 300), null);
});

test("控件空位搜索：对小桌面独立穷举核对最近解，菜单整体不重叠任何图标", () => {
  for (const icons of [[{ x: 31, y: 0, width: 19, height: 40 }],
    [{ x: 30, y: 15, width: 20, height: 25 }, { x: 17, y: 0, width: 10, height: 26 }],
    [{ x: 0, y: 0, width: 50, height: 40 }]]) {
    const b = { x: 38, y: 28, width: 10, height: 10 }, result = find(b, icons, 50, 40);
    let best = null, distance = Infinity;
    for (let y = 0; y <= 30; y++) for (let x = 0; x <= 40; x++) {
      if (icons.some(icon => x < icon.x + icon.width + 6 && x + 16 > icon.x && y < icon.y + icon.height + 6 && y + 16 > icon.y)) continue;
      const score = (x - b.x) ** 2 + (y - b.y) ** 2;
      if (score < distance || score === distance && (y > best.y || y === best.y && x > best.x)) { best = { x, y }; distance = score; }
    }
    assert.deepEqual(result, best);
  }
});

function applyHarness() {
  const sent = [], context = vm.createContext({
    desktopInputRects: [], desktopControlBounds: { x: 100, y: 100, width: 50, height: 50 }, lastDesktopControlPosition: "",
    desktopInputOverlayActive: false, inputOverlayReady: true, previewTop: false,
    inputOverlay: { isDestroyed: () => false, isVisible: () => true, hide() {} },
    win: { isDestroyed: () => false, webContents: { getZoomFactor: () => 1.25, send: (name, value) => sent.push({ name, value: plain(value) }) } },
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 1.5 }) },
    recordDesktopLayerStatus() {}, setInputOverlayMouse() {},
    response: { ok: true, attached: true, controlPosition: { x: 187.5, y: 375 } },
  });
  context.requestDesktopLayer = async () => context.response;
  const start = main.indexOf("  async function applyDesktopInputRegions("), end = main.indexOf("  function disableDesktopInputOverlay(", start);
  vm.runInContext(main.slice(start, end) + "\nglobalThis.apply = applyDesktopInputRegions", context);
  return { context, sent };
}

test("控件位置IPC：物理位置换回CSS，watchdog相同结果不重复发，null和迟到响应安全处理", async () => {
  const h = applyHarness();
  await h.context.apply(); await h.context.apply();
  assert.deepEqual(h.sent, [{ name: "desktop-control-position", value: { x: 100, y: 200 } }]);
  h.context.response = { ok: true, attached: true, controlPosition: null };
  await h.context.apply(); await h.context.apply();
  assert.equal(h.sent.length, 2); assert.equal(h.sent[1].value, null);
  let complete;
  h.context.requestDesktopLayer = () => new Promise(resolve => { complete = resolve; });
  const pending = h.context.apply();
  h.context.desktopControlBounds = { x: 0, y: 0, width: 60, height: 60 };
  complete({ ok: true, attached: true, controlPosition: { x: 300, y: 300 } }); await pending;
  assert.equal(h.sent.length, 2, "An old layout's result cannot move the newly opened menu");
});

test("控件bbox IPC：仅主renderer的纯有限矩形被保存，旧调用清除附加位置", () => {
  const calls = [], sent = [], handlers = new Map(), contents = {};
  const context = vm.createContext({ win: { webContents: contents }, desktopControlBounds: null, lastDesktopControlPosition: "",
    ipcMain: { on: (name, callback) => handlers.set(name, callback) }, applyDesktopInputRegions: regions => calls.push(plain(regions)) });
  contents.send = (name, value) => sent.push({ name, value });
  const start = main.indexOf('  ipcMain.on("desktop-input-regions"'), end = main.indexOf("  const OVERLAY_INPUT_TYPES", start);
  vm.runInContext(main.slice(start, end), context);
  const receive = handlers.get("desktop-input-regions"), bounds = { x: 100, y: 100, width: 60, height: 80 };
  receive({ sender: {} }, [], bounds); assert.equal(calls.length, 0);
  for (const invalid of [{ ...bounds, extra: 1 }, { ...bounds, x: NaN }, { ...bounds, width: -1 }, []]) receive({ sender: contents }, [], invalid);
  assert.equal(calls.length, 0);
  receive({ sender: contents }, [], bounds); assert.deepEqual(context.desktopControlBounds, bounds);
  receive({ sender: contents }, []); assert.equal(context.desktopControlBounds, null);
  assert.deepEqual(sent, [{ name: "desktop-control-position", value: null }]);
});

test("控件位置IPC：菜单bbox变化时即使安全位置相同也重新通知renderer计算偏移", async () => {
  const h = applyHarness();
  await h.context.apply();
  h.context.desktopControlBounds = { x: 100, y: 50, width: 60, height: 100 };
  await h.context.apply();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[0].value, h.sent[1].value);
});

test("控件preload：转发可选bbox与位置通知，退订只移除对应监听器", () => {
  const sent = [], subscribed = [], removed = []; let api;
  const ipcRenderer = { send: (...args) => sent.push(args), on: (...args) => subscribed.push(args), removeListener: (...args) => removed.push(args) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../preload.js"), "utf8"), { process: { argv: [] },
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer, webUtils: {} }) });
  const bounds = { x: 1, y: 2, width: 30, height: 40 };
  api.setDesktopInputRegions([], bounds); api.setDesktopInputRegions([]);
  assert.deepEqual(sent.map(plain), [["desktop-input-regions", [], bounds], ["desktop-input-regions", [], null]]);
  const positions = [], unsubscribe = api.onDesktopControlPosition(value => positions.push(value));
  subscribed[0][1]({}, { x: 20, y: 30 }); unsubscribe();
  assert.deepEqual(positions, [{ x: 20, y: 30 }]);
  assert.equal(removed[0][0], "desktop-control-position"); assert.equal(removed[0][1], subscribed[0][1]);
});
