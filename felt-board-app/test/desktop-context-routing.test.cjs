const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = html.indexOf("if (window.felt?.setDesktopInputRegions) {");
const end = html.indexOf("/* —— 幕布开合 —— */", start);
assert.ok(start > 0 && end > start, "The production desktop region reporter must exist");
const source = html.slice(start, end);
const plain = value => JSON.parse(JSON.stringify(value));

// Execute the actual renderer reporter with DOM geometry/visibility adapters.
// These tests exercise IPC output across view changes, not selector spelling.
function harness() {
  const classes = new Set(), nodes = [], reports = [], frames = [], events = new Map();
  let observedMutation, interval;
  const body = { classList: { contains: name => classes.has(name) }, style: {} };
  const add = (selector, rect, { parentElement = body, style = {}, hidden = false } = {}) => {
    const node = { selector, parentElement, style, hidden,
      getBoundingClientRect: () => ({ left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height }),
    };
    nodes.push(node);
    return node;
  };
  const document = {
    body,
    querySelectorAll: selectors => {
      const selected = new Set(selectors.split(","));
      return nodes.filter(node => selected.has(node.selector) && (!node.selector.includes(":not([hidden])") || !node.hidden));
    },
    addEventListener: (name, callback) => events.set(name, callback),
  };
  const context = {
    window: { felt: { setDesktopInputRegions: regions => reports.push(plain(regions)) } }, document,
    getComputedStyle: element => ({ display: "block", visibility: "visible", pointerEvents: "auto", opacity: "1", ...element.style }),
    innerWidth: 1000, innerHeight: 800,
    addEventListener: (name, callback) => events.set(name, callback),
    setInterval: callback => { interval = callback; },
    setTimeout: callback => callback(),
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; },
    MutationObserver: class { constructor(callback) { observedMutation = callback; } observe() {} },
  };
  vm.runInNewContext(source, context);
  return {
    add, classes, reports, frames, events,
    poll: () => interval(),
    mutate: () => observedMutation(),
    flush: () => { for (const frame of frames.splice(0)) frame(); },
    latest: () => reports.at(-1),
    regionAt: (x, y) => reports.at(-1).some(rect => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height),
  };
}

test("风景开关：覆盖的旧组件立即释放输入，回板后恢复组件点击", () => {
  const h = harness();
  h.add(".item", { x: 100, y: 200, width: 220, height: 130 });
  h.add("#scenery", { x: 30, y: 30, width: 940, height: 740 });
  h.add("#sceneryBtn", { x: 460, y: 0, width: 80, height: 24 });
  h.poll();
  assert.equal(h.regionAt(150, 250), true, "Visible board widgets receive input");
  h.classes.add("scenery-open"); h.mutate(); h.flush();
  assert.equal(h.regionAt(150, 250), false, "Covered widgets must leave Explorer's context-menu area clear");
  assert.equal(h.regionAt(500, 12), true, "The return-to-board switch stays reachable");
  assert.equal(h.regionAt(500, 500), false, "The scenery background belongs to Explorer");
  h.classes.delete("scenery-open"); h.mutate(); h.flush();
  assert.equal(h.regionAt(150, 250), true, "Returning restores widget input without a polling delay");
});

test("沉浸模式：隐藏工具条不拦截输入，唤出后仅按钮接收点击", () => {
  const h = harness(); h.classes.add("scenery-open"); h.classes.add("scenery-immersive");
  h.add(".item", { x: 100, y: 200, width: 220, height: 130 });
  const toolbar = { parentElement: null, hidden: true, style: {} };
  h.add("#wallpaperLibraryButton", { x: 700, y: 7, width: 70, height: 30 }, { parentElement: toolbar });
  h.add("#wallpaperBackButton", { x: 900, y: 7, width: 70, height: 30 }, { parentElement: toolbar });
  h.poll(); assert.deepEqual(h.latest(), []);
  toolbar.hidden = false; h.mutate(); h.flush();
  assert.equal(h.regionAt(730, 20), true); assert.equal(h.regionAt(930, 20), true);
  assert.equal(h.regionAt(500, 20), false, "The unused toolbar gap stays with Explorer");
  assert.equal(h.regionAt(150, 250), false, "Immersion cannot revive covered board widgets");
  toolbar.style.opacity = "0"; h.mutate(); h.flush();
  assert.deepEqual(h.latest(), [], "A transparent toolbar cannot leave invisible click blockers");
});

test("壁纸库：对话框、搜索区、滚动区及关闭遮罩均可操作，关闭后背景透传", () => {
  const h = harness(); h.classes.add("scenery-open");
  const library = h.add("#wallpaperLibrary:not([hidden])", { x: 0, y: 0, width: 1000, height: 800 }, { hidden: true });
  h.poll(); assert.equal(h.regionAt(500, 400), false);
  library.hidden = false; h.mutate(); h.flush();
  for (const point of [[500, 140], [500, 400], [20, 400], [970, 40]]) {
    assert.equal(h.regionAt(...point), true, "All of the visible modal must route to the renderer");
  }
  library.hidden = true; h.mutate(); h.flush();
  assert.equal(h.regionAt(500, 400), false);
});

test("视频回退与地图：当前页面控件可点击，被覆盖的板上组件不能抢输入", () => {
  const h = harness();
  h.add(".item", { x: 100, y: 200, width: 220, height: 130 });
  h.add("#wallpaperSurface .wp-native-video", { x: 400, y: 700, width: 200, height: 40 });
  h.add("#mapStage.open .map-panel", { x: 350, y: 150, width: 600, height: 500 });
  h.classes.add("scenery-open"); h.poll();
  assert.equal(h.regionAt(500, 720), true); assert.equal(h.regionAt(150, 250), false);
  h.classes.delete("scenery-open"); h.classes.add("map-open"); h.mutate(); h.flush();
  assert.equal(h.regionAt(500, 400), true); assert.equal(h.regionAt(150, 250), false);
  assert.equal(h.regionAt(500, 720), false, "Inactive scenery controls cannot intercept the map's backdrop");
});

test("区域可见性和边界：隐藏祖先、禁用鼠标、屏幕外区域不会截获输入", () => {
  const h = harness();
  h.add(".item", { x: -10, y: -20, width: 50, height: 60 });
  h.add(".item", { x: 980, y: 790, width: 100, height: 100 });
  h.add(".item", { x: 1100, y: 900, width: 100, height: 100 });
  h.add(".item", { x: 100, y: 100, width: 100, height: 100 }, { parentElement: { style: { display: "none" } } });
  h.add(".item", { x: 200, y: 200, width: 100, height: 100 }, { style: { pointerEvents: "none" } });
  h.poll();
  assert.deepEqual(h.latest(), [{ x: 0, y: 0, width: 40, height: 40 }, { x: 980, y: 790, width: 20, height: 10 }]);
  const count = h.reports.length;
  h.poll(); h.mutate(); h.mutate(); assert.equal(h.frames.length, 1); h.flush();
  assert.equal(h.reports.length, count, "Unchanged geometry does not flood native region updates");
});

test("桌面手柄：可见旋钮/删除按钮扩展部件命中区，包含短缝且隐藏后释放", () => {
  const h = harness();
  const photo = h.add(".item", { x: 100, y: 100, width: 200, height: 200 });
  const rotation = h.add(".rot-h", { x: 185, y: 308, width: 22, height: 22 }, { parentElement: photo });
  const remove = h.add(".del", { x: 291, y: 91, width: 20, height: 20 }, { parentElement: photo });
  photo.querySelectorAll = () => [rotation, remove];
  h.poll();
  assert.equal(h.regionAt(195, 320), true, "The external rotation knob receives desktop input");
  assert.equal(h.regionAt(195, 304), true, "The short route to the knob cannot drop hover");
  assert.equal(h.regionAt(305, 95), true, "The external half of delete remains clickable");
  assert.equal(h.regionAt(110, 320), false, "Empty space beside the short knob corridor stays with Explorer");
  assert.deepEqual(plain(photo.__desktopInputControlRegions), [{ left: 185, top: 300, right: 207, bottom: 330 },
    { left: 291, top: 91, right: 311, bottom: 111 }]);
  rotation.style.opacity = "0"; remove.hidden = true; h.mutate(); h.flush();
  assert.equal(h.regionAt(195, 320), false); assert.equal(h.regionAt(305, 95), false);
  h.classes.add("scenery-open"); h.mutate(); h.flush();
  assert.equal(h.regionAt(150, 150), false, "Scenery still releases the entire covered item");
});
