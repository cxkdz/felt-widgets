// Read-only live diagnostic. This does not inject mouse/keyboard input.
const fs = require('node:fs');
const path = require('node:path');
const koffi = require('koffi');
const { createWindowsNative } = require('../desktop-layer-bridge');

async function connect(port = 9333, suffix = '/renderer/index.html') {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = pages.find(page => page.url.endsWith(suffix));
  if (!page) throw Error('The running Felt Board renderer was not found');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const packet = JSON.parse(event.data), job = pending.get(packet.id);
    if (!job) return;
    pending.delete(packet.id); clearTimeout(job.timer);
    if (packet.error) job.reject(Error(JSON.stringify(packet.error)));
    else job.resolve(packet.result);
  };
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timed out')); }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    async evaluate(expression) {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    },
    close: () => socket.close(),
  };
}

async function snapshot(port = 9333, scenario = "snapshot") {
  const client = await connect(port);
  let renderer;
  try {
    if (scenario === "scenery") {
      await client.evaluate("(async()=>{const c=document.getElementById('scenery').__wallpaperController;if(c.getState().immersive)await c.setImmersive(false);if(!c.getState().opened)document.getElementById('sceneryBtn').click()})()");
    } else if (scenario === "library") {
      await client.evaluate("(async()=>{const c=document.getElementById('scenery').__wallpaperController;if(c.getState().immersive)await c.setImmersive(false);if(!c.getState().opened)document.getElementById('sceneryBtn').click();await new Promise(r=>setTimeout(r,250));document.getElementById('wallpaperLibraryButton').click()})()");
    } else if (scenario === "immersive") {
      await client.evaluate("(async()=>{const c=document.getElementById('scenery').__wallpaperController;if(!c.getState().opened)document.getElementById('sceneryBtn').click();await new Promise(r=>setTimeout(r,250));await c.setImmersive(true);await c.revealControls()})()");
    } else if (scenario === "board") {
      await client.evaluate("(async()=>{const c=document.getElementById('scenery').__wallpaperController;if(c.getState().libraryOpened)await c.closeLibrary();await c.setOpen(false)})()");
    }
    if (scenario !== "snapshot") {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const state = await client.evaluate("document.getElementById('scenery').__wallpaperController.getState()");
        if ((scenario === "scenery" && state.opened && !state.immersive) ||
            (scenario === "immersive" && state.immersive && state.controlsVisible) ||
            (scenario === "library" && state.libraryOpened) ||
            (scenario === "board" && !state.opened)) break;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      await new Promise(resolve => setTimeout(resolve, 500)); // Let rAF, authenticated IPC and Win32 region application settle.
    }
    renderer = await client.evaluate(`(() => {
      const box = element => { const r = element.getBoundingClientRect(); return { id: element.id, x:r.x, y:r.y, width:r.width, height:r.height }; };
      return { classes: document.body.className,
        state: document.getElementById('scenery').__wallpaperController.getState(),
        viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
        widgets: [...document.querySelectorAll('.item')].map(box),
        controls: [...document.querySelectorAll('#sceneryBtn,.wp-scenery-button,#quickPhoto,#editToggle,#editBar')].map(box),
        libraryTargets: ['#wallpaperLibrary','#wallpaperSearch','.wp-library-grid','.wp-library-dialog']
          .map(selector=>{const element=document.querySelector(selector);return element?{id:element.id||selector,...box(element)}:null;}) };
    })()`);
  } finally { client.close(); }
  const native = createWindowsNative(), user32 = koffi.load('user32.dll'), gdi32 = koffi.load('gdi32.dll');
  const api = {
    find: user32.func('intptr __stdcall FindWindowW(str16 cls, str16 title)'),
    child: user32.func('intptr __stdcall FindWindowExW(intptr parent, intptr after, str16 cls, str16 title)'),
    title: user32.func('int __stdcall GetWindowTextW(intptr hwnd, void *buffer, int count)'),
    region: user32.func('int __stdcall GetWindowRgn(intptr hwnd, intptr region)'),
    create: gdi32.func('intptr __stdcall CreateRectRgn(int left, int top, int right, int bottom)'),
    data: gdi32.func('uint32 __stdcall GetRegionData(intptr region, uint32 count, void *buffer)'),
    point: gdi32.func('bool __stdcall PtInRegion(intptr region, int x, int y)'),
    remove: gdi32.func('bool __stdcall DeleteObject(intptr object)'),
    style: user32.func('intptr __stdcall GetWindowLongPtrW(intptr hwnd, int index)'),
  };
  const title = hwnd => { const bytes = Buffer.alloc(512); const count = api.title(hwnd, bytes, 256); return bytes.toString('utf16le', 0, count * 2); };
  const find = name => {
    const top = api.find('Chrome_WidgetWin_1', name);
    if (top) return top;
    const search = (parent, depth = 0) => {
      if (!parent || depth > 5) return 0;
      let child = 0;
      while ((child = api.child(parent, child, null, null))) {
        if (title(child) === name) return child;
        const nested = search(child, depth + 1);
        if (nested) return nested;
      }
      return 0;
    };
    return search(native.findProgman());
  };
  const main = find('Felt Board 毛毡板桌面'), input = find('Felt Board Input Overlay');
  if (!main || !input) throw Error('Felt Board main/input HWND was not found');
  if (native.getWindowPid(main) !== native.getWindowPid(input)) throw Error('Input HWND owner does not match');
  const region = api.create(0, 0, 0, 0);
  try {
    const regionType = api.region(input, region);
    const bytes = api.data(region, 0, null), data = Buffer.alloc(bytes);
    if (bytes) api.data(region, bytes, data);
    const count = bytes >= 32 ? data.readUInt32LE(8) : 0, rectangles = [];
    for (let index = 0; index < count; index++) {
      const offset = 32 + index * 16;
      rectangles.push({ x:data.readInt32LE(offset), y:data.readInt32LE(offset+4), right:data.readInt32LE(offset+8), bottom:data.readInt32LE(offset+12) });
    }
    const icons = native.getDesktopIconRects();
    const scale = renderer.viewport.scale;
    const topControlsHeight = 38 * scale, coveredTop = icons.filter(rect => rect.y < topControlsHeight && rect.y + rect.height > 0)
      .map(rect => [Math.max(0, rect.x), Math.min(Math.round(renderer.viewport.width * scale), rect.x + rect.width)])
      .filter(([left, right]) => right > left).sort((a, b) => a[0] - b[0]);
    const freeTopIntervals = [];
    let cursor = 0;
    for (const [left, right] of coveredTop) {
      if (left > cursor) freeTopIntervals.push({ left: cursor, right: left, width: left - cursor });
      cursor = Math.max(cursor, right);
    }
    if (cursor < renderer.viewport.width * scale) freeTopIntervals.push({ left: cursor, right: Math.round(renderer.viewport.width * scale), width: Math.round(renderer.viewport.width * scale) - cursor });
    const covered = box => !!api.point(region, Math.round((box.x + box.width / 2) * scale), Math.round((box.y + box.height / 2) * scale));
    return { time: new Date().toISOString(), renderer,
      native: { pid: native.getWindowPid(main), main: String(main), input: String(input),
        parent: String(native.getParent(main)), inputParent: String(native.getParent(input)),
        mainMouseTransparent: !!(BigInt(api.style(main, -20)) & 0x20n),
        regionType, rectangles, iconCount: icons.length,
        freeTopIntervals,
        iconBounds: icons.length ? { left: Math.min(...icons.map(rect => rect.x)), top: Math.min(...icons.map(rect => rect.y)),
          right: Math.max(...icons.map(rect => rect.x + rect.width)), bottom: Math.max(...icons.map(rect => rect.y + rect.height)) } : null,
        iconIntersections: renderer.controls.map(box => ({ id: box.id, rectangles: icons.filter(rect =>
          box.width > 0 && box.height > 0 && rect.x < box.x + box.width && rect.x + rect.width > box.x &&
          rect.y < box.y + box.height && rect.y + rect.height > box.y).length })),
        blockedIconCenters: icons.filter(box => !!api.point(region, Math.round(box.x+box.width/2), Math.round(box.y+box.height/2))).length,
        widgetCenters: renderer.widgets.map(box => ({ id: box.id, receivesOverlayInput: covered(box) })),
        controlCenters: renderer.controls.map(box => ({ id: box.id, receivesOverlayInput: covered(box) })),
        libraryTargetCenters: renderer.libraryTargets.map(box => box && ({ id: box.id, receivesOverlayInput: covered(box) })),
      } };
  } finally { api.remove(region); }
}

if (require.main === module) {
  const scenario = process.argv[2] || 'snapshot';
  snapshot(Number(process.env.FELT_DEBUG_PORT) || 9333, scenario).then(result => {
    const label = scenario;
    const file = path.join(__dirname, '../verification/desktop-input-' + label.replace(/[^a-z0-9-]/gi, '') + '.json');
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ file, ...result.native, rectangles: result.native.rectangles.length, state: result.renderer.state }));
  }).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { connect, snapshot };
