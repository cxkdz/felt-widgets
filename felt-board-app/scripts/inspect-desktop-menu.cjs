// Read-only evidence: observe actual visible popup HWNDs owned by Explorer.
// This never posts messages, injects input, changes focus, or opens a menu.
const fs = require('node:fs');
const path = require('node:path');
const koffi = require('koffi');
const user32 = koffi.load('user32.dll');
const api = {
  shell: user32.func('intptr __stdcall GetShellWindow()'),
  next: user32.func('intptr __stdcall FindWindowExW(intptr parent,intptr after,str16 cls,str16 title)'),
  visible: user32.func('bool __stdcall IsWindowVisible(intptr hwnd)'),
  pid: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hwnd,void *pid)'),
  className: user32.func('int __stdcall GetClassNameW(intptr hwnd,void *buffer,int count)'),
  rect: user32.func('bool __stdcall GetWindowRect(intptr hwnd,void *rect)'),
};
const pidOf = hwnd => { const value = Buffer.alloc(4); api.pid(hwnd, value); return value.readUInt32LE(0); };
function inspect() {
  const shell = api.shell(), shellPid = shell ? pidOf(shell) : 0, menus = [];
  let hwnd = 0;
  while ((hwnd = api.next(0, hwnd, null, null))) {
    if (!api.visible(hwnd)) continue;
    const name = Buffer.alloc(512), length = api.className(hwnd, name, 256), className = name.toString('utf16le', 0, length * 2);
    if (!['#32768', 'Microsoft.UI.Content.PopupWindowSiteBridge', 'Xaml_WindowedPopupClass'].includes(className)) continue;
    const rect = Buffer.alloc(16); if (!api.rect(hwnd, rect)) continue;
    const pid = pidOf(hwnd), bounds = [0, 4, 8, 12].map(offset => rect.readInt32LE(offset));
    menus.push({ hwnd: String(hwnd), pid, className, ownedByExplorer: pid === shellPid, bounds });
  }
  return { time: new Date().toISOString(), shellPid, menus,
    explorerMenuVisible: menus.some(menu => menu.ownedByExplorer && menu.bounds[2] > menu.bounds[0] && menu.bounds[3] > menu.bounds[1]) };
}
if (require.main === module) {
  const result = inspect(), label = (process.argv[2] || 'snapshot').replace(/[^a-z0-9-]/gi, '');
  fs.writeFileSync(path.join(__dirname, '../verification/right-click-' + label + '.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
}
module.exports = { inspect };
