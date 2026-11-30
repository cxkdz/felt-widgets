const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createNeteasePlayback, decodeLogBytes, parsePlaybackLine, reducePlaybackEvent, playbackSnapshot } = require("../netease-playback");
const prefix = '[123:456:1121/024504:37160140:INFO:app.cpp(1231)] [2026-11-21 02:45:04] ';
const at = new Date(2026, 10, 21, 2, 45, 4).getTime();
function encode(text) {
  return Buffer.from(Buffer.from(text, "utf8").map(decoded => {
    for (let raw = 0; raw < 256; raw++) {
      const high = raw >>> 4, low = raw & 15;
      if (((high ^ 3) | ((high ^ 8 ^ low) << 4)) === decoded) return raw;
    }
  }));
}
const trackLine = prefix + '【曙光点位】,{"action":"_plv","data":{"id":"12345","resource_time":269}}';

test("真实字节映射可还原中文播放事件，开始和结束遥测不混淆", () => {
  assert.equal(decodeLogBytes(encode(trackLine)).toString("utf8"), trackLine);
  const event = parsePlaybackLine(trackLine);
  assert.deepEqual(event, { type: "track", at, pid: "123", songId: "12345", durationMs: 269000 });
  assert.equal(parsePlaybackLine(trackLine.replace('"_plv"', '"_pld"')), null);
});

test("播放/暂停/恢复/拖动以真实事件时间为锚点，不重置或跨曲套用", () => {
  let state = reducePlaybackEvent(null, parsePlaybackLine(trackLine), at);
  state = reducePlaybackEvent(state, { type: "state", pid: "123", songId: "12345", playing: true, at }, at);
  assert.equal(playbackSnapshot(state, at + 2000, at + 2000).positionMs, 2000);
  state = reducePlaybackEvent(state, { type: "state", pid: "123", playing: false, at: at + 3000 }, at + 3000);
  assert.equal(playbackSnapshot(state, at + 5000, at + 5000).positionMs, 3000);
  state = reducePlaybackEvent(state, { type: "seek", pid: "123", positionMs: 100000, at: at + 6000 }, at + 6000);
  state = reducePlaybackEvent(state, { type: "state", pid: "123", playing: true, at: at + 7000 }, at + 7000);
  assert.equal(playbackSnapshot(state, at + 8000, at + 8000).positionMs, 101000);
  assert.equal(reducePlaybackEvent(state, { type: "state", pid: "123", songId: "other", playing: true, at: at + 9000 }, at + 9000), state);
  assert.equal(reducePlaybackEvent(state, { type: "seek", pid: "123", positionMs: 0, at: at - 1000 }, at + 9000), state);
});

test("离线旧日志和超过歌曲结尾的旧状态不会冒充当前进度", () => {
  const state = { songId: "12345", durationMs: 10000, positionMs: 0, playing: true, updatedAt: at, observedAt: at, pid: "123" };
  assert.equal(playbackSnapshot({ ...state, durationMs: 269000 }, at, at + 60000).positionMs, 60000);
  assert.equal(playbackSnapshot({ ...state, durationMs: null }, at, at + 25 * 3600000), null);
  assert.equal(playbackSnapshot(state, 0, at + 1000), null);
  assert.equal(playbackSnapshot(state, at + 50000, at + 50000), null);
  assert.equal(reducePlaybackEvent(state, { type: "exit", pid: "123", at: at + 1000 }, at + 1000), null);
});

test("文件读取只读启动尾部，可解析当前歌曲且无尾换行不误发半截记录", () => {
  const root = fs.mkdtempSync(path.join(__dirname, ".netease-log-test-"));
  let bridge;
  try {
    const file = path.join(root, "cloudmusic.elog");
    fs.writeFileSync(file, encode(trackLine + "\n" + prefix + '【playing】,"native播放state",1,"12345_suffix"\n'));
    fs.utimesSync(file, new Date(at + 2000), new Date(at + 2000));
    bridge = createNeteasePlayback({ root, now: () => at + 2000 });
    bridge.start();
    const snapshot = bridge.getSnapshot();
    assert.equal(snapshot.songId, "12345");
    assert.equal(snapshot.playing, true);
    assert.equal(snapshot.positionMs, 2000);
    assert.equal(snapshot.durationMs, 269000);
    assert.equal(snapshot.source, "netease-log");
  } finally { bridge?.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("真实 seek ACK后可立即刷新新增日志，保留暂停状态且停止后不会重新读取", () => {
  const root = fs.mkdtempSync(path.join(__dirname, ".netease-refresh-test-"));
  let bridge;
  try {
    const file = path.join(root, "cloudmusic.elog");
    fs.writeFileSync(file, encode(trackLine + "\n" + prefix + '【playing】,"native播放state",2,"12345_suffix"\n'));
    fs.utimesSync(file, new Date(at + 3000), new Date(at + 3000));
    bridge = createNeteasePlayback({ root, now: () => at + 3000 });
    bridge.start();
    assert.equal(bridge.getSnapshot().positionMs, 0);
    fs.appendFileSync(file, encode(prefix.replace("02:45:04]", "02:45:06]") + '【playing】,"setPlayingPosition",123.4\n'));
    fs.utimesSync(file, new Date(at + 3000), new Date(at + 3000));
    assert.equal(bridge.getSnapshot().positionMs, 0, "No requested target is applied before the actual log read");
    const refreshed = bridge.refresh();
    assert.equal(refreshed.positionMs, 123400);
    assert.equal(refreshed.playing, false);
    bridge.stop();
    assert.equal(bridge.refresh(), null);
  } finally { bridge?.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});
