const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createController } = require('../renderer/desktop-control-placement');

function harness() {
  const values = new Map(), elements = {}, notices = [], events = [];
  let receive, disposed = false;
  const root = {
    document: { documentElement: { style: { setProperty: (key, value) => values.set(key, value) } }, getElementById: id => elements[id] },
    felt: { onDesktopControlPosition: callback => { receive = callback; return () => { disposed = true; }; } },
    getComputedStyle: element => ({ display: 'block', visibility: 'visible', opacity: '1', ...element.style }),
    Event: class { constructor(type) { this.type = type; } }, dispatchEvent: event => events.push(event.type),
  };
  const add = (id, x, y, width, height, style = {}) => {
    elements[id] = { style, getBoundingClientRect() {
      const dx = parseFloat(values.get('--desktop-controls-x')) || 0, dy = parseFloat(values.get('--desktop-controls-y')) || 0;
      return { left: x + dx, top: y + dy, right: x + dx + width, bottom: y + dy + height };
    } };
    return elements[id];
  };
  add('quickPhoto', 2422.8, 1348.8, 36, 36);
  add('editToggle', 2468.8, 1348.8, 36, 36);
  const menu = add('editBar', 2324.8, 1000, 180, 339, { display: 'none' });
  const controller = createController(root, { notify: text => notices.push(text) });
  return { root, controller, elements, menu, values, events, notices, receive: value => receive(value), disposed: () => disposed };
}

test('右下按钮避让：组合测量与位移分离，重复布局不累积漂移', () => {
  const h = harness(), preferred = { x: 2422.8, y: 1348.8, width: 82, height: 36 };
  assert.deepEqual(h.controller.measure(), preferred);
  h.receive({ x: 2300, y: 1348.8 });
  assert.equal(h.values.get('--desktop-controls-x'), '-122.8px');
  assert.deepEqual(h.controller.measure(), preferred);
  h.receive({ x: 2300, y: 1348.8 });
  assert.deepEqual(h.events, ['desktop-control-layout']);
  h.receive({ x: 2200, y: 1300 });
  assert.equal(h.values.get('--desktop-controls-x'), '-222.8px');
  assert.equal(h.values.get('--desktop-controls-y'), '-48.8px');
  assert.deepEqual(h.controller.measure(), preferred);
});

test('右下按钮避让：编辑菜单展开后加入同组，地图和沉浸中的隐藏入口不参与', () => {
  const h = harness(); h.menu.style.display = 'block';
  assert.deepEqual(h.controller.measure(), { x: 2324.8, y: 1000, width: 180, height: 384.8 });
  h.receive({ x: 2100, y: 1000 });
  assert.deepEqual(h.controller.measure(), { x: 2324.8, y: 1000, width: 180, height: 384.8 });
  Object.values(h.elements).forEach(element => { element.style.display = 'none'; });
  assert.equal(h.controller.measure(), null);
  const before = h.events.length; h.receive({ x: 0, y: 0 });
  assert.equal(h.events.length, before);
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(html, /body\.map-open #quickPhoto, body\.map-open #editToggle, body\.map-open #editBar/);
});

test('右下按钮避让：无空位只提示一次，非法响应不移动，销毁后退订', () => {
  const h = harness();
  h.receive(null); h.receive(null); assert.equal(h.notices.length, 1);
  h.receive({ x: NaN, y: 0 }); h.receive({ x: 0, y: Infinity });
  assert.equal(h.events.length, 0);
  h.receive({ x: 2300, y: 1348.8 }); h.receive(null);
  assert.equal(h.notices.length, 2);
  h.controller.dispose(); assert.equal(h.disposed(), true);
});
