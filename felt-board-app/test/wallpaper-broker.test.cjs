const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createWallpaperBroker, validBody, validBounds } = require("../wallpaper-broker");
const { createWallpaperClient } = require("../wallpaper-client");
const { launch } = require("../scripts/launch.cjs");

// These tests only use ephemeral 127.0.0.1 HTTP servers and injected in-memory
// catalogues/controllers. They never launch WE/Electron or read user media.
const token = "1".repeat(64), wallpaperToken = "2".repeat(64);
const bounds = { x: 44, y: 90, width: 800, height: 500 };

function mocks() {
  const calls = [], entries = new Map([
    ["scene-a", { id: "scene-a", mode: "scene", available: true, playPath: path.resolve("test-scene", "project.json") }],
    ["video-a", { id: "video-a", mode: "video", available: true, playPath: path.resolve("test-video.mp4") }],
    ["missing-a", { id: "missing-a", mode: "scene", available: false, playPath: "" }],
  ]);
  const state = { items: [...entries.values()], roots: [], selectedId: null, enginePath: path.resolve("fixture-engine", "wallpaper64.exe"), marker: "library-state" };
  const library = {
    refresh: async () => { calls.push(["refresh"]); return state; },
    getState: () => { calls.push(["getState"]); return state; },
    getEntry: id => { calls.push(["getEntry", id]); return entries.get(id) || null; },
    addPath: async file => { calls.push(["add", file]); return { ...state, roots: [file] }; },
    setPreference: async (id, patch) => { calls.push(["preference", id, patch]); return state; },
    restoreHidden: async () => { calls.push(["restore"]); return state; },
    select: async id => { calls.push(["select", id]); return { ...state, selectedId: id }; },
  };
  const controller = {
    setOwnerPid: pid => { calls.push(["owner", pid]); },
    getState: () => { calls.push(["nativeState"]); return { active: true, windowName: "fixture-owned-window" }; },
    open: async value => { calls.push(["open", value]); return { ok: true, marker: "native-open" }; },
    updateBounds: async value => { calls.push(["bounds", value]); return { ok: true, marker: "native-bounds" }; },
    close: async () => { calls.push(["close"]); return { ok: true, marker: "native-close" }; },
  };
  return { calls, state, entries, library, controller };
}

async function fixture(t) {
  const values = mocks();
  const broker = await createWallpaperBroker({ ...values, token: wallpaperToken });
  t.after(() => broker.close());
  return { ...values, broker, post: (body, options) => request(broker.url, body, options) };
}

function request(url, value, options = {}) {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const headers = { Authorization: "Bearer " + wallpaperToken, "Content-Type": "application/json", ...options.headers };
  if (!options.chunked && headers["Content-Length"] === undefined) headers["Content-Length"] = Buffer.byteLength(body);
  for (const name of Object.keys(headers)) if (headers[name] === null) delete headers[name];
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(options.route || "/wallpaper", url), { method: options.method || "POST", headers, agent: false }, res => {
      let text = ""; res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; }); res.on("error", reject);
      res.on("end", () => { let json; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, json, text }); });
    });
    req.setTimeout(3000, () => req.destroy(Error("test request exceeded 3 seconds")));
    req.on("error", reject); req.end(body);
  });
}

test("壁纸broker拒绝无认证、错误令牌、任何Origin、错误方法/路由/编码和超大JSON", async t => {
  const f = await fixture(t);
  for (const [options, expected] of [
    [{ headers: { Authorization: null } }, 403],
    [{ headers: { Authorization: "Bearer " + "a".repeat(64) } }, 403],
    [{ headers: { Authorization: "Bearer abc" } }, 403],
    [{ headers: { Origin: "https://example.com" } }, 403],
    [{ headers: { Origin: "" } }, 403],
    [{ method: "GET" }, 404], [{ route: "/seek" }, 404],
    [{ headers: { "Content-Type": "text/plain" } }, 415],
    [{ headers: { "Content-Encoding": "gzip" } }, 413],
  ]) {
    const response = await f.post({ action: "get" }, options);
    assert.equal(response.status, expected, JSON.stringify(options));
    assert.equal(response.json.ok, false);
  }
  assert.equal((await f.post("x".repeat(32769))).status, 413);
  assert.equal((await f.post("x".repeat(32769), { chunked: true })).status, 413);
  assert.deepEqual(f.calls, []);
});

test("壁纸broker参数白名单不接受额外字段、任意命令、URL或任意Scene文件路径", async t => {
  const f = await fixture(t);
  const invalid = ["not JSON", "null", "[]", {}, { action: "exec", command: "anything" },
    { action: "get", url: "https://example.com" }, { action: "close", location: "all" },
    { action: "add", path: "https://example.com/wallpaper.pkg" }, { action: "add", path: "relative.pkg" },
    { action: "select", id: "../other" }, { action: "preference", id: "scene-a", patch: { exec: true } },
    { action: "preference", id: "scene-a", patch: { hidden: "true" } },
    { action: "open", id: "scene-a", parentHwnd: "123", bounds, playPath: path.resolve("arbitrary.pkg") },
    { action: "open", id: "scene-a", parentHwnd: "123", bounds, command: "openWallpaper" }];
  for (const value of invalid) {
    const response = await f.post(value);
    assert.equal(response.status, 400, JSON.stringify(value));
    assert.equal(response.json.ok, false);
  }
  assert.deepEqual(f.calls, []);
  for (const id of ["unregistered-id", "video-a", "missing-a"]) {
    const response = await f.post({ action: "open", id, parentHwnd: "123", bounds });
    assert.equal(response.status, 200); assert.equal(response.json.ok, false);
  }
  assert.equal(f.calls.filter(call => call[0] === "open").length, 0);
});

test("壁纸broker验证parent/bounds并仅向控制器传注册Scene的固定路径，close不接收全局目标", async t => {
  const f = await fixture(t);
  const open = { action: "open", id: "scene-a", parentHwnd: "123456789", bounds };
  for (const parentHwnd of [123, "0", "-1", "0x123", "123;anything", "1".repeat(21)]) assert.equal((await f.post({ ...open, parentHwnd })).status, 400);
  for (const bad of [{ ...bounds, x: -1 }, { ...bounds, width: 0 }, { ...bounds, height: 40000 },
    { ...bounds, x: 32700 }, { ...bounds, other: 1 }, { x: 1, y: 2, width: 3 }, { ...bounds, width: "500" }]) {
    assert.equal(validBounds(bad), false); assert.equal((await f.post({ ...open, bounds: bad })).status, 400);
  }
  assert.equal(validBody({ action: "bounds", parentHwnd: "123", bounds }), true);
  f.broker.setOwnerPid(4242);
  const opened = await f.post(open);
  assert.equal(opened.json.marker, "native-open");
  assert.deepEqual(f.calls.find(call => call[0] === "open")[1], {
    enginePath: f.state.enginePath, playPath: f.entries.get("scene-a").playPath,
    parentHwnd: open.parentHwnd, bounds,
  });
  assert.deepEqual(f.calls.find(call => call[0] === "owner"), ["owner", 4242]);
  assert.equal((await f.post({ action: "bounds", parentHwnd: "123456789", bounds })).json.marker, "native-bounds");
  assert.deepEqual(f.calls.find(call => call[0] === "bounds")[1], { parentHwnd: "123456789", bounds });
  assert.equal((await f.post({ action: "close" })).json.marker, "native-close");
  assert.equal(f.calls.filter(call => call[0] === "close").length, 1);
  assert.equal((await f.post({ action: "state" })).json.state.windowName, "fixture-owned-window");
});

test("壁纸broker传递get/refresh/add/prefs/restore/select并以真实HTTP向client报告业务错误", async t => {
  const f = await fixture(t), client = createWallpaperClient({ url: f.broker.url, token: wallpaperToken });
  assert.equal(client.available, true);
  assert.equal((await client.request("get")).state.marker, "library-state");
  assert.equal((await client.request("get")).state.marker, "library-state");
  assert.equal(f.calls.filter(call => call[0] === "refresh").length, 1, "Repeated get should use the loaded catalogue");
  await client.request("refresh"); assert.equal(f.calls.filter(call => call[0] === "refresh").length, 2);
  const file = path.resolve("fixture", "project.json");
  assert.deepEqual((await client.request("add", { path: file })).state.roots, [file]);
  await client.request("preference", { id: "scene-a", patch: { favorite: true, hidden: false } });
  assert.deepEqual(f.calls.find(call => call[0] === "preference"), ["preference", "scene-a", { favorite: true, hidden: false }]);
  assert.equal((await client.request("select", { id: "scene-a" })).state.selectedId, "scene-a");
  assert.equal((await client.request("select", { id: null })).state.selectedId, null);
  await client.request("restore"); assert.equal(f.calls.filter(call => call[0] === "restore").length, 1);
  f.library.refresh = async () => { throw Error("fixture catalogue unavailable"); };
  const error = await client.request("refresh");
  assert.equal(error.ok, false); assert.match(error.message, /fixture catalogue unavailable/);
});

test("壁纸client拒绝缺失或非loopback环境，关闭服务/错误HTTP/错误JSON不会误报成功", async t => {
  for (const options of [{ url: "", token: "" }, { url: "https://127.0.0.1:12345", token },
    { url: "http://example.com:12345", token }, { url: "http://127.0.0.1:12345/not-root", token },
    { url: "http://user@127.0.0.1:12345", token }, { url: "http://127.0.0.1:12345?secret=1", token },
    { url: "http://127.0.0.1:12345", token: "bad" }]) {
    const client = createWallpaperClient(options);
    assert.equal(client.available, false);
    const response = await client.request("get"); assert.equal(response.ok, false); assert.match(response.message, /start\.cmd|快捷方式/);
  }
  let mode = "invalid-json";
  const server = http.createServer((_req, res) => {
    if (mode === "bad-http") { res.writeHead(500, { "Content-Type": "application/json" }); res.end('{"ok":true}'); }
    else if (mode === "bad-shape") res.end('{"ok":"true"}');
    else res.end("not JSON");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = createWallpaperClient({ url: "http://127.0.0.1:" + server.address().port, token });
  for (const kind of ["invalid-json", "bad-http", "bad-shape"]) {
    mode = kind;
    const response = await client.request("get"); assert.equal(response.ok, false); assert.match(response.message, /回应无效/);
  }
  await new Promise(resolve => server.close(resolve));
  const disconnected = await client.request("get"); assert.equal(disconnected.ok, false); assert.match(disconnected.message, /连接不可用/);
});

test("壁纸broker关闭为幂等，只关闭自己的控制器与监听端口", async () => {
  const f = mocks(), broker = await createWallpaperBroker({ ...f, token: wallpaperToken });
  const client = createWallpaperClient({ url: broker.url, token: broker.token });
  await broker.close(); await broker.close();
  assert.equal(f.calls.filter(call => call[0] === "close").length, 1);
  assert.equal((await client.request("get")).ok, false);
});

test("launcher三服务私有环境/ownerPID/无shell/no-sandbox在正常与错误退出时各清理一次", async () => {
  for (const outcome of ["exit", "error", "throw", "signal"]) {
    let captured, mediaCloses = 0, wallpaperCloses = 0, desktopCloses = 0;
    const ownerPids = [], desktopOwnerPids = [];
    const promise = launch(["--preview-top", "scripts/fixture.cjs"], {
      createBroker: async () => ({ url: "http://127.0.0.1:12345", token, close: async () => { mediaCloses++; } }),
      createWallpaperService: async () => ({ url: "http://127.0.0.1:12346", token: wallpaperToken,
        setOwnerPid: pid => ownerPids.push(pid), close: async () => { wallpaperCloses++; } }),
      createDesktopService: async () => ({
        listen: async () => ({ url: "http://127.0.0.1:12347", token: "desktop-token" }),
        setOwnerPid: pid => desktopOwnerPids.push(pid), close: async () => { desktopCloses++; },
      }),
      spawnProcess: (exe, args, options) => {
        captured = { exe, args, options };
        if (outcome === "throw") throw Error("fixture spawn throws");
        const child = new EventEmitter(); child.pid = 98765; child.kill = () => {};
        setImmediate(() => outcome === "error" ? child.emit("error", Error("fixture process error"))
          : child.emit("exit", outcome === "signal" ? null : 0, outcome === "signal" ? "SIGTERM" : null));
        return child;
      },
    });
    if (["error", "throw"].includes(outcome)) await assert.rejects(promise, /fixture/);
    else assert.equal(await promise, outcome === "signal" ? 1 : 0);
    assert.equal(mediaCloses, 1, outcome); assert.equal(wallpaperCloses, 1, outcome); assert.equal(desktopCloses, 1, outcome);
    assert.deepEqual(ownerPids, outcome === "throw" ? [] : [98765]);
    assert.deepEqual(desktopOwnerPids, outcome === "throw" ? [] : [98765]);
    assert.equal(captured.options.env.FELT_MEDIA_BROKER_TOKEN, token);
    assert.equal(captured.options.env.FELT_WALLPAPER_BROKER_TOKEN, wallpaperToken);
    assert.equal(captured.options.env.FELT_WALLPAPER_BROKER_URL, "http://127.0.0.1:12346");
    assert.equal(captured.options.env.FELT_DESKTOP_LAYER_TOKEN, "desktop-token");
    assert.equal(captured.options.env.FELT_DESKTOP_LAYER_URL, "http://127.0.0.1:12347");
    assert.equal(captured.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(captured.options.shell, false); assert.equal(captured.options.windowsHide, true);
    assert.equal(captured.args.filter(arg => arg === "--no-sandbox").length, 1);
    assert.ok(captured.args.includes("--preview-top")); assert.ok(captured.args.at(-1).endsWith("fixture.cjs"));
    assert.ok(!captured.args.join(" ").includes(token) && !captured.args.join(" ").includes(wallpaperToken) && !captured.args.join(" ").includes("desktop-token"), "Private service tokens must not appear in command-line arguments");
  }
});
