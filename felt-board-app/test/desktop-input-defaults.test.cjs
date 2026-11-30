const test = require("node:test");
const assert = require("node:assert/strict");
const { createDefaultHandler } = require("../renderer/desktop-input-defaults");

function harness() {
  const focusRequests = [], document = { body: {} }, listeners = new Map();
  document.activeElement = document.body;
  const root = {
    document,
    felt: { editFocus: value => focusRequests.push(value) },
    addEventListener: (name, fn) => listeners.set(name, fn),
    getComputedStyle: element => ({ overflowX: "visible", overflowY: "visible", ...element.style }),
  };
  const node = ({ parentElement = null, style = {}, editable = false, disabled = false, focusable = false, ...properties } = {}) => {
    const element = { parentElement, style, scrollLeft: 0, scrollTop: 0, scrollWidth: 0, scrollHeight: 0, clientWidth: 0, clientHeight: 0, ...properties,
      matches(selector) { return selector === ":disabled" ? disabled : editable; },
      closest() { return focusable || editable ? element : parentElement?.closest?.() ?? null; },
      focus() { document.activeElement = element; },
      blur() { if (document.activeElement === element) document.activeElement = document.body; },
    };
    return element;
  };
  const handle = createDefaultHandler(root);
  const send = (target, type, properties) => handle(target, { type, button: 0, defaultPrevented: false, ...properties });
  return { root, document, focusRequests, node, send, listeners };
}

test("透明输入层点击输入框后获得编辑焦点，点击背景释放焦点", () => {
  const h = harness(), search = h.node({ editable: true }), background = h.node();
  h.send(search, "pointerdown"); h.send(search, "mousedown");
  assert.equal(h.document.activeElement, search);
  assert.deepEqual(h.focusRequests, [true]);
  h.send(background, "pointerdown"); h.send(background, "mousedown");
  assert.equal(h.document.activeElement, h.document.body);
});

test("焦点补偿尊重mousedown及pointerdown取消，后续新按压恢复", () => {
  const h = harness(), input = h.node({ editable: true });
  h.send(input, "mousedown", { defaultPrevented: true });
  assert.equal(h.document.activeElement, h.document.body);
  h.send(input, "pointerdown", { defaultPrevented: true }); h.send(input, "mousedown");
  assert.equal(h.document.activeElement, h.document.body);
  h.send(input, "pointercancel"); h.send(input, "mousedown");
  assert.equal(h.document.activeElement, input);
  input.blur(); h.send(input, "pointerdown", { defaultPrevented: true });
  h.send(input, "pointerdown"); h.send(input, "mousedown");
  assert.equal(h.document.activeElement, input);
  assert.equal(h.focusRequests.length, 2);
});

test("默认动作补偿不重复触发checkbox、按钮click或禁用控件", () => {
  const h = harness(); let clicks = 0;
  const checkbox = h.node({ editable: true, checked: false, click() { clicks++; this.checked = !this.checked; } });
  h.send(checkbox, "pointerdown"); h.send(checkbox, "mousedown"); h.send(checkbox, "mouseup"); h.send(checkbox, "click");
  assert.equal(clicks, 0, "The dispatched click itself owns activation; never invoke click() a second time");
  assert.equal(checkbox.checked, false);
  const disabled = h.node({ editable: true, disabled: true });
  h.send(disabled, "pointerdown"); h.send(disabled, "mousedown");
  assert.equal(h.document.activeElement, checkbox);
});

test("未取消的wheel滚动实际壁纸网格，子图片命中也能找到滚动祖先", () => {
  const h = harness();
  const grid = h.node({ style: { overflowY: "auto" }, scrollHeight: 1300, clientHeight: 400 });
  const image = h.node({ parentElement: grid });
  h.send(image, "wheel", { deltaY: 180 }); assert.equal(grid.scrollTop, 180);
  h.send(image, "wheel", { deltaY: -90 }); assert.equal(grid.scrollTop, 90);
  h.send(image, "wheel", { deltaY: 180, defaultPrevented: true }); assert.equal(grid.scrollTop, 90);
  h.send(image, "wheel", { deltaY: 180, ctrlKey: true }); assert.equal(grid.scrollTop, 90);
});

test("嵌套滚动边界只将剩余距离传给父级，overscroll contain阻止传递", () => {
  const h = harness();
  const outer = h.node({ style: { overflowY: "auto" }, scrollHeight: 1000, clientHeight: 500 });
  const inner = h.node({ parentElement: outer, style: { overflowY: "auto" }, scrollHeight: 300, clientHeight: 200, scrollTop: 80 });
  h.send(inner, "wheel", { deltaY: 70 });
  assert.equal(inner.scrollTop, 100); assert.equal(outer.scrollTop, 50);
  inner.style.overscrollBehaviorY = "contain";
  h.send(inner, "wheel", { deltaY: 70 }); assert.equal(outer.scrollTop, 50);
  inner.style.overscrollBehaviorY = "auto";
  h.send(inner, "wheel", { deltaY: -200 });
  assert.equal(inner.scrollTop, 0); assert.equal(outer.scrollTop, 0);
});

test("水平与Shift滚轮遵循水平溢出，隐藏溢出容器保持原位置", () => {
  const h = harness();
  const row = h.node({ style: { overflowX: "auto", overflowY: "hidden" }, scrollWidth: 1000, clientWidth: 500, scrollHeight: 1000, clientHeight: 500 });
  h.send(row, "wheel", { deltaY: 120, shiftKey: true });
  assert.equal(row.scrollLeft, 120); assert.equal(row.scrollTop, 0);
  h.send(row, "wheel", { deltaX: 30, deltaY: 90 });
  assert.equal(row.scrollLeft, 150); assert.equal(row.scrollTop, 0);
});
