const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createSystemMediaControl, SYSTEM_MEDIA_HELPER_PATH } = require("../system-media-control");
const { createSystemMedia } = require("../system-media");

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const identity = JSON.stringify(["测试歌曲", "歌手", "专辑"]);
const track = () => ({ id: "session-id", sourceAppUserModelId: "player.exe", title: "测试歌曲", artist: "歌手", albumTitle: "专辑",
  playbackStatus: "playing", timeline: { positionMs: 10000, durationMs: 180000 },
  controls: { canPlay: true, canPause: true, canSkipNext: true, canSkipPrevious: true, canSeek: true } });

function harness(first, controller) {
  const manager = new EventEmitter();
  let send;
  manager.onSessionsChanged = callback => { send = callback; return () => {}; };
  manager.getAllSessions = async () => [first];
  manager.stop = async () => {};
  const bridge = createSystemMedia({ createManager: () => manager, controller, lyricsDir: __dirname,
    library: { resolve: async () => ({}) }, neteasePlayback: { start() {}, stop() {}, getSnapshot: () => null } });
  return { bridge, send: sessions => send(sessions) };
}

test("seek 以独立参数传递准确会话和曲目，限界位置并验证原生响应", windows, async () => {
  const calls = [];
  const controller = createSystemMediaControl({ helperPath: __filename, runFile: (file, args, options, done) => {
    calls.push({ file, args, options });
    setImmediate(() => done(null, JSON.stringify({ ok: true, action: "seek", sessionId: args[3], trackIdentity: args[5], positionMs: Number(args[1]) })));
    return { kill() {} };
  } });
  try {
    const source = 'player space & " test.exe';
    assert.deepEqual(await controller.seek(200000, source, identity, 180000), { ok: true, action: "seek", sessionId: source, positionMs: 180000 });
    assert.deepEqual(calls[0].args, ["--seek", "180000", "--session", source, "--track", identity, "--duration", "180000"]);
    assert.equal(calls[0].options.shell, false);
    assert.equal(calls[0].options.windowsHide, true);
    assert.ok(calls[0].options.timeout <= 8000);
    for (const value of [NaN, Infinity, -1, "12000", null]) assert.equal((await controller.seek(value, source, identity, 180000)).error, "invalid-position");
    for (const value of [NaN, Infinity, 0, -1, 1e15]) assert.equal((await controller.seek(0, source, identity, value)).error, "invalid-position");
    assert.equal((await controller.seek(0, source, "[]", 180000)).error, "track-changed");
    assert.equal(calls.length, 1);
  } finally { controller.stop(); }
});

test("seek 与播放控制共享操作锁，超时、错曲目及非法位置应答不能伪报成功", windows, async () => {
  let finish;
  const controller = createSystemMediaControl({ helperPath: __filename, runFile: (file, args, options, done) => {
    finish = done;
    return { kill() { setImmediate(() => done({ killed: true }, "")); } };
  } });
  try {
    let pending = controller.seek(1000, "player.exe", identity, 180000);
    assert.equal((await controller.control("pause", "player.exe")).error, "busy");
    assert.equal((await controller.seek(2000, "player.exe", identity, 180000)).error, "busy");
    finish(null, JSON.stringify({ ok: true, action: "seek", sessionId: "player.exe", trackIdentity: "another track", positionMs: 1000 }));
    assert.equal((await pending).error, "failed");
    pending = controller.seek(1000, "player.exe", identity, 180000);
    finish(null, JSON.stringify({ ok: true, action: "seek", sessionId: "player.exe", trackIdentity: identity, positionMs: 180001 }));
    assert.equal((await pending).error, "failed");
    pending = controller.seek(1000, "player.exe", identity, 180000);
    finish({ killed: true }, "");
    assert.equal((await pending).error, "timeout");
    pending = controller.seek(1000, "player.exe", identity, 180000);
    controller.stop();
    assert.equal((await pending).error, "unavailable");
  } finally { controller.stop(); }
});

test("seek 拒绝过时来源、过时曲目、不支持能力、未知时长和非法位置", windows, async () => {
  const commands = [];
  const state = harness(track(), { isAvailable: () => true, stop() {}, seek: async (...args) => { commands.push(args); return { ok: true }; } });
  const { bridge, send } = state;
  try {
    await bridge.start();
    let snapshot = bridge.getSnapshot();
    assert.equal(snapshot.controls.canSeek, true);
    assert.equal(snapshot.seekAvailable, true);
    assert.equal((await bridge.seek(1000, "old-session", snapshot.trackKey)).error, "session-changed");
    assert.equal((await bridge.seek(1000, snapshot.sessionId, "old-track")).error, "track-changed");
    for (const value of [NaN, Infinity, -1, "1000", null]) assert.equal((await bridge.seek(value, snapshot.sessionId, snapshot.trackKey)).error, "invalid-position");
    send([{ ...track(), controls: { canSeek: false } }]);
    snapshot = bridge.getSnapshot();
    assert.equal(snapshot.seekAvailable, false);
    assert.equal((await bridge.seek(1000, snapshot.sessionId, snapshot.trackKey)).error, "unsupported");
    send([{ ...track(), timeline: { positionMs: 0, durationMs: 0 } }]);
    snapshot = bridge.getSnapshot();
    assert.equal(snapshot.seekAvailable, false);
    assert.equal((await bridge.seek(1000, snapshot.sessionId, snapshot.trackKey)).error, "unknown-duration");
    assert.deepEqual(commands, []);
  } finally { await bridge.stop(); }
});

test("seek 限界当前时长并共享播放操作锁，成功不会乐观改进度，切歌使迟到结果失效", windows, async () => {
  const commands = [];
  let finish;
  const { bridge, send } = harness({ ...track(), playbackStatus: "paused" }, { isAvailable: () => true, stop() {},
    control: async () => { throw new Error("must remain locked"); },
    seek: (...args) => { commands.push(args); return new Promise(resolve => { finish = resolve; }); } });
  try {
    await bridge.start();
    let snapshot = bridge.getSnapshot();
    const originalPosition = snapshot.positionMs;
    let pending = bridge.seek(200000, snapshot.sessionId, snapshot.trackKey);
    assert.deepEqual(commands[0], [180000, "player.exe", identity, 180000]);
    assert.equal((await bridge.control("pause", snapshot.sessionId)).error, "busy");
    assert.equal((await bridge.seek(1000, snapshot.sessionId, snapshot.trackKey)).error, "busy");
    finish({ ok: true });
    assert.equal((await pending).ok, true);
    assert.equal(bridge.getSnapshot().positionMs, originalPosition);
    pending = bridge.seek(1000, snapshot.sessionId, snapshot.trackKey);
    send([{ ...track(), playbackStatus: "paused", title: "另一首歌" }]);
    finish({ ok: true });
    assert.equal((await pending).error, "track-changed");
    snapshot = bridge.getSnapshot();
    assert.equal(snapshot.title, "另一首歌");
    assert.equal(snapshot.positionMs, 10000);
    pending = bridge.seek(1000, snapshot.sessionId, snapshot.trackKey);
    send([{ ...track(), playbackStatus: "paused" }]);
    send([{ ...track(), playbackStatus: "paused", title: "另一首歌" }]);
    assert.equal(bridge.getSnapshot().trackKey, snapshot.trackKey);
    finish({ ok: true });
    assert.equal((await pending).error, "track-changed", "Returning to the prior track cannot revalidate an in-flight seek");
  } finally { await bridge.stop(); }
});

// 已知限制（2026-11-23 实测）：helper 作为批量读取后端时，QQ音乐/Mineradio/B站 等会话的
// TryGetMediaPropertiesAsync 会抛空异常并被跳过，只返回网易云，导致跟随到错误会话、歌词不匹配。
// 因此读取统一改用 npm 后端（能返回全部会话），helper 仅保留 --control/--seek 精确控制
// （按 SourceAppUserModelId 匹配单个会话，不依赖批量属性读取）。此测试保留为历史记录并跳过。
test("项目原生读取后端兼容 npm 的握手、会话和扩展能力协议（只读）", { ...windows, timeout: 10000, skip: "已改用 npm 后端读取：helper 批量读取对 QQ音乐/Mineradio 等会漏会话（空异常），helper 仅用于控制/seek" }, async () => {
  const { createSessionManager } = require("windows-media-sessions");
  const diagnostics = [];
  const manager = createSessionManager({ backendPath: SYSTEM_MEDIA_HELPER_PATH });
  manager.on("error", error => diagnostics.push(error.message));
  manager.on("diagnostic", error => diagnostics.push(error.message));
  try {
    const sessions = await manager.getAllSessions();
    assert.ok(Array.isArray(sessions));
    assert.deepEqual(diagnostics, []);
    for (const session of sessions) {
      assert.equal(typeof session.id, "string");
      assert.equal(typeof session.controls.canSeek, "boolean");
      for (const key of ["canPlay", "canPause", "canSkipNext", "canSkipPrevious"]) assert.equal(typeof session.controls[key], "boolean");
      assert.ok(session.timeline.positionMs === null || Number.isFinite(session.timeline.positionMs));
      assert.ok(session.thumbnail === null || session.thumbnail.startsWith("data:image/"));
    }
  } finally { await manager.stop(); }
});

test("网易云协议 seek 仅在当前日志 ID 与核实歌曲一致时启用，共用原 IPC 和过时曲目保护", windows, async () => {
  const manager = new EventEmitter();
  let send, complete;
  manager.onSessionsChanged = callback => { send = callback; return () => {}; };
  const current = { ...track(), id: "cloudmusic.exe", sourceAppUserModelId: "cloudmusic.exe", controls: { ...track().controls, canSeek: false }, timeline: { positionMs: 0, durationMs: 0 } };
  manager.getAllSessions = async () => [current]; manager.stop = async () => {};
  let songId = "42", stopped = false;
  const calls = [];
  const bridge = createSystemMedia({ createManager: () => manager, lyricsDir: __dirname,
    controller: { isAvailable: () => true, stop() {}, seek: async () => { throw new Error("SMTC seek is unsupported"); } },
    neteaseSeeker: { isAvailable: () => true, stop() { stopped = true; }, seek: (position, options) => { calls.push({ position, options }); return new Promise(resolve => { complete = resolve; }); } },
    library: { resolve: async () => ({ source: "netease", songId: "42", durationMs: 180000 }) },
    neteasePlayback: { start() {}, stop() {}, getSnapshot: () => ({ songId, positionMs: 5000, playing: true }) } });
  try {
    await bridge.start();
    await new Promise(resolve => setImmediate(resolve));
    const snapshot = bridge.getSnapshot();
    assert.equal(snapshot.controls.canSeek, false);
    assert.equal(snapshot.seekAvailable, true);
    assert.equal(snapshot.seekSource, "netease-protocol");
    const pending = bridge.seek(200000, snapshot.sessionId, snapshot.trackKey);
    assert.equal(calls[0].position, 180000);
    assert.equal(calls[0].options.songId, "42");
    assert.equal(calls[0].options.isCurrent(), true);
    assert.equal(bridge.getSnapshot().positionMs, 5000);
    songId = "43";
    send([{ ...current, title: "另一首歌" }]);
    assert.equal(calls[0].options.isCurrent(), false);
    assert.equal(bridge.getSnapshot().seekAvailable, false, "Unverified new song cannot use the old log identity");
    complete({ ok: true });
    assert.equal((await pending).error, "track-changed");
  } finally { await bridge.stop(); }
  assert.equal(stopped, true);
});

test("协议真实ACK后立即读日志发布实际进度，不等待后台轮询且保持暂停", windows, async () => {
  const manager = new EventEmitter();
  manager.onSessionsChanged = () => () => {};
  manager.getAllSessions = async () => [{ ...track(), id: "cloudmusic.exe", sourceAppUserModelId: "cloudmusic.exe", playbackStatus: "paused", controls: { canSeek: false }, timeline: { positionMs: 0, durationMs: 0 } }];
  manager.stop = async () => {};
  let complete, positionMs = 5000, refreshCount = 0, observedId = "42";
  const bridge = createSystemMedia({ createManager: () => manager, lyricsDir: __dirname,
    controller: { isAvailable: () => true, stop() {} },
    neteaseSeeker: { isAvailable: () => true, stop() {}, seek: () => new Promise(resolve => { complete = resolve; }) },
    library: { resolve: async () => ({ source: "netease", songId: "42", durationMs: 180000 }) },
    neteasePlayback: { start() {}, stop() {}, refresh() { refreshCount++; positionMs = 45600; },
      getSnapshot: () => ({ songId: observedId, positionMs, playing: false }) } });
  try {
    await bridge.start(); await new Promise(resolve => setImmediate(resolve));
    let snapshot = bridge.getSnapshot();
    const revision = snapshot.revision;
    let pending = bridge.seek(45678, snapshot.sessionId, snapshot.trackKey);
    assert.equal(bridge.getSnapshot().positionMs, 5000);
    assert.equal(refreshCount, 0);
    complete({ ok: true, action: "seek", songId: "42", positionMs: 45600, acknowledgedBy: "netease-log" });
    assert.equal((await pending).ok, true);
    snapshot = bridge.getSnapshot();
    assert.equal(refreshCount, 1);
    assert.equal(snapshot.positionMs, 45600);
    assert.equal(snapshot.playing, false);
    assert.ok(snapshot.revision > revision);
    pending = bridge.seek(60000, snapshot.sessionId, snapshot.trackKey);
    complete({ ok: false, error: "timeout" }); await pending;
    assert.equal(refreshCount, 1, "Failure cannot apply the requested position");
    pending = bridge.seek(70000, snapshot.sessionId, snapshot.trackKey);
    observedId = "43";
    complete({ ok: true, action: "seek", songId: "42", positionMs: 70000, acknowledgedBy: "netease-log" });
    assert.equal((await pending).error, "track-changed");
  } finally { await bridge.stop(); }
});
