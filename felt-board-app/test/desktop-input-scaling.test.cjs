const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const main = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
const start = main.indexOf("  async function requestDesktopLayer(");
const end = main.indexOf("  function setInputOverlayMouse(", start);
assert.ok(start > 0 && end > start, "The production desktop bridge request must exist");

async function request(scaleFactor, regions, mode = "input-overlay", point = null, controlBounds = null, zoom = 1) {
  let payload;
  const context = vm.createContext({
    Buffer, desktopLayerUrl: "http://127.0.0.1:1", desktopLayerToken: "test-only",
    desktopControlBounds: controlBounds, win: { webContents: { getZoomFactor: () => zoom } },
    screen: { getPrimaryDisplay: () => ({ workArea: { width: 1920, height: 1080 }, scaleFactor }) },
    http: { request(_url, _options, receive) {
      return {
        on() { return this; },
        end(body) {
          payload = JSON.parse(body);
          receive({ on(name, handler) {
            if (name === "data") handler(Buffer.from('{"ok":true,"attached":true}'));
            if (name === "end") handler();
          } });
        },
      };
    } },
  });
  vm.runInContext(main.slice(start, end) + "\nglobalThis.request = requestDesktopLayer;", context);
  assert.equal((await context.request(mode, regions, point)).ok, true);
  return payload;
}

test("桌面输入缩放：125%和150%右下边缘取整不能使整批区域越界失效", async () => {
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    const regions = [
      { x: 1722, y: 882, width: 198, height: 198 },
      { x: 1721, y: 881, width: 199, height: 199 },
    ];
    const payload = await request(scale, regions);
    assert.equal(payload.regions.length, 2);
    for (const rect of payload.regions) {
      assert.ok(rect.x + rect.width <= payload.width, "right edge at " + scale);
      assert.ok(rect.y + rect.height <= payload.height, "bottom edge at " + scale);
      assert.equal(rect.x + rect.width, payload.width);
      assert.equal(rect.y + rect.height, payload.height);
    }
  }
});

test("桌面控件避让：原始控件bbox和实际输入区域均按DPI×zoom转换，旧请求保持无额外字段", async () => {
  const rect = { x: 500, y: 400, width: 100, height: 150 };
  const payload = await request(1.5, [rect], "input-overlay", null, rect, 1.25);
  assert.deepEqual(payload.controlBounds, { x: 938, y: 750, width: 187, height: 281 });
  assert.deepEqual(payload.regions, [payload.controlBounds]);
  assert.equal("controlBounds" in await request(1, [rect]), false);
});

test("桌面右键请求只传固定菜单模式和物理坐标，不附带窗口句柄或尺寸", async () => {
  assert.deepEqual(await request(1.5, [], "context-menu", { x: 225, y: 225 }), { mode: "context-menu", x: 225, y: 225 });
});

test("桌面输入缩放：区域按两端坐标转换并裁入屏幕，屏幕外及零物理尺寸区域不截获输入", async () => {
  const payload = await request(1.25, [
    { x: 12, y: 20, width: 120, height: 80 },
    { x: 1900, y: 1060, width: 50, height: 50 },
    { x: 1920, y: 1080, width: 5, height: 5 },
    { x: 1, y: 1, width: 0.001, height: 0.001 },
  ]);
  assert.deepEqual(payload.regions, [
    { x: 15, y: 25, width: 150, height: 100 },
    { x: 2375, y: 1325, width: 25, height: 25 },
  ]);
  const wallpaper = await request(1.25, [], "wallpaper");
  assert.deepEqual(wallpaper, { mode: "wallpaper", width: 2400, height: 1350 });
});
