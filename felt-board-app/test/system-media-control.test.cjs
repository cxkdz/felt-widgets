const test = require("node:test");
const assert = require("node:assert/strict");
const { createSystemMediaControl } = require("../system-media-control");
const { createSystemMedia } = require("../system-media");

test("单个会话命令以独立参数传递，只有匹配目标的成功响应才算完成", { skip: process.platform !== "win32" }, async () => {
  const calls = [];
  const controller = createSystemMediaControl({ helperPath: __filename, runFile: (file, args, options, done) => {
    calls.push({ file, args, options });
    setImmediate(() => done(null, JSON.stringify({ ok: true, action: args[1], sessionId: args[3] })));
    return { kill() {} };
  }});
  const target = 'player space & " test.exe';
  assert.deepEqual(await controller.control("pause", target), { ok: true, action: "pause", sessionId: target });
  assert.deepEqual(calls[0].args, ["--control", "pause", "--session", target]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].options.timeout <= 8000);
  assert.equal((await controller.control("delete", target)).error, "invalid-action");
  assert.equal((await controller.control("play", "")).error, "no-session");
  assert.equal(calls.length, 1);
  controller.stop();
});

test("超时、异常退出和错误目标不会伪报成功，重复请求受锁保护", { skip: process.platform !== "win32" }, async () => {
  let finish;
  let killed = false;
  const controller = createSystemMediaControl({ helperPath: __filename, runFile: (file, args, options, done) => {
    finish = done;
    return { kill() { killed = true; setImmediate(() => done({ killed: true }, "")); } };
  }});
  const first = controller.control("next", "cloudmusic.exe");
  assert.equal((await controller.control("next", "cloudmusic.exe")).error, "busy");
  finish(null, JSON.stringify({ ok: true, action: "next", sessionId: "different.exe" }));
  assert.equal((await first).error, "failed");
  const timeout = controller.control("pause", "cloudmusic.exe");
  finish({ killed: true }, "");
  assert.equal((await timeout).error, "timeout");
  const pending = controller.control("play", "cloudmusic.exe");
  controller.stop();
  assert.equal((await pending).error, "unavailable");
  assert.equal(killed, true);
});

test("IPC 层拒绝过时来源、不支持的操作和连点，不改写实际播放状态", { skip: process.platform !== "win32" }, async () => {
  const { EventEmitter } = require("node:events");
  const manager = new EventEmitter();
  let send;
  manager.onSessionsChanged = callback => { send = callback; return () => {}; };
  const track = { id: "netease-session", sourceAppUserModelId: "cloudmusic.exe", title: "测试歌曲", artist: "歌手", playbackStatus: "playing",
    controls: { canPlay: false, canPause: true, canSkipNext: true, canSkipPrevious: false } };
  manager.getAllSessions = async () => [track];
  manager.stop = async () => {};
  const commands = [];
  let complete;
  const controller = { isAvailable: () => true, stop() {}, control: (action, id) => { commands.push([action, id]); return new Promise(resolve => { complete = resolve; }); } };
  const bridge = createSystemMedia({ lyricsDir: __dirname, createManager: () => manager, controller,
    library: { resolve: async () => ({}) }, neteasePlayback: { start() {}, stop() {}, getSnapshot: () => null } });
  try {
    await bridge.start();
    assert.equal(bridge.getSnapshot().sessionId, "netease-session");
    assert.equal(bridge.getSnapshot().controlAvailable, true);
    assert.equal((await bridge.control("pause", "old-session")).error, "session-changed");
    assert.equal((await bridge.control("previous", "netease-session")).error, "unsupported");
    assert.equal((await bridge.control("play", "netease-session")).error, "unsupported");
    const command = bridge.control("pause", "netease-session");
    assert.equal((await bridge.control("next", "netease-session")).error, "busy");
    assert.deepEqual(commands, [["pause", "cloudmusic.exe"]]);
    complete({ ok: true, action: "pause" });
    assert.equal((await command).ok, true);
    assert.equal(bridge.getSnapshot().playing, true);
    send([{ ...track, playbackStatus: "paused", controls: { ...track.controls, canPlay: true, canPause: false } }]);
    assert.equal(bridge.getSnapshot().playing, false);
    assert.equal(bridge.getSnapshot().controls.canPlay, true);
    send([]);
    assert.equal((await bridge.control("pause", "netease-session")).error, "no-session");
  } finally { await bridge.stop(); }
});
