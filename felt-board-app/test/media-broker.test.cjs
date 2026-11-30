const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { createMediaBroker } = require("../media-broker");
const { createNeteaseSeekClient } = require("../netease-seek-client");
const { launch } = require("../scripts/launch.cjs");
const token = "a".repeat(64);
const data = { positionMs: 12345, songId: "42", durationMs: 180000 };
function request(url, { headers = {}, method = "POST", body = JSON.stringify(data), route = "/seek" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, url), { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => body += chunk); res.on("end", () => resolve({ status: res.statusCode, value: JSON.parse(body) }));
    }); req.on("error", reject); req.end(body);
  });
}

test("broker仅接受认证JSON seek；跨源、非ASCII认证、类型/结构/体积/路由错误均不派发", async () => {
  const calls = [];
  const broker = await createMediaBroker({ token, seeker: { isAvailable: () => true, stop() {}, seek: async (...args) => { calls.push(args); return { ok: false, error: "test" }; } } });
  try {
    assert.match(broker.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const options of [
      { headers: { Authorization: "Bearer " + "b".repeat(64) } },
      { headers: { Authorization: "Bearer " + "a".repeat(63) + "é" } },
      { headers: { Origin: "http://127.0.0.1" } },
      { headers: { "Content-Type": "text/plain" } },
      { method: "GET" }, { route: "/other" }, { body: "{" },
      { body: JSON.stringify({ ...data, command: "play" }) },
      { body: JSON.stringify({ ...data, songId: 42 }) },
      { body: JSON.stringify({ ...data, positionMs: -1 }) },
      { body: "x".repeat(2049) },
    ]) assert.ok((await request(broker.url, options)).status >= 400);
    assert.equal(calls.length, 0);
    assert.equal((await request(broker.url)).status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], data.positionMs);
    assert.equal(calls[0][1].songId, "42");
  } finally { await broker.close(); }
});

test("client校验真实ACK、曲目守卫、独立截止及stop；broker随关闭停止服务", async () => {
  let mode = "success", active, stopped = false;
  const broker = await createMediaBroker({ token, seeker: { isAvailable: () => true, stop() { stopped = true; }, seek: async (positionMs, options) => {
    active = options.isCurrent;
    if (mode === "hang") return new Promise(() => {});
    return { ok: true, action: "seek", songId: mode === "wrong" ? "43" : options.songId, positionMs, acknowledgedBy: "netease-log" };
  } } });
  const client = createNeteaseSeekClient({ url: broker.url, token, timeoutMs: 70 });
  try {
    assert.equal((await client.seek(data.positionMs, data)).ok, true);
    mode = "wrong";
    assert.equal((await client.seek(data.positionMs, data)).error, "failed");
    mode = "hang";
    assert.equal((await client.seek(data.positionMs, data)).error, "timeout");
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(active(), false);
    let current = true;
    const pending = client.seek(data.positionMs, { ...data, isCurrent: () => current });
    current = false;
    assert.equal((await pending).error, "track-changed");
    const stopping = client.seek(data.positionMs, data);
    client.stop();
    assert.equal((await stopping).error, "unavailable");
    assert.equal(createNeteaseSeekClient({ url: "https://example.com", token }).isAvailable(), false);
    assert.equal(createNeteaseSeekClient({ url: undefined, token: undefined }).unavailableReason, "launcher-required");
  } finally { client.stop(); await broker.close(); }
  assert.equal(stopped, true);
  await assert.rejects(request(broker.url), /ECONNREFUSED|socket hang up/);
});

test("launcher传递私有broker环境且强制no-sandbox，Electron正常/单实例退出或启动错误均关闭broker", async () => {
  for (const fail of [false, true]) {
    let closed = 0, captured;
    const code = launch(["--no-sandbox", "scripts/verify-seek-ui.cjs"], {
      createBroker: async () => ({ url: "http://127.0.0.1:12345", token, close: async () => { closed++; } }),
      createWallpaperService: async () => null,
      createDesktopService: async () => null,
      spawnProcess: (exe, args, options) => { captured = { exe, args, options }; const child = new EventEmitter(); child.kill = () => {};
        setImmediate(() => fail ? child.emit("error", new Error("launcher test")) : child.emit("exit", 0, null)); return child; },
    });
    if (fail) await assert.rejects(code, /launcher test/); else assert.equal(await code, 0);
    assert.equal(closed, 1);
    assert.ok(captured.args.includes("--no-sandbox"));
    assert.ok(captured.args.at(-1).endsWith("verify-seek-ui.cjs"));
    assert.equal(captured.options.env.FELT_MEDIA_BROKER_TOKEN, token);
    assert.equal(captured.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(captured.options.windowsHide, true);
  }
});
