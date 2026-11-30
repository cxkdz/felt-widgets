// Scripted integration acceptance for the live production desktop input chain.
// Pointer packets originate in the real overlay renderer and cross its real IPC.
// This is not a physical mouse/Explorer context-menu acceptance test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connect, snapshot } = require('./inspect-desktop-input.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function verify(port = Number(process.env.FELT_DEBUG_PORT) || 9333) {
  const main = await connect(port), overlay = await connect(port, '/renderer/input-overlay.html');
  const report = { time: new Date().toISOString(), method: 'scripted-live-overlay-IPC-and-Win32-region', checks: {} };
  const state = () => main.evaluate("document.getElementById('scenery').__wallpaperController.getState()");
  const packet = async (type, point) => overlay.evaluate(`document.documentElement.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, {
    bubbles:true,clientX:${point.x},clientY:${point.y},pointerId:77,pointerType:'mouse',isPrimary:true,buttons:0
  }));true`);
  const rectCentre = selector => main.evaluate(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  const check = (name, condition) => { assert.ok(condition, name); report.checks[name] = true; };
  try {
    await main.evaluate("document.getElementById('scenery').__wallpaperController.setOpen(false)");
    const photo = await rectCentre('.polaroid .ph');
    await packet('pointerenter', photo); await packet('pointermove', photo); await delay(650);
    const hover = await main.evaluate(`(() => {const p=document.querySelector('.polaroid');return {active:p.classList.contains('desktop-hover'),
      rotation:getComputedStyle(p.querySelector('.rot-h')).opacity,scale:getComputedStyle(p.querySelector('.scale-h')).opacity};})()`);
    check('photoHoverShowsFunctionalHandles', hover.active && Number(hover.rotation) > 0.99 && Number(hover.scale) > 0.99);
    const handle = await rectCentre('.polaroid .rot-h');
    const board = await snapshot(port);
    const hx = Math.round(handle.x * board.renderer.viewport.scale), hy = Math.round(handle.y * board.renderer.viewport.scale);
    check('rotationHandleHasNativeInputRegion', board.native.rectangles.some(r => hx >= r.x && hx < r.right && hy >= r.y && hy < r.bottom));
    check('desktopIconCentresRemainExcluded', board.native.blockedIconCenters === 0);
    check('boardStaysUnderExplorerWithTransparentMain', board.native.mainMouseTransparent && board.native.parent !== '0' && board.native.inputParent !== '0');
    await packet('pointerleave', { x: 1200, y: 600 }); await delay(250);
    check('nativeLeaveClearsPhotoHover', await main.evaluate("!document.querySelector('.polaroid').classList.contains('desktop-hover')"));

    await main.evaluate("(async()=>{const c=document.getElementById('scenery').__wallpaperController;await c.setOpen(true);await c.setImmersive(true);await c.revealControls()})()");
    const button = await rectCentre('#wallpaperLibraryButton');
    await packet('pointerenter', button); await packet('pointermove', button);
    await delay(1750);
    check('toolbarStaysVisibleWhileHovered', (await state()).controlsVisible);
    await packet('pointerleave', { x: 1200, y: 600 });
    const deadline = Date.now() + 3500;
    while ((await state()).controlsVisible && Date.now() < deadline) await delay(100);
    check('leavingOverlayRestartsToolbarAutoHide', !(await state()).controlsVisible);
    await delay(500);
    const immersive = await snapshot(port);
    check('hiddenImmersiveControlsLeaveNoNativeInputRegion', immersive.native.rectangles.length === 0);
    report.native = { boardRegions: board.native.rectangles.length, immersiveRegions: immersive.native.rectangles.length,
      desktopIcons: board.native.iconCount, blockedIconCentres: board.native.blockedIconCenters };
    report.pass = true;
  } finally {
    await main.evaluate("document.getElementById('scenery').__wallpaperController.setOpen(false)").catch(() => {});
    main.close(); overlay.close();
    fs.writeFileSync(path.join(__dirname, '../verification/continuation-live-input.json'), JSON.stringify(report, null, 2));
  }
  return report;
}
if (require.main === module) verify().then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { verify };
