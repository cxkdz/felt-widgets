const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const renderer = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = renderer.indexOf('LP.seekEl.addEventListener("pointerdown"');
const end = renderer.indexOf('LP.seekEl.addEventListener("keydown"', start);
assert.ok(start >= 0 && end > start, "Renderer seek pointer handler boundaries changed");
const source = renderer.slice(start, end);

function target() {
  const handlers = new Map();
  return {
    addEventListener(type, handler) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(handler);
    },
    dispatch(type, event) { for (const handler of handlers.get(type) || []) handler(event); },
  };
}

function harness() {
  const document = target(), seekEl = target(), previews = [];
  const LP = { seekEl: { ...seekEl, disabled: false, setPointerCapture() { throw new Error("synthetic pointer is not active here"); } }, seekDrag: null };
  const actions = { committed: 0, cancelled: 0 };
  const context = vm.createContext({
    LP, document,
    beginSeek(kind) { LP.seekDrag = { kind, key: "current-song" }; return true; },
    previewSeekAt(event) { previews.push(event); },
    previewSeek() {},
    commitSeek() { actions.committed++; LP.seekDrag = null; },
    cancelSeek() { actions.cancelled++; LP.seekDrag = null; },
  });
  vm.runInContext(source, context);
  return { LP, document, previews, actions };
}

function pointerEvent(pointerId) {
  return { pointerId, preventDefault() {}, stopPropagation() {} };
}

test("桌面透明输入层拖出进度条后仍追踪同一指针并提交一次", () => {
  const h = harness();
  h.LP.seekEl.dispatch("pointerdown", { ...pointerEvent(17), button: 0 });
  assert.equal(h.LP.seekDrag.pointerId, 17);
  h.document.dispatch("pointermove", pointerEvent(18));
  assert.equal(h.previews.length, 1, "another pointer must not change the preview");
  const move = pointerEvent(17);
  h.document.dispatch("pointermove", move); // target can be outside the range after elementFromPoint
  assert.equal(h.previews.at(-1), move);
  h.document.dispatch("pointerup", pointerEvent(18));
  assert.equal(h.actions.committed, 0);
  h.document.dispatch("pointerup", pointerEvent(17));
  assert.equal(h.actions.committed, 1);
});

test("桌面透明输入层指针取消会撤销预览", () => {
  const h = harness();
  h.LP.seekEl.dispatch("pointerdown", { ...pointerEvent(23), button: 0 });
  h.document.dispatch("pointercancel", pointerEvent(23));
  assert.equal(h.actions.cancelled, 1);
  assert.equal(h.LP.seekDrag, null);
});
