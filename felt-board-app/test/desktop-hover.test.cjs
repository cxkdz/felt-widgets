const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = html.indexOf("if (window.felt?.onDesktopOverlayInput) {");
const end = html.indexOf("if (window.felt?.setDesktopInputRegions) {", start);
assert.ok(start >= 0 && end > start);

function harness() {
  const events = [], defaults = [], listeners = new Map();
  let receive, target;
  class InputEvent {
    constructor(type, options = {}) { this.type = type; Object.assign(this, options); }
  }
  function element(name, parentElement = null, functionalHover = false) {
    const handlers = new Map(), classes = new Set();
    const node = { name, parentElement,
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
      matches: () => functionalHover,
      contains(child) { for (let current = child; current; current = current.parentElement) if (current === node) return true; return false; },
      addEventListener(type, callback) { const list = handlers.get(type) || []; list.push(callback); handlers.set(type, list); },
      dispatchEvent(event) {
        if (!event.target) event.target = node;
        events.push({ node: name, type: event.type, target: event.target.name, related: event.relatedTarget?.name, bubbles: event.bubbles });
        for (const callback of handlers.get(event.type) || []) callback(event);
        if (event.bubbles) parentElement?.dispatchEvent(event);
        return true;
      },
    };
    return node;
  }
  const document = element("document"), body = element("body", document);
  document.body = body; document.elementFromPoint = () => target;
  const window = { felt: { onDesktopOverlayInput: callback => { receive = callback; } },
    FeltDesktopInput: { createDefaultHandler: () => (node, event) => defaults.push({ node, event }) } };
  vm.runInNewContext(html.slice(start, end), { window, document, PointerEvent: InputEvent, MouseEvent: InputEvent, WheelEvent: InputEvent,
    addEventListener: (type, callback) => listeners.set(type, callback) });
  return { element, document, body, events, defaults, listeners,
    send(node, type = "pointermove", properties = {}) {
      target = node;
      receive({ type, x: 100, y: 20, pointerId: 7, pointerType: "mouse", button: 0, buttons: 0, ...properties });
    },
  };
}

test("桌面悬停：转发mousemove，子元素切换不会让共同工具条误收leave", () => {
  const h = harness(), toolbar = h.element("toolbar", h.body), first = h.element("first", toolbar), icon = h.element("icon", first), second = h.element("second", toolbar);
  const enters = [], leaves = [], moves = [];
  toolbar.addEventListener("pointerenter", event => enters.push(event));
  toolbar.addEventListener("pointerleave", event => leaves.push(event));
  h.document.addEventListener("mousemove", event => moves.push(event));
  h.send(first); h.send(icon); h.send(second);
  assert.equal(enters.length, 1); assert.equal(leaves.length, 0);
  assert.equal(moves.length, 3); assert.equal(moves[2].clientY, 20);
  assert.equal(h.events.filter(event => event.node === "first" && event.type === "mouseleave").length, 1);
  assert.ok(h.events.filter(event => event.type === "mouseenter" || event.type === "mouseleave").every(event => !event.bubbles));
  h.send(null, "pointerleave");
  assert.equal(leaves.length, 1, "Leaving the native input region must release toolbar hover");
  assert.equal(leaves[0].relatedTarget, null);
  h.send(null, "pointerleave"); assert.equal(leaves.length, 1, "Repeated leave packets cannot duplicate a boundary");
});

test("桌面悬停：照片功能手柄可见状态随进入、原生离开及失焦释放", () => {
  const h = harness(), photo = h.element("photo", h.body, true), image = h.element("image", photo);
  h.send(image); assert.equal(photo.classList.contains("desktop-hover"), true);
  h.send(null, "pointerleave"); assert.equal(photo.classList.contains("desktop-hover"), false);
  h.send(image, "pointerenter"); assert.equal(photo.classList.contains("desktop-hover"), true);
  h.listeners.get("blur")(); assert.equal(photo.classList.contains("desktop-hover"), false);
  h.send(image, "pointermove", { pointerType: "touch" });
  assert.equal(photo.classList.contains("desktop-hover"), false, "Touch input must not invent mouse hover");
  assert.match(html, /\.item\.desktop-hover > \.del/);
  assert.match(html, /\.polaroid\.desktop-hover \.rot-h/);
  assert.match(html, /\.item\.desktop-hover > \.scale-h/);
});

test("桌面输入窗：只转发最外层边界，主进程允许这些真实边界包", () => {
  const handlers = new Map(), sent = [], document = { documentElement: {}, body: {}, addEventListener(type, callback) { handlers.set(type, callback); } };
  const source = fs.readFileSync(path.join(__dirname, "../renderer/input-overlay.js"), "utf8");
  vm.runInNewContext(source, { document, window: { felt: { forwardDesktopInput: packet => sent.push(packet) } } });
  handlers.get("pointerleave")({ target: document.body, type: "pointerleave", clientX: 20, clientY: 60 });
  assert.equal(sent.length, 0);
  for (const type of ["pointerenter", "pointerleave"]) {
    handlers.get(type)({ target: document.documentElement, type, clientX: 20, clientY: 60 });
  }
  assert.deepEqual(sent.map(packet => packet.type), ["pointerenter", "pointerleave"]);
  const main = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
  const expression = main.match(/const OVERLAY_INPUT_TYPES = (new Set\([^;]+\));/)[1];
  const accepted = vm.runInNewContext(expression);
  for (const packet of sent) assert.equal(accepted.has(packet.type), true);
});

test("桌面悬停：跨过照片和外置旋钮间的短缝仍保持照片hover，独立控件不被劫持", () => {
  const h = harness(), photo = h.element("photo", h.body, true), image = h.element("image", photo), other = h.element("other", h.body);
  photo.__desktopInputControlRegions = [{ left: 90, top: 110, right: 112, bottom: 140 }];
  h.send(image);
  h.send(h.body, "pointermove", { x: 100, y: 120 });
  assert.equal(photo.classList.contains("desktop-hover"), true, "The gap must not hide the knob before it can be reached");
  h.send(other, "pointermove", { x: 100, y: 120 });
  assert.equal(photo.classList.contains("desktop-hover"), false, "A real overlapping control owns its input");
});
