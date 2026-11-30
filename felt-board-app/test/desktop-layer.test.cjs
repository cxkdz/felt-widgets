const test = require("node:test");
const assert = require("node:assert/strict");
const { createDesktopLayerBridge } = require("../desktop-layer-bridge");

function fixture() {
  let parent = 0n, inputParent = 0n;
  const calls = { findWindow: 0, findHost: 0, attach: [], detach: 0, inputAttach: [], inputRegions: [], contextMenus: [] };
  const native = {
    // Koffi returns intptr/HWND values as JavaScript numbers on Windows.
    // Exercise that ABI here so handle comparisons cannot accidentally rely
    // on the test double returning BigInt values.
    findWindow: (pid, title) => {
      calls.findWindow++;
      if (pid !== 321) return 0;
      if (title === "Felt Board Input Overlay") return 201;
      return Number(parent) === 0 ? 200 : 0;
    },
    findHost: () => { calls.findHost++; return 300; },
    findProgman: () => 400,
    getDesktopIconRects: () => [{ x: 20, y: 30, width: 72, height: 80 }],
    showDesktopContextMenu: (x, y) => { calls.contextMenus.push({ x, y }); return { ok: true, dispatched: true }; },
    isWindow: hwnd => [200, 201, 300, 400].includes(Number(hwnd)),
    getWindowPid: hwnd => [200, 201].includes(Number(hwnd)) ? 321 : 0,
    getParent: hwnd => Number(hwnd) === 201 ? Number(inputParent) : Number(parent),
    attach: (hwnd, host, width, height) => { calls.attach.push({ hwnd, host, width, height }); parent = Number(host); },
    attachInputOverlay: (hwnd, width, height, regions, icons) => {
      calls.inputAttach.push({ hwnd, width, height, regions, icons }); inputParent = 400; return 400;
    },
    setInputRegion: (hwnd, width, height, regions, icons) => calls.inputRegions.push({ hwnd, width, height, regions, icons }),
    detach: hwnd => { calls.detach++; assert.equal(hwnd, 200n); parent = 0n; },
  };
  return { bridge: createDesktopLayerBridge({ native, token: "desktop-test-token", intervalMs: 60_000 }), native, calls, getParent: () => parent };
}

async function post(service, body, token = service.token, extraHeaders = {}) {
  return fetch(service.url + "/desktop-layer", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extraHeaders },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("桌面桥接：挂壁纸层、重复请求不重排，交互切换和返回只变更一次", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    let response = await post(service, { mode: "wallpaper", width: 2560, height: 1392 });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, mode: "wallpaper", attached: true, hwnd: "200", host: "300" });
    assert.deepEqual(f.calls.attach, [{ hwnd: 200n, host: 300n, width: 2560, height: 1392 }]);
    response = await post(service, { mode: "wallpaper", width: 2560, height: 1392 });
    assert.equal((await response.json()).attached, true);
    assert.equal(f.calls.attach.length, 1, "重复 pin 不应再调用 SetParent/SetWindowPos");
    response = await post(service, { mode: "interaction" });
    assert.equal((await response.json()).mode, "interaction");
    assert.equal(f.calls.detach, 1);
    response = await post(service, { mode: "interaction" });
    assert.equal((await response.json()).attached, true);
    response = await post(service, { mode: "check" });
    assert.equal((await response.json()).attached, true);
    assert.equal(f.calls.detach, 1, "Koffi 的 number 句柄与 0n 比较不应导致反复重排");
    response = await post(service, { mode: "wallpaper", width: 1920, height: 1040 });
    assert.equal((await response.json()).attached, true);
    assert.equal(f.calls.attach.length, 2);
    assert.equal(f.calls.attach[1].width, 1920);
    assert.equal(f.getParent(), 300);
    assert.equal(f.calls.findWindow, 1, "WorkerW 子窗口应通过已核验 HWND 继续管理，不再依赖 FindWindow 顶层枚举");
  } finally { await f.bridge.close(); }
});

test("桌面桥接：只接受本机认证的固定模式与有限尺寸", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    assert.equal((await post(service, { mode: "wallpaper", width: 100, height: 100 }, "wrong")).status, 404);
    assert.equal((await post(service, { mode: "wallpaper", width: 100, height: 100 }, service.token, { origin: "https://example.com" })).status, 404);
    assert.equal((await post(service, { mode: "wallpaper", width: 100, height: 100, hwnd: "arbitrary" })).status, 400);
    assert.equal((await post(service, { mode: "wallpaper", width: 99999, height: 100 })).status, 400);
    assert.equal((await post(service, { mode: "input-overlay", width: 100, height: 100, regions: [{ x: 99, y: 0, width: 2, height: 10 }] })).status, 400);
    assert.equal((await post(service, "not json")).status, 400);
    assert.equal(f.calls.attach.length, 0);
  } finally { await f.bridge.close(); }
});

test("桌面桥接：透明输入层排除桌面图标矩形，更新时不重复挂载，关闭后命中区清空", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    await post(service, { mode: "wallpaper", width: 2560, height: 1440 });
    const regions = [{ x: 300, y: 120, width: 360, height: 220 }];
    let response = await post(service, { mode: "input-overlay", width: 2560, height: 1440, regions });
    assert.deepEqual(await response.json(), {
      ok: true, mode: "input-overlay", attached: true, hwnd: "201", host: "400", iconCount: 1,
    });
    assert.equal(f.calls.inputAttach.length, 1);
    assert.deepEqual(f.calls.inputAttach[0], {
      hwnd: 201n, width: 2560, height: 1440, regions,
      icons: [{ x: 20, y: 30, width: 72, height: 80 }],
    });
    response = await post(service, { mode: "input-overlay", width: 2560, height: 1440, regions: [{ x: 500, y: 180, width: 240, height: 180 }] });
    assert.equal((await response.json()).attached, true);
    assert.equal(f.calls.inputAttach.length, 1, "region updates must not reparent the overlay");
    assert.equal(f.calls.inputRegions.at(-1).regions[0].x, 500);
    response = await post(service, { mode: "input-overlay-off" });
    assert.equal((await response.json()).ok, true);
    assert.deepEqual(f.calls.inputRegions.at(-1).regions, [], "disabled overlay has an empty hit-test region");
  } finally { await f.bridge.close(); }
});

test("桌面桥接：Electron 窗口未就绪时不做任何层级操作", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    const response = await post(service, { mode: "wallpaper", width: 2560, height: 1392 });
    assert.deepEqual(await response.json(), { ok: false, mode: "wallpaper", attached: false, reason: "window-not-ready" });
    assert.equal(f.calls.findHost, 0);
  } finally { await f.bridge.close(); }
});

test("桌面菜单桥接：认证固定坐标请求只报告已派发，不改变桌面/交互模式", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    let result = await (await post(service, { mode: "context-menu", x: 120, y: 90 })).json();
    assert.equal(result.reason, "window-not-ready"); assert.equal(result.dispatched, false);
    assert.equal(f.calls.contextMenus.length, 0);
    f.bridge.setOwnerPid(321);
    result = await (await post(service, { mode: "context-menu", x: 120, y: 90 })).json();
    assert.deepEqual(result, { ok: true, mode: "context-menu", dispatched: true });
    assert.deepEqual(f.calls.contextMenus, [{ x: 120, y: 90 }]);
    assert.equal(f.bridge.getState().mode, "wallpaper");
    await post(service, { mode: "interaction" });
    result = await (await post(service, { mode: "context-menu", x: -100, y: 70 })).json();
    assert.equal(result.dispatched, true); assert.equal(f.bridge.getState().mode, "interaction");
  } finally { await f.bridge.close(); }
});

test("桌面菜单桥接：拒绝跨源/错误令牌、额外字段和无效int16坐标，不派发任意消息", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    const valid = { mode: "context-menu", x: 120, y: 90 };
    assert.equal((await post(service, valid, "wrong")).status, 404);
    assert.equal((await post(service, valid, service.token, { origin: "https://example.com" })).status, 404);
    for (const extra of [{ hwnd: "123" }, { msg: 0x10 }, { width: 800 }, { regions: [] }]) {
      assert.equal((await post(service, { ...valid, ...extra })).status, 400);
    }
    for (const coordinates of [{ x: 32768 }, { x: -32769 }, { y: 32768 }, { y: -32769 }, { x: 1.5 }, { x: "10" }, { x: null }, { x: NaN }, { y: Infinity }, { x: -1, y: -1 }]) {
      const response = await post(service, { ...valid, ...coordinates });
      assert.equal(response.status, 400); assert.equal((await response.json()).reason, "invalid-point");
    }
    assert.equal((await post(service, '{"mode":"context-menu","x":NaN,"y":3}')).status, 400);
    assert.equal((await post(service, { mode: "context-menu", x: 1 })).status, 400);
    assert.equal(f.calls.contextMenus.length, 0);
  } finally { await f.bridge.close(); }
});

test("桌面菜单桥接：原生越界/Win32失败及异常均如实返回，不伪报成功", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    for (const failure of [{ ok: false, dispatched: false, reason: "outside-desktop" },
      { ok: false, dispatched: false, reason: "context-menu-post-failed", message: "Win32=5" }, undefined, { ok: true }]) {
      f.native.showDesktopContextMenu = () => failure;
      const result = await (await post(service, { mode: "context-menu", x: 100, y: 90 })).json();
      assert.equal(result.ok, false); assert.equal(result.dispatched, false);
      assert.equal(result.reason, failure?.reason || "context-menu-failed");
    }
    f.native.showDesktopContextMenu = () => { throw new Error("native unavailable"); };
    const result = await (await post(service, { mode: "context-menu", x: 100, y: 90 })).json();
    assert.equal(result.ok, false); assert.equal(result.dispatched, false); assert.equal(result.reason, "context-menu-failed");
    assert.equal((await post(service, { mode: "check" })).status, 200, "Failure must not block later HTTP requests");
  } finally { await f.bridge.close(); }
});

test("桌面控件避让桥接：仅显式bbox返回最近位置，图标仍从输入区域扣除，响应不泄露全量图标", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    f.native.getDesktopIconRects = () => [{ x: 400, y: 0, width: 100, height: 300 }];
    const request = { mode: "input-overlay", width: 500, height: 300, regions: [{ x: 430, y: 250, width: 60, height: 40 }],
      controlBounds: { x: 430, y: 250, width: 60, height: 40 } };
    let result = await (await post(service, request)).json();
    assert.deepEqual(result.controlPosition, { x: 334, y: 250 });
    assert.equal("icons" in result, false); assert.ok(JSON.stringify(result).length < 4096);
    assert.deepEqual(f.calls.inputAttach[0].icons, [{ x: 400, y: 0, width: 100, height: 300 }], "Control avoidance never steals icon input");
    const { controlBounds, ...legacy } = request;
    result = await (await post(service, legacy)).json();
    assert.equal("controlPosition" in result, false, "Old requests preserve their response shape");
    for (const invalid of [null, [], { ...controlBounds, x: -1 }, { ...controlBounds, width: 600 }, { ...controlBounds, y: 1.5 },
      { ...controlBounds, hwnd: 123 }, { x: 1, y: 1, width: 1 }, { ...controlBounds, width: 0 }]) {
      const response = await post(service, { ...request, controlBounds: invalid });
      assert.equal(response.status, 400); assert.equal((await response.json()).reason, "invalid-control-bounds");
    }
  } finally { await f.bridge.close(); }
});

test("桌面控件避让桥接：没有完整空位时返回null且保持图标优先", async () => {
  const f = fixture(), service = await f.bridge.listen();
  try {
    f.bridge.setOwnerPid(321);
    f.native.getDesktopIconRects = () => [{ x: 0, y: 0, width: 500, height: 300 }];
    const result = await (await post(service, { mode: "input-overlay", width: 500, height: 300, regions: [],
      controlBounds: { x: 430, y: 250, width: 60, height: 40 } })).json();
    assert.equal(result.controlPosition, null);
    assert.deepEqual(f.calls.inputAttach[0].icons, [{ x: 0, y: 0, width: 500, height: 300 }]);
  } finally { await f.bridge.close(); }
});
