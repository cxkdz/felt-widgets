const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the actual renderer seek functions with deferred bridge replies.
// This is isolated async logic, not a browser, audio decoder or Windows IPC test.
const renderer = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = renderer.indexOf("function getSeekState() {");
const end = renderer.indexOf("(function lpLoop()", start);
assert.ok(start >= 0 && end > start, "Renderer seek function boundaries changed");
const source = renderer.slice(start, end);

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function harness(local = false) {
  const seeks = [], accepted = [], toasts = [], gets = [];
  const getRequested = deferred();
  const range = {
    value: "200", disabled: false, title: "", attributes: {},
    parentElement: { pending: false, classList: { toggle(name, value) { range.parentElement.pending = value; } } },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const audio = { currentTime: 40, duration: 234.43, src: "file:///first.mp3" };
  const media = { sessionId: "cloudmusic.exe", trackKey: "song-one", seekAvailable: true,
    controls: { canSeek: false }, title: "第一首", positionMs: 40000, durationMs: 234430 };
  const LP = {
    mode: local ? "local" : "follow", systemActive: !local, systemMedia: media,
    systemDurationMs: 234430, systemPositionMs: 40000, systemUpdatedAt: 100,
    systemControlBusy: false, stateToken: 7,
    demo: false, demoT: 5, demoLast: 0, idx: 0,
    seekDrag: null, seekPreviewMs: null, seekPendingMs: null, seekBusy: false, seekBusyKey: "", seekToken: 0, seekEl: range,
  };
  let scrollCalls = 0, context;
  const globals = {
    LP, audio, DEMO_DUR: 50, performance: { now: () => 123456 },
    window: { felt: {
      seekSystemMedia: (...args) => {
        const request = deferred(); seeks.push({ args, ...request }); return request.promise;
      },
      getSystemMedia: () => {
        const request = deferred(); gets.push(request); getRequested.resolve(); return request.promise;
      },
    } },
    syncScroll: () => { scrollCalls++; },
    updateModeButton: () => context.updateSeekUI(),
    showToast: text => toasts.push(text),
    acceptSystemSnapshot: async snapshot => {
      accepted.push(snapshot); ++LP.stateToken; LP.systemMedia = snapshot;
      LP.systemPositionMs = snapshot?.positionMs ?? null;
    },
  };
  context = vm.createContext(globals);
  vm.runInContext(source + "\nglobalThis.seekActions = { getSeekState, updateSeekUI, beginSeek, previewSeek, cancelSeek, commitSeek };", context);
  return { LP, audio, media, range, seeks, accepted, toasts, gets, getRequested,
    actions: context.seekActions, scrollCalls: () => scrollCalls };
}

function preview(h, value, kind = "pointer") {
  assert.equal(h.actions.beginSeek(kind), true);
  h.range.value = String(value);
  h.actions.previewSeek();
}

test("本地拖动只预览，提交时才精确修改 audio.currentTime", async () => {
  const h = harness(true);
  preview(h, 501);
  assert.ok(Math.abs(h.LP.seekPreviewMs - 117449.43) < 0.001);
  assert.equal(h.audio.currentTime, 40);
  assert.equal(h.seeks.length, 0);
  await h.actions.commitSeek();
  assert.equal(h.audio.currentTime, 117.449);
  assert.equal(h.LP.seekDrag, null);
  assert.equal(h.LP.seekPreviewMs, null);
  assert.equal(h.seeks.length, 0);
});

test("取消预览不提交本地或系统进度，取消后change也不会发命令", async () => {
  for (const local of [true, false]) {
    const h = harness(local);
    preview(h, 800);
    h.actions.cancelSeek();
    await h.actions.commitSeek();
    assert.equal(h.audio.currentTime, 40);
    assert.equal(h.LP.systemPositionMs, 40000);
    assert.equal(h.LP.seekPreviewMs, null);
    assert.equal(h.seeks.length, 0);
  }
});

test("切歌或系统转本地模式后，旧拖动目标不能套到新播放来源", async () => {
  const local = harness(true);
  preview(local, 700);
  local.LP.idx = 1; local.audio.src = "file:///second.mp3";
  await local.actions.commitSeek();
  assert.equal(local.audio.currentTime, 40);
  const system = harness();
  preview(system, 700);
  system.LP.mode = "local"; system.LP.systemActive = false;
  await system.actions.commitSeek();
  assert.equal(system.audio.currentTime, 40);
  assert.equal(system.seeks.length, 0);
});

test("本地切回跟随但没有系统会话时，也拒绝旧本地预览提交", async () => {
  const h = harness(true);
  preview(h, 800);
  h.LP.mode = "follow";
  h.LP.systemActive = false;
  h.LP.systemMedia = null;
  await h.actions.commitSeek();
  assert.equal(h.audio.currentTime, 40);
  assert.equal(h.seeks.length, 0);
  assert.equal(h.LP.seekDrag, null);
  assert.equal(h.LP.seekPreviewMs, null);
});

test("系统协议seek能力独立于SMTC canSeek，发送一次精准毫秒及会话曲目身份", async () => {
  const h = harness();
  assert.equal(h.media.controls.canSeek, false);
  assert.equal(h.actions.getSeekState().reason, null);
  preview(h, 501);
  assert.equal(h.LP.systemPositionMs, 40000);
  const pending = h.actions.commitSeek();
  assert.deepEqual(h.seeks[0].args, [117449, "cloudmusic.exe", "song-one"]);
  assert.equal(h.LP.seekPreviewMs, null);
  assert.equal(h.LP.seekPendingMs, 117449, "Keep the destination visibly pending until seek confirmation");
  assert.equal(h.LP.systemPositionMs, 40000, "Pending command must not optimistically change playback");
  assert.equal(h.LP.seekBusy, true);
  assert.equal(h.range.disabled, true);
  assert.equal(h.range.attributes["aria-busy"], "true");
  assert.equal(h.range.parentElement.pending, true);
  assert.equal(h.actions.beginSeek("pointer"), false);
  await h.actions.commitSeek();
  assert.equal(h.seeks.length, 1, "A duplicate change must not submit twice");
  h.seeks[0].resolve({ ok: true });
  await h.getRequested.promise;
  assert.equal(h.LP.systemPositionMs, 40000, "Acknowledgment alone must not fake the new position");
  const confirmed = { ...h.media, positionMs: 117449 };
  h.gets[0].resolve(confirmed);
  await pending;
  assert.equal(h.accepted[0], confirmed);
  assert.equal(h.LP.systemPositionMs, 117449);
  assert.equal(h.LP.seekBusy, false);
  assert.equal(h.LP.seekPendingMs, null);
  assert.equal(h.range.disabled, false);
  assert.equal(h.range.attributes["aria-busy"], "false");
});

test("时长未知、能力缺失或播放控制待响应时禁用seek", () => {
  const h = harness();
  h.LP.systemDurationMs = null;
  h.actions.updateSeekUI();
  assert.equal(h.range.disabled, true);
  assert.equal(h.actions.beginSeek("pointer"), false);
  h.LP.systemDurationMs = 234430;
  h.LP.systemMedia.seekAvailable = false;
  h.actions.updateSeekUI();
  assert.equal(h.range.disabled, true);
  h.LP.systemMedia.seekAvailable = true;
  h.LP.systemControlBusy = true;
  h.actions.updateSeekUI();
  assert.equal(h.range.disabled, true);
  assert.equal(h.seeks.length, 0);
});

test("系统seek失败和异常释放pending并提示，保留真实进度且不查询假成功快照", async () => {
  for (const thrown of [false, true]) {
    const h = harness();
    preview(h, 900);
    const pending = h.actions.commitSeek();
    if (thrown) h.seeks[0].reject(new Error("bridge failure"));
    else h.seeks[0].resolve({ ok: false, error: "timeout" });
    await pending;
    assert.equal(h.LP.systemPositionMs, 40000);
    assert.equal(h.LP.seekBusy, false);
    assert.equal(h.LP.seekPendingMs, null);
    assert.equal(h.range.disabled, false);
    assert.equal(h.toasts.length, 1);
    assert.equal(h.accepted.length, 0);
    assert.equal(h.gets.length, 0);
  }
});

test("seek后迟到的get快照不能覆盖同曲期间较新的推送", async () => {
  const h = harness();
  preview(h, 600);
  const pending = h.actions.commitSeek();
  h.seeks[0].resolve({ ok: true });
  await h.getRequested.promise;
  const oldSnapshot = { ...h.media, positionMs: 40000 };
  const newSnapshot = { ...h.media, positionMs: 140658 };
  ++h.LP.stateToken;
  h.LP.systemMedia = newSnapshot;
  h.LP.systemPositionMs = newSnapshot.positionMs;
  h.gets[0].resolve(oldSnapshot);
  await pending;
  assert.equal(h.accepted.length, 0);
  assert.equal(h.LP.systemMedia, newSnapshot);
  assert.equal(h.LP.systemPositionMs, 140658);
  assert.equal(h.LP.seekBusy, false);
});

test("切歌后旧命令结果不查询快照，旧finally不释放新歌曲的pending", async () => {
  const h = harness();
  preview(h, 600);
  const oldPending = h.actions.commitSeek();
  h.LP.systemMedia = { ...h.media, trackKey: "song-two", title: "第二首" };
  h.actions.updateSeekUI();
  assert.equal(h.LP.seekBusy, false);
  assert.equal(h.LP.seekPendingMs, null);
  preview(h, 300);
  const newPending = h.actions.commitSeek();
  assert.equal(h.seeks.length, 2);
  h.seeks[0].resolve({ ok: true });
  await oldPending;
  assert.equal(h.gets.length, 0);
  assert.equal(h.LP.seekBusy, true, "Old completion cleared the new track's pending request");
  h.seeks[1].resolve({ ok: false, error: "timeout" });
  await newPending;
  assert.equal(h.LP.seekBusy, false);
  assert.equal(h.toasts.length, 1);
});

test("演示空状态禁止拖动时间；非法拖动数值不会提交", async () => {
  const h = harness(true);
  h.LP.demo = true;
  // 演示模式已移除：空状态不允许开始拖动
  assert.equal(h.actions.beginSeek("keyboard"), false);
  await h.actions.commitSeek();
  // 演示模式已移除：空状态不允许开始拖动，demoT 保持原值不被提交修改
  assert.equal(h.LP.demoT, 5);
  const local = harness(true);
  preview(local, "invalid");
  await local.actions.commitSeek();
  assert.equal(local.audio.currentTime, 40);
  assert.equal(local.seeks.length, 0);
});
