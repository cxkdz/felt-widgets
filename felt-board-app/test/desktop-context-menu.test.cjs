const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createContextMenuHandler } = require('../renderer/desktop-input-defaults');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const event = (extra = {}) => ({ clientX: 40, clientY: 80, defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; }, ...extra });

test('桌面右键：真实和转发的未处理事件请求Shell，照片等自有菜单继续独占', async () => {
  const calls = [], notices = [];
  const handle = createContextMenuHandler({ felt: { showDesktopContextMenu: async value => {
    calls.push(value); return { ok: true, dispatched: true };
  } } }, text => notices.push(text));
  const unclaimed = event(); await handle(unclaimed);
  assert.equal(unclaimed.defaultPrevented, true);
  assert.deepEqual(calls, [{ x: 40, y: 80 }]);
  await handle(event({ defaultPrevented: true })); assert.equal(calls.length, 1);
  assert.deepEqual(notices, []);
  const unsupported = event(); await createContextMenuHandler({})(unsupported);
  assert.equal(unsupported.defaultPrevented, false);
});

test('桌面右键：并发只派发一次，失败释放锁且不把未派发应答当成功', async () => {
  let resolve, calls = 0;
  const notices = [], root = { felt: { showDesktopContextMenu: () => {
    calls++; return new Promise(done => { resolve = done; });
  } } };
  const handle = createContextMenuHandler(root, value => notices.push(value));
  const first = handle(event()); await handle(event()); assert.equal(calls, 1);
  resolve({ ok: true }); await first; assert.equal(notices.length, 1);
  root.felt.showDesktopContextMenu = async () => { calls++; throw Error('failed'); };
  await handle(event()); assert.equal(calls, 2); assert.equal(notices.length, 2);
  root.felt.showDesktopContextMenu = async () => { calls++; return { ok: true, dispatched: true }; };
  await handle(event()); assert.equal(calls, 3); assert.equal(notices.length, 2);
});

function harness(previewTop = false) {
  const handlers = new Map(), calls = [], changes = [];
  const contents = { getZoomFactor: () => 1.25 };
  const context = vm.createContext({
    win: { webContents: contents, isDestroyed: () => false, getContentBounds: () => ({ x: 100, y: 50, width: 1000, height: 800 }) },
    previewTop, screen: { dipToScreenPoint: p => ({ x: Math.round(p.x * 1.5), y: Math.round(p.y * 1.5) }) },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    setPreviewTop: on => { context.previewTop = on; changes.push(on); },
    requestDesktopLayer: async (mode, regions, point) => {
      calls.push({ mode, point });
      return mode === 'wallpaper' ? { ok: true, attached: true } : { ok: true, dispatched: true };
    },
  });
  const start = main.indexOf('  let desktopContextMenuPending = false;'), end = main.indexOf('  function pin()', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(main.slice(start, end), context);
  return { context, calls, changes, contents, send: (point, sender = contents) => handlers.get('desktop-context-menu')({ sender }, point) };
}

test('右键IPC：前置窗口先回桌面再开Shell菜单，CSS坐标按zoom和实际DPI转换', async () => {
  const h = harness(true);
  assert.equal((await h.send({ x: 40, y: 80 })).dispatched, true);
  assert.deepEqual(h.changes, [false]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [
    { mode: 'wallpaper' }, { mode: 'context-menu', point: { x: 225, y: 225 } },
  ]);
  const desktop = harness(); await desktop.send({ x: 40, y: 80 });
  assert.deepEqual(desktop.calls.map(call => call.mode), ['context-menu']);
});

test('右键IPC：拒绝伪来源、额外字段和窗口外坐标，连接失败不派发菜单', async () => {
  const h = harness(true);
  for (const value of [null, [], { x: -1, y: 10 }, { x: 800, y: 10 }, { x: 10, y: 640 },
    { x: NaN, y: 0 }, { x: Infinity, y: 0 }, { x: 0, y: 0, hwnd: 1 }]) {
    assert.equal((await h.send(value)).ok, false);
  }
  assert.equal((await h.send({ x: 40, y: 80 }, {})).ok, false);
  assert.equal(h.calls.length, 0);
  h.context.requestDesktopLayer = async mode => { h.calls.push({ mode }); return { ok: false }; };
  assert.equal((await h.send({ x: 40, y: 80 })).ok, false);
  assert.deepEqual(h.calls.map(call => call.mode), ['wallpaper']);
});

test('右键IPC：派发异常后释放锁，迟到和并发请求不重复开菜单', async () => {
  const h = harness(); let finish;
  h.context.requestDesktopLayer = () => new Promise(resolve => { finish = resolve; });
  const first = h.send({ x: 40, y: 80 });
  assert.equal((await h.send({ x: 40, y: 80 })).ok, false);
  finish({ ok: false }); assert.equal((await first).ok, false);
  h.context.requestDesktopLayer = async () => { throw Error('offline'); };
  assert.equal((await h.send({ x: 40, y: 80 })).ok, false);
  h.context.requestDesktopLayer = async () => ({ ok: true, dispatched: true });
  assert.equal((await h.send({ x: 40, y: 80 })).dispatched, true);
});
