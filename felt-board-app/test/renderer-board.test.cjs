const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const BI = require("../renderer/board-interactions");
const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");

// Actual renderer geometry/undo functions, with an isolated layout and DOM.
// No user layout, Electron process, files or Windows settings are modified.
const geometryStart = html.indexOf("function placeEl(");
const geometryEnd = html.indexOf("const boardResizeObserver =", geometryStart);
const undoStart = html.indexOf("const boardUndo = [];");
const undoEnd = html.indexOf("// 删除只隐藏当前节点", undoStart);
assert.ok(geometryStart >= 0 && geometryEnd > geometryStart && undoStart >= 0 && undoEnd > undoStart);

function harness(items = {}) {
  const LAYOUT = { items, added: [], deleted: [] }, undoButton = {};
  let writes = 0;
  const pixels = (value, full) => {
    const calc = String(value).match(/^calc\(([-\d.]+)% - ([-\d.]+)px\)$/);
    if (calc) return +calc[1] * full / 100 - +calc[2];
    return String(value).endsWith("%") ? parseFloat(value) * full / 100 : parseFloat(value);
  };
  const context = vm.createContext({
    BI, LAYOUT, Event, innerWidth: 1000, innerHeight: 800,
    getComputedStyle: el => ({ left: pixels(el.style.left, 1000) + "px", top: pixels(el.style.top, 800) + "px" }),
    persist: () => writes++, showToast() {}, document: { getElementById: () => undoButton },
  });
  vm.runInContext(html.slice(geometryStart, geometryEnd) + html.slice(undoStart, undoEnd)
    + "\nglobalThis.board = { placeEl, placeC, saveBoardPosition, undoBoardDelete, boardUndo };", context);
  return { LAYOUT, board: context.board, undoButton, writes: () => writes };
}

function element(id, center = false) {
  return { dataset: { id, center: String(center) }, style: { left: "100px", top: "200px", display: "" },
    offsetWidth: 100, offsetHeight: 120, offsetLeft: 100, offsetTop: 200,
    isConnected: true, getClientRects: () => [],
    getBoundingClientRect: () => { throw new Error("Position persistence must not use transformed bounds"); } };
}

test("真实定位函数：只有文字/尺寸的记录不会生成undefined坐标，x/y分别回退", () => {
  const h = harness({ note: { text: "已编辑" }, photo: { s: 1.5, x: 25 } });
  const note = element("note"), photo = element("photo", true);
  h.board.placeEl(note, "note", 30, 40);
  assert.equal(note.style.left, "30%"); assert.equal(note.style.top, "40%");
  h.board.placeC(photo, "photo", 30, 40);
  assert.equal(photo.style.left, "calc(25% - 50px)");
  assert.equal(photo.style.top, "calc(40% - 60px)");
});

test("真实保存函数：缩放/旋转部件保存CSS锚点，重放后不累积包围盒漂移", () => {
  const h = harness({ note: { text: "保留", s: 1.5 } }), note = element("note");
  h.board.saveBoardPosition(note);
  assert.equal(h.LAYOUT.items.note.x, 10); assert.equal(h.LAYOUT.items.note.y, 25);
  assert.equal(h.LAYOUT.items.note.text, "保留"); assert.equal(h.LAYOUT.items.note.s, 1.5);
  assert.equal(note.style.left, "10%"); assert.equal(note.style.top, "25%");
  h.board.saveBoardPosition(note);
  assert.equal(h.LAYOUT.items.note.x, 10); assert.equal(h.LAYOUT.items.note.y, 25);
});

test("真实保存函数：中心部件按未变换尺寸还原中心并保持百分比定位", () => {
  const h = harness(), photo = element("photo", true);
  h.board.saveBoardPosition(photo);
  assert.equal(h.LAYOUT.items.photo.x, 15); assert.equal(h.LAYOUT.items.photo.y, 32.5);
  assert.equal(photo.style.left, "calc(15% - 50px)");
  assert.equal(photo.style.top, "calc(32.5% - 60px)");
  h.board.saveBoardPosition(photo);
  assert.equal(h.LAYOUT.items.photo.x, 15); assert.equal(h.LAYOUT.items.photo.y, 32.5);
});

test("真实撤销函数：只恢复被删部件描述，保留期间其他部件的修改", () => {
  const h = harness({ deleted: { text: "删除前内容", s: 1.4 }, other: { text: "删除后的新编辑" } });
  const removed = element("deleted"); removed.style.display = "none";
  const events = [];
  removed.dispatchEvent = event => events.push({ type: event.type, display: removed.style.display });
  const added = { id: "deleted", type: "sticky", x: 30, y: 40 };
  h.LAYOUT.deleted.push("deleted", "another-deletion");
  h.LAYOUT.added.push({ id: "new-while-deleted", type: "widget" });
  h.board.boardUndo.push({ id: "deleted", el: removed, display: "", added, index: 0 });
  h.board.undoBoardDelete();
  assert.equal(removed.style.display, "");
  assert.deepEqual(events, [{ type: "board-show", display: "" }]);
  assert.deepEqual([...h.LAYOUT.deleted], ["another-deletion"]);
  assert.equal(h.LAYOUT.added[0], added);
  assert.equal(h.LAYOUT.added[1].id, "new-while-deleted");
  assert.equal(h.LAYOUT.items.other.text, "删除后的新编辑");
  assert.equal(h.LAYOUT.items.deleted.text, "删除前内容");
  assert.equal(h.undoButton.disabled, true);
  assert.equal(h.writes(), 1);
});

function pomoHarness(saved, time = 1000) {
  const start = html.indexOf("  pomo: {"), end = html.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start);
  const handlers = {}, resetHandlers = {}, widgetHandlers = {}, intervals = new Map(), toasts = [];
  const LAYOUT = { items: { timer: { pomo: saved } } };
  let clock = time, intervalId = 0;
  const text = { textContent: "", setAttribute() {}, addEventListener: (name, fn) => { handlers[name] = fn; } };
  const widget = { isConnected: true, querySelector: selector => selector === ".wg-pomo-time" ? text
    : { addEventListener: (name, fn) => { resetHandlers[name] = fn; } },
    addEventListener: (name, fn) => { widgetHandlers[name] = fn; } };
  const context = vm.createContext({
    BI, LAYOUT, Date: { now: () => clock }, persist() {}, showToast: message => toasts.push(message),
    setInterval: fn => { const id = ++intervalId; intervals.set(id, fn); return id; },
    clearInterval: id => intervals.delete(id),
  });
  vm.runInContext("const defs = {" + html.slice(start, end) + "}; globalThis.initialize = defs.pomo.init;", context);
  context.initialize(widget, "timer");
  return { LAYOUT, text, toasts, handlers, resetHandlers, widgetHandlers,
    advance: milliseconds => { clock += milliseconds; for (const fn of [...intervals.values()]) fn(); },
    time: () => clock, intervalCount: () => intervals.size };
}

test("真实番茄钟：后台错过大量tick后按deadline追上时间，重启恢复同一截止时间", () => {
  const h = pomoHarness();
  h.handlers.click({ detail: 1 });
  const deadline = h.LAYOUT.items.timer.pomo.deadline;
  h.advance(5 * 60 * 1000);
  assert.equal(h.text.textContent, "20:00");
  assert.equal(h.LAYOUT.items.timer.pomo.deadline, deadline);
  const restored = pomoHarness(h.LAYOUT.items.timer.pomo, h.time());
  assert.equal(restored.text.textContent, "20:00");
  restored.advance(2 * 60 * 1000);
  assert.equal(restored.text.textContent, "18:00");
});

test("真实番茄钟：删除暂停并保存剩余时间，完成和显式重置仅结算一次", () => {
  const h = pomoHarness();
  h.handlers.click({ detail: 1 });
  h.advance(61000);
  h.widgetHandlers["board-hide"]();
  assert.equal(h.LAYOUT.items.timer.pomo.running, false);
  assert.equal(h.LAYOUT.items.timer.pomo.remainingMs, 25 * 60 * 1000 - 61000);
  assert.equal(h.intervalCount(), 0);
  h.advance(100000);
  assert.equal(h.text.textContent, "23:59");
  h.handlers.click({ detail: 1 });
  h.advance(30 * 60 * 1000);
  assert.equal(h.text.textContent, "25:00");
  assert.equal(h.LAYOUT.items.timer.pomo.running, false);
  assert.equal(h.toasts.length, 1);
  h.advance(100000);
  assert.equal(h.toasts.length, 1);
  h.handlers.click({ detail: 1 });
  h.resetHandlers.click();
  assert.equal(h.text.textContent, "25:00");
  assert.equal(h.intervalCount(), 0);
});
