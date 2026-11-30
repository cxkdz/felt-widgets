const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createNeteaseSeek, neteaseSeekUri } = require("../netease-seek");

function encode(text) {
  return Buffer.from(Buffer.from(text, "utf8").map(byte => {
    const high = (byte & 15) ^ 3;
    return (high << 4) | (high ^ 8 ^ (byte >>> 4));
  }));
}
function prefix() {
  const date = new Date();
  const two = n => String(n).padStart(2, "0");
  return `[123:456:INFO] [${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}] `;
}
const trackLine = id => prefix() + `【曙光点位】,{"action":"_plv","data":{"id":"${id}","resource_time":180}}\n`;
const seekLine = seconds => prefix() + `【playing】,"setPlayingPosition",${seconds}\n`;
const payloadOf = args => JSON.parse(Buffer.from(args[0].slice("--webcmd=orpheus://".length), "base64").toString("utf8"));
const child = () => Object.assign(new EventEmitter(), { exitCode: 0, kill() {} });
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };

function fixture(onLaunch) {
  const root = fs.mkdtempSync(path.join(__dirname, ".netease-seek-"));
  const file = path.join(root, "cloudmusic.elog");
  fs.writeFileSync(file, encode(trackLine("42") + seekLine(10)));
  const calls = [];
  const seeker = createNeteaseSeek({ executable: __filename, logFile: file, timeoutMs: 90, pollMs: 5,
    spawnProcess: (exe, args, options) => { calls.push({ exe, args, options }); onLaunch?.(file, args); return child(); } });
  return { file, calls, seeker, cleanup() { seeker.stop(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test("网易云 seek URI 只包含固定命令与秒数，拒绝无效位置", () => {
  assert.deepEqual(JSON.parse(Buffer.from(neteaseSeekUri(61260).slice(10), "base64").toString()), { cmd: "seek", value: 61.3 });
  for (const value of [NaN, Infinity, -1, "12", null]) assert.throws(() => neteaseSeekUri(value), /invalid-position/);
});

test("只有新增且同曲目的真实 seek 日志才确认成功，协议启动本身不算成功", windows, async () => {
  const f = fixture((file, args) => fs.appendFileSync(file, encode(seekLine(payloadOf(args).value))));
  try {
    const result = await f.seeker.seek(200000, { songId: "42", durationMs: 180000 });
    assert.equal(result.ok, true);
    assert.equal(result.positionMs, 180000);
    assert.equal(result.acknowledgedBy, "netease-log");
    assert.ok(Number.isFinite(result.acknowledgedAtMs));
    assert.ok(Number.isFinite(result.logEventAtMs));
    assert.ok(result.acknowledgedAtMs >= result.logEventAtMs);
    assert.ok(result.elapsedMs >= 0);
    assert.deepEqual(payloadOf(f.calls[0].args), { cmd: "seek", value: 180 });
    assert.equal(f.calls[0].options.windowsHide, true);
    assert.equal(f.calls[0].options.shell, false);
    assert.equal(f.calls.length, 1);
  } finally { f.cleanup(); }
  const silent = fixture();
  try {
    // The pre-existing seek-to-10s line cannot acknowledge this new request.
    assert.equal((await silent.seeker.seek(10000, { songId: "42", durationMs: 180000 })).error, "timeout");
  } finally { silent.cleanup(); }
});

test("未核实 ID、过时界面、协议期间切歌及并发请求均不能成功", windows, async () => {
  const f = fixture((file, args) => fs.appendFileSync(file, encode(trackLine("43") + seekLine(payloadOf(args).value))));
  try {
    assert.equal((await f.seeker.seek(10000, { songId: "43", durationMs: 180000 })).error, "track-changed");
    assert.equal((await f.seeker.seek(10000, { songId: "42", durationMs: 180000, isCurrent: () => false })).error, "track-changed");
    assert.equal(f.calls.length, 0);
    const pending = f.seeker.seek(10000, { songId: "42", durationMs: 180000 });
    assert.equal((await f.seeker.seek(20000, { songId: "42", durationMs: 180000 })).error, "busy");
    assert.equal((await pending).error, "track-changed");
    assert.equal(f.calls.length, 1);
  } finally { f.cleanup(); }
});

test("错位置日志不算确认，停止时拒绝迟到结果", windows, async () => {
  const f = fixture((file, args) => fs.appendFileSync(file, encode(seekLine(payloadOf(args).value + 10))));
  try { assert.equal((await f.seeker.seek(20000, { songId: "42", durationMs: 180000 })).error, "timeout"); }
  finally { f.cleanup(); }
  const stopped = fixture();
  try {
    const pending = stopped.seeker.seek(20000, { songId: "42", durationMs: 180000 });
    stopped.seeker.stop();
    assert.equal((await pending).error, "unavailable");
  } finally { stopped.cleanup(); }
});

test("注入的系统协议处理器仍要求实际日志确认，派发失败和挂起均独立结束", windows, async () => {
  const f = fixture();
  const calls = [];
  function adapter(dispatchUri) {
    return createNeteaseSeek({ executable: null, logFile: f.file, timeoutMs: 70, pollMs: 5,
      spawnProcess: () => { throw new Error("Must use the registered protocol handler"); }, dispatchUri });
  }
  let seeker;
  try {
    seeker = adapter(uri => {
      calls.push(uri);
      const payload = JSON.parse(Buffer.from(uri.slice(10), "base64").toString("utf8"));
      fs.appendFileSync(f.file, encode(seekLine(payload.value)));
      return Promise.resolve();
    });
    assert.equal(seeker.isAvailable(), true);
    assert.equal((await seeker.seek(45678, { songId: "42", durationMs: 180000 })).ok, true);
    assert.deepEqual(JSON.parse(Buffer.from(calls[0].slice(10), "base64").toString()), { cmd: "seek", value: 45.6 });
    seeker.stop();
    seeker = adapter(() => Promise.reject(new Error("No protocol handler")));
    assert.equal((await seeker.seek(20000, { songId: "42", durationMs: 180000 })).error, "failed");
    seeker.stop();
    seeker = adapter(() => new Promise(() => {}));
    assert.equal((await seeker.seek(20000, { songId: "42", durationMs: 180000 })).error, "timeout");
    seeker.stop();
    seeker = adapter(() => Promise.resolve());
    assert.equal((await seeker.seek(20000, { songId: "42", durationMs: 180000 })).error, "timeout", "ShellExecute completion is not a playback acknowledgement");
  } finally { seeker?.stop(); f.cleanup(); }
});
