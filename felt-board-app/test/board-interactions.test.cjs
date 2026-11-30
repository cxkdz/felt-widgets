const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const geometry = require("../renderer/board-interactions");

// Isolated regressions of the real interaction module. The small event/element
// fixtures below do not claim to exercise browser layout, native focus or IPC.
class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback, options) {
    const capture = options === true || options?.capture === true;
    const list = this.listeners.get(type) || [];
    if (!list.some(item => item.callback === callback && item.capture === capture)) list.push({ callback, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type, callback, options) {
    const capture = options === true || options?.capture === true;
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.callback !== callback || item.capture !== capture));
  }
  dispatch(type, fields = {}) {
    const event = {
      type, target: this, pointerId: 1, button: 0, buttons: 1, clientX: 0, clientY: 0,
      defaultPrevented: false, propagationStopped: false, immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; this.immediateStopped = true; },
      ...fields,
    };
    for (const { callback } of [...(this.listeners.get(type) || [])]) {
      if (event.immediateStopped) break;
      callback(event);
    }
    return event;
  }
  count(type) { return (this.listeners.get(type) || []).length; }
}

class Element extends Events {
  constructor(tag = "div", parent = null) {
    super();
    this.tag = tag;
    this.parent = parent;
    this.dataset = {};
    this.classes = new Set();
    this.contentEditable = "false";
    this.textContent = "";
    this.focused = false;
    this.captured = new Set();
  }
  contains(other) {
    for (let current = other; current; current = current.parent) if (current === this) return true;
    return false;
  }
  closest(selector) {
    const choices = selector.split(",");
    for (let current = this; current; current = current.parent) {
      if (choices.some(choice => {
        if (choice.startsWith(".")) return current.classes.has(choice.slice(1));
        if (choice === "[data-no-drag]") return Object.hasOwn(current.dataset, "noDrag");
        if (choice.startsWith("[contenteditable]")) return current.contentEditable !== "false";
        return current.tag === choice;
      })) return current;
    }
    return null;
  }
  setPointerCapture(id) { this.captured.add(id); }
  releasePointerCapture(id) { this.captured.delete(id); this.dispatch("lostpointercapture", { pointerId: id }); }
  focus() { this.focused = true; }
  blur() { if (this.focused) { this.focused = false; this.dispatch("blur"); } }
}

function harness() {
  const root = new Events();
  root.document = new Events();
  root.document.createRange = () => ({ selectNodeContents() {} });
  root.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  const source = fs.readFileSync(path.join(__dirname, "../renderer/board-interactions.js"), "utf8");
  vm.runInNewContext(source, { window: root });
  return { root, document: root.document, api: root.BoardInteractions };
}

test("partial位置记录逐项回退，零坐标保留，非有限坐标不进入布局", () => {
  assert.deepEqual(geometry.position({ s: 1.5 }, 12, 34), { x: 12, y: 34 });
  assert.deepEqual(geometry.position({ x: 0, y: NaN }, 12, 34), { x: 0, y: 34 });
  assert.deepEqual(geometry.position({ x: Infinity, y: 65 }, 12, 34), { x: 12, y: 65 });
  assert.deepEqual(geometry.position(null, 12, 34), { x: 12, y: 34 });
});

test("照片平移将屏幕位移逆变换到旋转和缩放后的本地坐标", () => {
  const result = geometry.localDelta(0, 20, 90, 2);
  assert.ok(Math.abs(result.x - 10) < 1e-10);
  assert.ok(Math.abs(result.y) < 1e-10);
  assert.deepEqual(geometry.localDelta(14, -8), { x: 14, y: -8 });
});

test("边界校正让普通部件完整可见，超大部件仍有可触达区域", () => {
  const rect = { left: -100, top: 450, width: 200, height: 100 };
  const shift = geometry.boundaryShift(rect, 800, 500, 24);
  assert.equal(rect.left + shift.x, 24);
  assert.equal(rect.top + shift.y + rect.height, 476);
  assert.deepEqual(geometry.boundaryShift({ left: 100, top: 100, width: 200, height: 100 }, 800, 500), { x: 0, y: 0 });
  const huge = { left: -1800, top: 1500, width: 1200, height: 900 };
  const moved = geometry.boundaryShift(huge, 800, 500, 24);
  const left = huge.left + moved.x, top = huge.top + moved.y;
  assert.ok(left + huge.width >= 104 && left <= 696);
  assert.ok(top + huge.height >= 104 && top <= 396);
});

test("交互区和其后代避让拖动，普通纸面仍可拖动", () => {
  for (const tag of ["button", "a", "input", "textarea", "select"]) {
    assert.equal(geometry.interactive(new Element("span", new Element(tag))), true, tag);
  }
  for (const kind of ["wg-todo-text", "wg-count-title", "wg-count-date", "wg-weather-place", "wg-pomo-time", "scale-h", "rot-h"]) {
    const target = new Element(); target.classes.add(kind);
    assert.equal(geometry.interactive(target), true, kind);
  }
  const editor = new Element(); editor.contentEditable = "plaintext-only";
  assert.equal(geometry.interactive(new Element("span", editor)), true);
  const marked = new Element(); marked.dataset.noDrag = "";
  assert.equal(geometry.interactive(marked), true);
  assert.equal(geometry.interactive(new Element()), false);
});

function gestureHarness() {
  const h = harness(), element = new Element(), log = [];
  h.api.bindGesture(element, {
    allow: event => !h.api.interactive(event.target),
    start: event => log.push(["start", event.clientX, event.clientY]),
    move: event => log.push(["move", event.clientX, event.clientY]),
    end: event => log.push(["end", event.cancelled]),
  });
  return { ...h, element, log };
}

test("轻点和小于阈值的抖动不拖动、不捕获指针、不抑制点击", () => {
  const h = gestureHarness();
  const down = h.element.dispatch("pointerdown");
  h.root.dispatch("pointermove", { clientX: 3, clientY: 2 });
  h.root.dispatch("pointerup", { buttons: 0 });
  const click = h.document.dispatch("click", { target: h.element });
  assert.equal(down.defaultPrevented, false);
  assert.equal(click.defaultPrevented, false);
  assert.deepEqual(h.log, []);
  assert.equal(h.element.captured.size, 0);
  assert.equal(h.root.count("pointermove"), 0);
});

test("真实拖动捕获指针，结束后只拦截该部件的拖后click", () => {
  const h = gestureHarness();
  h.element.dispatch("pointerdown", { clientX: 10, clientY: 10 });
  const moved = h.root.dispatch("pointermove", { clientX: 18, clientY: 10 });
  assert.equal(moved.defaultPrevented, true);
  assert.equal(h.element.captured.has(1), true);
  h.root.dispatch("pointerup", { buttons: 0 });
  assert.deepEqual(h.log, [["start", 10, 10], ["move", 18, 10], ["end", false]]);
  assert.equal(h.element.captured.size, 0);
  let appClicks = 0;
  h.document.addEventListener("click", () => appClicks++);
  const click = h.document.dispatch("click", { target: new Element("span", h.element) });
  assert.equal(click.defaultPrevented, true);
  assert.equal(appClicks, 0);
  h.element.dispatch("pointerdown");
  h.root.dispatch("pointerup", { buttons: 0 });
  assert.equal(h.document.dispatch("click", { target: h.element }).defaultPrevented, false);
  assert.equal(appClicks, 1);
});

test("拖动后新的按钮按下属于独立点击，不会被拖后click保护误吞", () => {
  const h = gestureHarness(), button = new Element("button", h.element);
  h.element.dispatch("pointerdown");
  h.root.dispatch("pointermove", { clientX: 10 });
  h.root.dispatch("pointerup", { buttons: 0 });
  // A real subsequent pointerdown crosses document capture before reaching
  // the component. Interactive targets must remain excluded from dragging.
  h.document.dispatch("pointerdown", { target: button });
  h.element.dispatch("pointerdown", { target: button });
  h.root.dispatch("pointerup", { buttons: 0 });
  assert.equal(h.document.dispatch("click", { target: button }).defaultPrevented, false);
  assert.equal(h.log.filter(item => item[0] === "start").length, 1);
});

for (const termination of ["pointercancel", "blur", "buttons-zero", "lostpointercapture"]) {
  test(`拖动在 ${termination} 后只收尾一次并清理监听器`, () => {
    const h = gestureHarness();
    const blurListeners = h.root.count("blur");
    h.element.dispatch("pointerdown");
    h.root.dispatch("pointermove", { clientX: 10 });
    if (termination === "buttons-zero") h.root.dispatch("pointermove", { buttons: 0, clientX: 15 });
    else if (termination === "lostpointercapture") h.element.dispatch("lostpointercapture");
    else h.root.dispatch(termination);
    const after = h.log.length;
    h.root.dispatch("pointermove", { clientX: 30 });
    h.root.dispatch("pointerup");
    assert.equal(h.log.length, after);
    assert.deepEqual(h.log.at(-1), ["end", true]);
    assert.equal(h.log.filter(item => item[0] === "end").length, 1);
    assert.equal(h.root.count("pointermove"), 0);
    assert.equal(h.root.count("pointerup"), 0);
    assert.equal(h.root.count("pointercancel"), 0);
    assert.equal(h.root.count("blur"), blurListeners);
  });
}

test("其他指针、非主指针和交互目标不会启动纸面拖动", () => {
  const h = gestureHarness();
  const control = new Element("button", h.element);
  h.element.dispatch("pointerdown", { target: control });
  h.element.dispatch("pointerdown", { button: 2 });
  h.element.dispatch("pointerdown", { isPrimary: false });
  assert.equal(h.root.count("pointermove"), 0);
  h.element.dispatch("pointerdown");
  h.root.dispatch("pointermove", { pointerId: 2, clientX: 100 });
  h.root.dispatch("pointerup", { pointerId: 2 });
  assert.deepEqual(h.log, []);
  h.root.dispatch("pointerup", { buttons: 0 });
  assert.equal(h.root.count("pointermove"), 0);
});

function editorHarness(options = {}) {
  const h = harness(), element = new Element(), changes = [];
  element.textContent = "原文";
  let focused = 0, released = 0, saved = element.textContent;
  const editor = h.api.bindEditor(element, {
    focus: () => focused++, release: () => released++,
    change: (value, state) => { saved = value; changes.push({ value, ...state }); return state.draft ? value : value.trim(); },
    ...options,
  });
  return { ...h, element, editor, changes, saved: () => saved, focused: () => focused, released: () => released };
}

test("编辑输入立即备份，单行Enter提交并只释放一次焦点", () => {
  const h = editorHarness();
  h.editor.begin();
  assert.equal(h.focused(), 1);
  assert.equal(h.element.contentEditable, "plaintext-only");
  h.element.textContent = " 新文字 ";
  h.element.dispatch("input");
  assert.equal(h.saved(), " 新文字 ");
  assert.equal(h.changes.at(-1).draft, true);
  assert.equal(h.element.dispatch("keydown", { key: "Enter" }).defaultPrevented, true);
  assert.equal(h.element.contentEditable, "false");
  assert.equal(h.element.textContent, "新文字");
  assert.equal(h.changes.at(-1).draft, false);
  assert.equal(h.changes.at(-1).cancel, false);
  h.element.dispatch("blur");
  assert.equal(h.released(), 1);
});

test("Esc撤回当前编辑开始后的输入，也撤回已备份草稿", () => {
  const h = editorHarness();
  h.editor.begin();
  h.element.textContent = "临时修改";
  h.element.dispatch("input");
  assert.equal(h.saved(), "临时修改");
  assert.equal(h.element.dispatch("keydown", { key: "Escape" }).defaultPrevented, true);
  assert.equal(h.saved(), "原文");
  assert.equal(h.element.textContent, "原文");
  assert.equal(h.changes.at(-1).cancel, true);
  assert.equal(h.released(), 1);
});

test("中文组合输入的Enter不会提前提交，compositionend后保存最终文字", () => {
  const h = editorHarness();
  h.editor.begin();
  h.element.dispatch("compositionstart");
  h.element.textContent = "拼音组合中";
  h.element.dispatch("input");
  assert.equal(h.changes.length, 0);
  assert.equal(h.element.dispatch("keydown", { key: "Enter", isComposing: true }).defaultPrevented, false);
  assert.equal(h.element.contentEditable, "plaintext-only");
  h.element.textContent = "中文结果";
  h.element.dispatch("compositionend");
  assert.equal(h.saved(), "中文结果");
  h.element.dispatch("keydown", { key: "Enter" });
  assert.equal(h.element.contentEditable, "false");
  assert.equal(h.changes.at(-1).value, "中文结果");
});

test("多行编辑保留Enter换行，Ctrl+Enter才提交", () => {
  const h = editorHarness({ multiline: true });
  h.editor.begin();
  assert.equal(h.element.dispatch("keydown", { key: "Enter" }).defaultPrevented, false);
  assert.equal(h.element.contentEditable, "plaintext-only");
  h.element.textContent = "第一行\n第二行";
  h.element.dispatch("input");
  assert.equal(h.element.dispatch("keydown", { key: "Enter", ctrlKey: true }).defaultPrevented, true);
  assert.equal(h.saved(), "第一行\n第二行");
  assert.equal(h.element.contentEditable, "false");
});

test("浏览器用块元素表示换行时，多行保存取可见换行而不拼接textContent", () => {
  const h = editorHarness({ multiline: true });
  h.editor.begin();
  h.element.textContent = "第一行第二行";
  h.element.innerText = "第一行\n第二行";
  h.element.dispatch("input");
  assert.equal(h.saved(), "第一行\n第二行");
  h.element.dispatch("keydown", { key: "Enter", ctrlKey: true });
  assert.equal(h.element.textContent, "第一行\n第二行");
});

test("外点先提交文字但不阻止目标指针和click事件", () => {
  const h = editorHarness(), other = new Element("button");
  h.editor.begin();
  h.element.textContent = "提交后的文字";
  let observed = null, clicks = 0;
  h.document.addEventListener("pointerdown", () => { observed = h.saved(); });
  h.document.addEventListener("click", () => clicks++);
  const down = h.document.dispatch("pointerdown", { target: other });
  const click = h.document.dispatch("click", { target: other });
  assert.equal(observed, "提交后的文字");
  assert.equal(h.element.contentEditable, "false");
  assert.equal(down.defaultPrevented, false);
  assert.equal(down.propagationStopped, false);
  assert.equal(click.defaultPrevented, false);
  assert.equal(clicks, 1);
});

test("开启另一个编辑器会先提交旧编辑器，窗口失焦也安全提交", () => {
  const h = editorHarness();
  const next = new Element(); next.textContent = "第二份";
  const commits = [];
  const editor = h.api.bindEditor(next, { change: value => commits.push(value) });
  h.editor.begin(); h.element.textContent = "第一份已改";
  editor.begin();
  assert.equal(h.saved(), "第一份已改");
  assert.equal(h.element.contentEditable, "false");
  assert.equal(next.contentEditable, "plaintext-only");
  next.textContent = "第二份已改";
  h.root.dispatch("blur");
  assert.deepEqual(commits, ["第二份已改"]);
  assert.equal(next.contentEditable, "false");
});
