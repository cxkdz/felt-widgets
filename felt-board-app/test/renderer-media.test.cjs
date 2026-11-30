const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Isolated renderer scheduling checks. Execute the actual application functions
// with deferred bridge replies; this does not exercise browser or Electron IPC.
const renderer = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = renderer.indexOf("async function retrySystemTrack() {");
const end = renderer.indexOf("function hasSystemTrack(m) {", start);
assert.ok(start >= 0 && end > start, "Renderer media action function boundaries changed");
const actionsSource = renderer.slice(start, end);

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function actionHarness() {
  const response = deferred(), requested = deferred();
  const accepted = [], commands = [];
  const initial = {
    sessionId: "cloudmusic.exe", trackKey: "same-track", title: "同一首歌曲",
    lookupState: "error", canRetry: true, controlAvailable: true,
    controls: { canPlay: true },
  };
  const LP = {
    mode: "follow", systemActive: true, systemMedia: initial, stateToken: 10,
    systemRetryBusy: false, systemRetryToken: 0, systemControlBusy: false,
    systemControlAction: "",
  };
  const button = {};
  const updateButton = () => {
    button.disabled = LP.systemRetryBusy || LP.systemMedia.lookupState === "loading";
  };
  const context = vm.createContext({
    LP,
    window: { felt: {
      retrySystemMedia: async (...args) => { commands.push(["retry", ...args]); return { ok: true }; },
      controlSystemMedia: async (...args) => { commands.push(["control", ...args]); return { ok: true }; },
      getSystemMedia: () => { requested.resolve(); return response.promise; },
    } },
    updateRetryButton: updateButton, updateModeButton: updateButton,
    acceptSystemSnapshot: async value => {
      ++LP.stateToken;
      LP.systemMedia = value;
      accepted.push(value);
      updateButton();
    },
  });
  vm.runInContext(actionsSource + "\nglobalThis.mediaActions = { retrySystemTrack, controlSystemPlayer };", context);
  return { LP, button, accepted, commands, response, requested,
    run: action => action === "retry" ? context.mediaActions.retrySystemTrack() : context.mediaActions.controlSystemPlayer("play") };
}

for (const action of ["retry", "control"]) {
  const label = action === "retry" ? "资料重试" : "播放控制";

  test(`隔离：${label}的旧 get 响应不能覆盖同曲较新推送`, async () => {
    const h = actionHarness();
    const pending = h.run(action);
    await h.requested.promise;
    const oldLoading = { ...h.LP.systemMedia, lookupState: "loading" };
    const newerError = { ...h.LP.systemMedia, lookupState: "error", retryAfterMs: 3000 };
    // This is the state transition performed synchronously by a newer pushed
    // snapshot while the older getSystemMedia response is still in transit.
    ++h.LP.stateToken;
    h.LP.systemMedia = newerError;
    h.response.resolve(oldLoading);
    await pending;
    assert.equal(h.commands.length, 1);
    assert.equal(h.accepted.length, 0, "Older same-track response replaced a newer pushed state");
    assert.equal(h.LP.systemMedia, newerError);
    assert.equal(h.LP.systemRetryBusy, false);
    assert.equal(h.LP.systemControlBusy, false);
    assert.equal(h.button.disabled, false, "Stale loading response left retry disabled");
  });

  test(`隔离：${label}在没有新推送时仍接收 get 响应`, async () => {
    const h = actionHarness();
    const pending = h.run(action);
    await h.requested.promise;
    const current = { ...h.LP.systemMedia, lookupState: "ready", canRetry: false };
    h.response.resolve(current);
    await pending;
    assert.equal(h.commands.length, 1);
    assert.equal(h.accepted.length, 1, "Current bridge response was incorrectly discarded");
    assert.equal(h.LP.systemMedia, current);
    assert.equal(h.LP.systemRetryBusy, false);
    assert.equal(h.LP.systemControlBusy, false);
    assert.equal(h.button.disabled, false);
  });
}

const acceptStart = renderer.indexOf("async function acceptSystemSnapshot(");
const acceptEnd = renderer.indexOf("async function initPlayback() {", acceptStart);
const hasTrackStart = renderer.indexOf("function hasSystemTrack(m) {");
const hasTrackEnd = renderer.indexOf("function normalizeTrackName(s) {", hasTrackStart);
assert.ok(acceptStart >= 0 && acceptEnd > acceptStart && hasTrackStart >= 0 && hasTrackEnd > hasTrackStart,
  "Renderer snapshot function boundaries changed");

function snapshotHarness() {
  const LP = { mode: "follow", systemActive: false, systemMedia: null, systemRevision: 0, stateToken: 0 };
  const shown = [], fallback = [];
  const context = vm.createContext({
    LP,
    showSystemMedia: async snapshot => {
      LP.systemActive = true;
      LP.systemMedia = snapshot;
      shown.push(snapshot);
    },
    showLocalFallback: async autoplay => {
      LP.systemActive = false;
      LP.systemMedia = null;
      fallback.push(autoplay);
    },
  });
  vm.runInContext(renderer.slice(hasTrackStart, hasTrackEnd) + renderer.slice(acceptStart, acceptEnd)
    + "\nglobalThis.acceptMedia = acceptSystemSnapshot;", context);
  return { LP, shown, fallback, accept: context.acceptMedia };
}

const pushedTrack = (revision, lookupState = "ready", title = "同一首歌曲") => ({
  revision, sessionId: "cloudmusic.exe", trackKey: title, title, lookupState,
});

test("隔离：倒序到达的旧 loading 推送不能覆盖较新 error", async () => {
  const h = snapshotHarness();
  const error = pushedTrack(12, "error");
  await h.accept(error);
  await h.accept(pushedTrack(11, "loading"));
  assert.equal(h.LP.systemMedia, error);
  assert.equal(h.LP.systemRevision, 12);
  assert.equal(h.LP.stateToken, 1);
  assert.equal(h.shown.length, 1);
});

test("隔离：更高版本的新曲目推送仍正常显示", async () => {
  const h = snapshotHarness();
  await h.accept(pushedTrack(12, "error"));
  const next = pushedTrack(13, "loading", "下一首歌曲");
  await h.accept(next);
  assert.equal(h.LP.systemMedia, next);
  assert.equal(h.LP.systemRevision, 13);
  assert.equal(h.LP.stateToken, 2);
  assert.equal(h.shown.length, 2);
});

test("隔离：带版本的会话结束后，旧非空快照不能复活播放器", async () => {
  const h = snapshotHarness();
  await h.accept(pushedTrack(12));
  await h.accept(null, 14);
  await h.accept(pushedTrack(13, "loading"));
  assert.equal(h.LP.systemMedia, null);
  assert.equal(h.LP.systemActive, false);
  assert.equal(h.LP.systemRevision, 14);
  assert.equal(h.LP.stateToken, 2);
  assert.equal(h.shown.length, 1);
  assert.deepEqual(h.fallback, [false]);
});

test("隔离：从本地返回跟随时，同版本当前快照仍能恢复系统画面", async () => {
  const h = snapshotHarness();
  const current = pushedTrack(12, "error");
  await h.accept(current);
  h.LP.systemActive = false;
  h.LP.systemMedia = null;
  await h.accept(current, 12);
  assert.equal(h.LP.systemMedia, current);
  assert.equal(h.LP.systemActive, true);
  assert.equal(h.LP.systemRevision, 12);
  assert.equal(h.LP.stateToken, 2);
  assert.equal(h.shown.length, 2);
});
