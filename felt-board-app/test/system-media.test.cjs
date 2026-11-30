const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createSystemMedia, chooseSession, readLocalLyrics, advanceTimeline, normalizeArtwork } = require("../system-media");

const session = (id, state = "playing", positionMs = 10000, durationMs = 200000) => ({
  id, title: "测试歌曲", artist: "歌手", playbackStatus: state,
  timeline: { positionMs, durationMs },
});

test("播放中的会话优先，多个播放来源保持已选来源", () => {
  const paused = session("video", "paused");
  const music = session("music");
  assert.equal(chooseSession([paused, music], "video"), music);
  assert.equal(chooseSession([session("other"), music], "music"), music);
  assert.equal(chooseSession([paused], "video"), paused);
  assert.equal(chooseSession([session("closed", "stopped")]), null);
});

test("重复位置不回跳；暂停冻结、恢复继续、拖进度重新校准", () => {
  let state = advanceTimeline(null, session("music"), 1000);
  state = advanceTimeline(state, session("music"), 4000);
  assert.equal(state.positionMs, 13000);
  state = advanceTimeline(state, session("music", "paused"), 6000);
  assert.equal(state.positionMs, 15000);
  state = advanceTimeline(state, session("music", "paused"), 9000);
  assert.equal(state.positionMs, 15000);
  state = advanceTimeline(state, session("music"), 11000);
  assert.equal(state.positionMs, 15000);
  state = advanceTimeline(state, session("music", "playing", 50000), 12000);
  assert.equal(state.positionMs, 50000);
  state = advanceTimeline(state, session("next", "playing", 0), 13000);
  assert.equal(state.positionMs, 0);
});

test("0/0 或缺失时间线保持未知，有限时长时进度不超过结尾", () => {
  assert.equal(advanceTimeline(null, session("music", "playing", 0, 0), 1000).positionMs, null);
  assert.equal(advanceTimeline(null, { id: "music", title: "音乐", playbackStatus: "playing" }, 1000).durationMs, null);
  const first = advanceTimeline(null, session("music", "playing", 199000), 1000);
  assert.equal(advanceTimeline(first, session("music", "playing", 199000), 6000).positionMs, 200000);
});

test("本地 LRC 可独立于音频存在，按歌手和歌名匹配，拒绝外部路径", () => {
  const directory = fs.mkdtempSync(path.join(__dirname, ".felt-media-test-"));
  try {
    fs.writeFileSync(path.join(directory, "测试歌曲.lrc"), "[00:01.00]普通版本", "utf8");
    fs.writeFileSync(path.join(directory, "歌手 - 测试歌曲.LRC"), "\uFEFF[00:02.00]歌手版本", "utf8");
    assert.equal(readLocalLyrics(directory, "测试歌曲", "歌手"), "[00:02.00]歌手版本");
    assert.equal(readLocalLyrics(directory, "测试歌曲", "其他歌手"), "[00:01.00]普通版本");
    assert.equal(readLocalLyrics(directory, "../package.json", ""), null);
    assert.equal(readLocalLyrics(directory, "不存在", "歌手"), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("网易云逗号 MIME 列表封面按真实 JPEG 文件头规范化", () => {
  const bytes = Buffer.from([255, 216, 255, 224, 0, 16]);
  assert.equal(normalizeArtwork(`data:image/jpeg,image/jpe,image/jpg;base64,${bytes.toString("base64")}`), `data:image/jpeg;base64,${bytes.toString("base64")}`);
  assert.equal(normalizeArtwork("data:image/jpeg;base64,PHNjcmlwdD4="), null);
  assert.equal(normalizeArtwork("https://example.com/cover.jpg"), null);
});

test("异步歌曲资料只合并当前歌曲；日志进度必须与核实过的歌曲 ID 一致", { skip: process.platform !== "win32" }, async () => {
  const { EventEmitter } = require("node:events");
  const manager = new EventEmitter();
  const first = { ...session("cloudmusic.exe", "playing", 0, 0), sourceAppUserModelId: "cloudmusic.exe", title: "歌曲甲" };
  let send;
  manager.onSessionsChanged = callback => { send = callback; return () => { send = null; }; };
  manager.getAllSessions = async () => [first];
  manager.stop = async () => {};
  const jobs = [];
  const library = { resolve: track => new Promise(resolve => jobs.push({ track, resolve })) };
  let logId = "101";
  const log = { start() {}, stop() {}, getSnapshot: () => ({ songId: logId, positionMs: 42000, durationMs: 180000, playing: true, updatedAt: Date.now() }) };
  const bridge = createSystemMedia({ lyricsDir: __dirname, library, createManager: () => manager, neteasePlayback: log });
  try {
    await bridge.start();
    assert.equal(bridge.getSnapshot().positionMs, null);
    assert.equal(jobs[0].track.songId, "101");
    logId = "202";
    send([{ ...first, title: "歌曲乙" }]);
    jobs[1].resolve({ source: "netease", songId: "202", durationMs: 180321, lyrics: "[00:40.00]当前测试", lyricStatus: "synced" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.getSnapshot().title, "歌曲乙");
    assert.equal(bridge.getSnapshot().timelineSource, "netease-log");
    assert.equal(bridge.getSnapshot().positionMs, 42000);
    assert.equal(bridge.getSnapshot().durationMs, 180321);
    jobs[0].resolve({ source: "netease", songId: "101", lyrics: "旧资料", lyricStatus: "plain" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.getSnapshot().songId, "202");
    assert.equal(bridge.getSnapshot().lyricStatus, "synced");
    logId = "303";
    send([{ ...first, title: "歌曲乙" }]);
    assert.equal(bridge.getSnapshot().positionMs, null);
  } finally { await bridge.stop(); }
});

test("切歌时旧 SMTC 缩略图不能盖过已核实的新歌封面，同名不同 ID 也清除旧资料", { skip: process.platform !== "win32" }, async () => {
  const { EventEmitter } = require("node:events");
  const manager = new EventEmitter();
  let send;
  const cover = value => `data:image/jpeg;base64,${Buffer.from([255,216,255,224,value]).toString("base64")}`;
  const first = { ...session("cloudmusic.exe"), sourceAppUserModelId: "cloudmusic.exe", title: "歌曲甲", albumTitle: "", thumbnail: cover(1) };
  manager.onSessionsChanged = callback => { send = callback; return () => {}; };
  manager.getAllSessions = async () => [first]; manager.stop = async () => {};
  const requests = [];
  const library = { resolve: track => new Promise(resolve => requests.push({ track, resolve })) };
  let songId = "101";
  const bridge = createSystemMedia({ lyricsDir: __dirname, library, createManager: () => manager,
    neteasePlayback: { start() {}, stop() {}, getSnapshot: () => ({ songId, positionMs: 1000, playing: true }) } });
  try {
    await bridge.start();
    requests[0].resolve({ source: "netease", songId: "101", thumbnail: cover(1), album: "专辑甲", lyricStatus: "synced" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.getSnapshot().thumbnail, cover(1));
    songId = "202";
    send([{ ...first, title: "歌曲乙", thumbnail: cover(1) }]);
    assert.equal(bridge.getSnapshot().thumbnail, null, "New title must not show preceding SMTC cover while catalogue loads");
    requests[1].resolve({ source: "netease", songId: "202", thumbnail: cover(2), album: "专辑乙", lyricStatus: "synced" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.getSnapshot().title, "歌曲乙");
    assert.equal(bridge.getSnapshot().thumbnail, cover(2), "Verified current-song cover must beat stale SMTC art");
    send([{ ...first, title: "歌曲乙", thumbnail: cover(1) }]);
    assert.equal(bridge.getSnapshot().thumbnail, cover(2), "Later unchanged stale snapshots must not revert the cover");
    songId = "203";
    send([{ ...first, title: "歌曲乙", thumbnail: cover(1) }]);
    assert.equal(bridge.getSnapshot().songId, null, "Same-title track with new song ID must clear old details");
    assert.equal(bridge.getSnapshot().thumbnail, null);
    requests[2].resolve({ source: "netease", songId: "203", thumbnail: cover(3), album: "专辑丙", lyricStatus: "synced" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.getSnapshot().thumbnail, cover(3));
  } finally { await bridge.stop(); }
});

// Isolated state-machine regressions: manager, playback log and catalogue are
// fixtures. These do not claim to verify Windows IPC or a real network service.
function loadingHarness(options = {}) {
  const { EventEmitter } = require("node:events");
  const manager = new EventEmitter();
  const first = { ...session("cloudmusic.exe", "playing", 0, 0), sourceAppUserModelId: "cloudmusic.exe" };
  const jobs = [], snapshots = [], errors = [];
  let send;
  let logState = { songId: "101", positionMs: 12000, playing: true };
  manager.onSessionsChanged = callback => { send = callback; return () => {}; };
  manager.getAllSessions = async () => [first];
  manager.stop = async () => {};
  const bridge = createSystemMedia({
    lyricsDir: path.join(__dirname, ".nonexistent-lyrics"),
    createManager: () => manager,
    controller: { isAvailable: () => false, stop() {} },
    neteasePlayback: { start() {}, stop() {}, getSnapshot: () => logState },
    library: { resolve: (track, request) => new Promise((resolve, reject) => jobs.push({ track, request, resolve, reject })) },
    onChange: value => snapshots.push(value), onError: error => errors.push(error),
    lookupTimeoutMs: 1000, retryDelaysMs: [], ...options,
  });
  return { bridge, jobs, snapshots, errors, first, send: sessions => send(sessions), setLog: value => { logState = value; } };
}

async function waitUntil(predicate, description) {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const isolatedWindows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const verifiedDetails = extra => ({ source: "netease", songId: "101", durationMs: 180000,
  lyrics: "[00:10.00]已核实歌词", lyricStatus: "synced", retryable: false, ...extra });

test("隔离：查询无响应时硬截止退出 loading，迟到的部分和最终结果均无效", isolatedWindows, async () => {
  const h = loadingHarness({ lookupTimeoutMs: 20 });
  try {
    await h.bridge.start();
    assert.equal(h.bridge.getSnapshot().lookupState, "loading");
    await waitUntil(() => h.bridge.getSnapshot().lookupState === "error", "Hung lookup never left loading");
    assert.equal(h.jobs[0].request.signal.aborted, true);
    assert.equal(h.bridge.getSnapshot().canRetry, true);
    assert.equal(h.bridge.getSnapshot().lyricStatus, "error");
    assert.equal(h.errors.length, 1);
    h.jobs[0].request.onUpdate(verifiedDetails());
    h.jobs[0].resolve(verifiedDetails());
    await flush();
    assert.equal(h.bridge.getSnapshot().songId, null);
    assert.equal(h.bridge.getSnapshot().lookupState, "error");
    assert.equal(h.jobs.length, 1);
  } finally { await h.bridge.stop(); }
});

test("隔离：已核实资料立即发布，自动重试保留有效字段且成功后恢复 ready", isolatedWindows, async () => {
  const h = loadingHarness({ retryDelaysMs: [20] });
  const thumbnail = `data:image/jpeg;base64,${Buffer.from([255,216,255,224]).toString("base64")}`;
  try {
    await h.bridge.start();
    h.jobs[0].request.onUpdate(verifiedDetails({ thumbnail, lyrics: null, lyricStatus: "loading" }));
    assert.equal(h.bridge.getSnapshot().lookupState, "loading");
    assert.equal(h.bridge.getSnapshot().durationMs, 180000);
    assert.equal(h.bridge.getSnapshot().thumbnail, thumbnail);
    assert.equal(h.bridge.getSnapshot().positionMs, 12000);
    h.jobs[0].reject(new Error("temporary failure"));
    await flush();
    assert.equal(h.bridge.getSnapshot().lookupState, "error");
    assert.ok(h.bridge.getSnapshot().retryAfterMs > 0);
    await waitUntil(() => h.jobs.length === 2, "Automatic retry was not scheduled");
    assert.equal(h.jobs[1].request.force, true);
    assert.equal(h.bridge.getSnapshot().lookupState, "loading");
    h.jobs[1].request.onUpdate({ source: "netease", songId: "101", durationMs: null, thumbnail: null, lyrics: null, lyricStatus: "loading" });
    assert.equal(h.bridge.getSnapshot().durationMs, 180000);
    assert.equal(h.bridge.getSnapshot().thumbnail, thumbnail);
    h.jobs[1].resolve(verifiedDetails({ durationMs: null, thumbnail: null }));
    await flush();
    const current = h.bridge.getSnapshot();
    assert.equal(current.lookupState, "ready");
    assert.equal(current.canRetry, false);
    assert.equal(current.retryAfterMs, 0);
    assert.equal(current.thumbnail, thumbnail);
    assert.equal(current.durationMs, 180000);
    assert.equal(current.lyricStatus, "synced");
  } finally { await h.bridge.stop(); }
});

test("隔离：手动重试检查会话和曲目，强制重新查询并拒绝连点", isolatedWindows, async () => {
  const h = loadingHarness();
  try {
    await h.bridge.start();
    const target = h.bridge.getSnapshot();
    assert.deepEqual(h.bridge.retry(target.sessionId, target.trackKey), { ok: false, error: "busy" });
    h.jobs[0].resolve({ source: null, lyricStatus: "not-found", retryable: false });
    await flush();
    // An unmatched hinted ID receives a second, title-checked lookup.
    assert.equal(h.jobs.length, 2);
    assert.equal(h.jobs[1].track.songId, null);
    h.jobs[1].resolve({ source: null, lyricStatus: "not-found", retryable: false });
    await flush();
    assert.equal(h.bridge.getSnapshot().lookupState, "not-found");
    assert.deepEqual(h.bridge.retry("other", target.trackKey), { ok: false, error: "session-changed" });
    assert.deepEqual(h.bridge.retry(target.sessionId, "old-track"), { ok: false, error: "session-changed" });
    assert.equal(h.jobs.length, 2);
    assert.deepEqual(h.bridge.retry(target.sessionId, target.trackKey), { ok: true });
    assert.equal(h.jobs.length, 3);
    assert.equal(h.jobs[2].request.force, true);
    assert.deepEqual(h.bridge.retry(target.sessionId, target.trackKey), { ok: false, error: "busy" });
    h.jobs[2].resolve(verifiedDetails());
    await flush();
    assert.equal(h.bridge.getSnapshot().lookupState, "ready");
  } finally { await h.bridge.stop(); }
});

test("隔离：切歌和停止取消重试，旧查询回调不能污染新曲目或复活已停桥接", isolatedWindows, async () => {
  const h = loadingHarness({ retryDelaysMs: [20] });
  try {
    await h.bridge.start();
    const oldTarget = h.bridge.getSnapshot();
    h.jobs[0].resolve({ source: null, lyricStatus: "error", retryable: true });
    await flush();
    assert.ok(h.bridge.getSnapshot().retryAfterMs > 0);
    h.setLog({ songId: "202", positionMs: 23000, playing: true });
    h.send([{ ...h.first, title: "新曲目" }]);
    assert.equal(h.jobs[0].request.signal.aborted, true);
    assert.equal(h.jobs.length, 2);
    assert.deepEqual(h.bridge.retry(oldTarget.sessionId, oldTarget.trackKey), { ok: false, error: "session-changed" });
    h.jobs[0].request.onUpdate(verifiedDetails());
    h.jobs[1].request.onUpdate(verifiedDetails({ songId: "202" }));
    assert.equal(h.bridge.getSnapshot().title, "新曲目");
    assert.equal(h.bridge.getSnapshot().songId, "202");
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(h.jobs.length, 2, "Old-track retry survived a track change");
    h.jobs[1].resolve({ source: null, lyricStatus: "error", retryable: true });
    await flush();
    assert.ok(h.bridge.getSnapshot().retryAfterMs > 0);
    await h.bridge.stop();
    const count = h.snapshots.length;
    h.jobs[1].request.onUpdate(verifiedDetails({ songId: "202" }));
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(h.jobs.length, 2, "Stopped bridge issued a retry");
    assert.equal(h.snapshots.length, count);
    assert.equal(h.bridge.getSnapshot(), null);
    assert.deepEqual(h.bridge.retry(oldTarget.sessionId, oldTarget.trackKey), { ok: false, error: "no-session" });
  } finally { await h.bridge.stop(); }
});

test("隔离：短暂缺失日志 ID 不重复中断当前资料查询，新 ID 才触发新查询", isolatedWindows, async () => {
  const h = loadingHarness();
  try {
    await h.bridge.start();
    const key = h.bridge.getSnapshot().trackKey;
    h.setLog(null);
    h.send([h.first]);
    h.setLog({ songId: "101", positionMs: 15000, playing: true });
    h.send([h.first]);
    assert.equal(h.jobs.length, 1);
    assert.equal(h.jobs[0].request.signal.aborted, false);
    assert.equal(h.bridge.getSnapshot().trackKey, key);
    h.jobs[0].resolve(verifiedDetails());
    await flush();
    h.setLog(null);
    h.send([h.first]);
    assert.equal(h.jobs.length, 1);
    assert.equal(h.bridge.getSnapshot().songId, "101");
    h.setLog({ songId: "202", positionMs: 1000, playing: true });
    h.send([h.first]);
    assert.equal(h.jobs.length, 2);
    assert.equal(h.jobs[1].track.songId, "202");
    assert.equal(h.bridge.getSnapshot().songId, null);
  } finally { await h.bridge.stop(); }
});

test("隔离：所有媒体状态及空会话携带递增版本，供页面拒绝倒序推送", isolatedWindows, async () => {
  const events = [];
  const h = loadingHarness({ onChange: (value, revision) => events.push({ value, revision }) });
  try {
    await h.bridge.start();
    h.jobs[0].request.onUpdate(verifiedDetails({ lyrics: null, lyricStatus: "loading" }));
    h.jobs[0].resolve(verifiedDetails());
    await flush();
    h.send([]);
    assert.equal(events.at(-1).value, null);
    h.send([h.first]);
    assert.ok(events.length >= 5);
    for (let index = 0; index < events.length; index++) {
      assert.ok(Number.isSafeInteger(events[index].revision));
      if (index) assert.ok(events[index].revision > events[index - 1].revision);
      if (events[index].value) assert.equal(events[index].value.revision, events[index].revision);
    }
    assert.equal(h.bridge.getSnapshot().revision, events.at(-1).revision);
  } finally { await h.bridge.stop(); }
});

test("通用音乐 App（QQ音乐/酷狗风格）：走 SMTC 通用路径拿进度/封面/控制/歌词，无网易云特例", { skip: process.platform !== "win32" }, async () => {
  const { EventEmitter } = require("node:events");
  // QQ音乐/酷狗的 SMTC 会话：有真实 title+artist、SMTC 缩略图、时间线和播放控制，无网易云日志。
  const thirdParty = (id, appId, overrides = {}) => ({
    ...session(id, "playing", 30000, 210000),
    sourceAppUserModelId: appId,
    title: "稻香", artist: "周杰伦", albumTitle: "魔杰座",
    thumbnail: "data:image/jpeg;base64," + Buffer.from([255, 216, 255, 224, 7]).toString("base64"),
    controls: { canPlay: true, canPause: true, canSkipNext: true, canSkipPrevious: true, canSeek: false },
    ...overrides,
  });
  for (const [id, appId, expectName] of [
    ["qqmusic.exe", "qqmusic.exe", "QQ 音乐"],
    ["kugou.exe", "kugou.exe", "酷狗音乐"],
    ["kuwo.exe", "kuwo.exe", "酷我音乐"],
  ]) {
    const manager = new EventEmitter();
    let send;
    manager.onSessionsChanged = cb => { send = cb; return () => {}; };
    manager.getAllSessions = async () => [thirdParty(id, appId)];
    manager.stop = async () => {};
    const jobs = [];
    const library = { resolve: track => new Promise(resolve => jobs.push({ track, resolve })) };
    // 不注入 neteasePlayback：验证这些 App 不依赖网易云日志也能工作。
    const bridge = createSystemMedia({ lyricsDir: __dirname, library, createManager: () => manager });
    try {
      await bridge.start();
      // 歌词库查询收到真实 title+artist（LRCLIB 可用这条路径）
      assert.equal(jobs[0].track.title, "稻香");
      assert.equal(jobs[0].track.artist, "周杰伦");
      assert.equal(jobs[0].track.songId, null, "非网易云不应带日志歌曲 ID");
      jobs[0].resolve({ source: "lrclib", lyrics: "[00:30.00]还记得你说家是唯一的城堡", lyricStatus: "synced", lyricSource: "lrclib", durationMs: 210000 });
      await new Promise(resolve => setImmediate(resolve));
      const snap = bridge.getSnapshot();
      assert.equal(snap.appName, expectName);
      assert.equal(snap.title, "稻香");
      assert.equal(snap.timelineSource, "smtc", "非网易云进度来自 SMTC");
      assert.equal(snap.thumbnail, "data:image/jpeg;base64," + Buffer.from([255, 216, 255, 224, 7]).toString("base64"), "SMTC 封面直接可用");
      assert.equal(snap.artworkSource, "smtc");
      assert.equal(snap.lyricSource, "lrclib");
      assert.equal(snap.controls.canPlay, true);
      assert.equal(snap.controls.canPause, true);
      assert.equal(snap.controls.canSkipNext, true);
      assert.equal(snap.controls.canSeek, false, "如实上报不支持拖动");
      // 切歌后旧歌词不残留
      send([thirdParty(id, appId, { title: "晴天", artist: "周杰伦" })]);
      assert.equal(bridge.getSnapshot().lyrics, null, "切歌后旧歌词清空");
    } finally { await bridge.stop(); }
  }
});
