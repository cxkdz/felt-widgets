// Real decoder/IPC/native-window acceptance; restores user selection and layout.
const { app, BrowserWindow, screen } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const root = path.resolve(__dirname, ".."), out = path.join(root, "verification");
fs.mkdirSync(out, { recursive: true });
const protectedFiles = ["renderer/layout.json", "ai-remote.json", "wallpaper-library.json"].map(name => path.join(root, name));
const originals = protectedFiles.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
const hash = bytes => bytes == null ? null : crypto.createHash("sha256").update(bytes).digest("hex");
const client = require("../wallpaper-client").createWallpaperClient();
const result = { ok: false, electron: process.versions.electron, realVideo: true, realNativeScene: true, consoleErrors: [], cleanup: {} };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const nativeHoldMs = Math.min(90000, Math.max(0, Number(process.env.FELT_VERIFY_NATIVE_HOLD_MS) || 0));
let contents, finishing = false;
app.setPath("userData", path.join(out, "scenery-transition-test-profile"));
const deadline = setTimeout(() => void finish(Error("Scenery acceptance exceeded deadline")), 90000 + nativeHoldMs);
async function finish(error) {
  if (finishing) return;
  finishing = true; clearTimeout(deadline);
  if (error) { result.error = error.stack || String(error); console.error("SCENERY_TRANSITIONS_FAIL " + result.error); }
  await client.request("close");
  if (contents && !contents.isDestroyed()) {
    await contents.executeJavaScript(`clearTimeout(saveTimer);BI.finishEditing();clearTimeout(saveTimer);LAYOUT=${originals[0]?.toString("utf8") || "{}"};void 0;`).catch(() => {});
  }
  app.quit();
}
app.on("web-contents-created", (_event, created) => {
  if (contents) return;
  contents = created;
  created.on("console-message", (_e, level, message) => { if (level >= 3) result.consoleErrors.push(message); });
  created.once("did-finish-load", async () => {
    const run = code => created.executeJavaScript(code);
    const ctrl = "document.getElementById('scenery').__wallpaperController";
    async function until(code, label, timeout = 18000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { const value = await run(code); if (value) return value; await delay(70); }
      throw Error("Timed out: " + label);
    }
    async function capture(name) {
      await run("document.fonts.ready"); await delay(200);
      fs.writeFileSync(path.join(out, name), (await created.capturePage(undefined, { stayAwake: true })).toPNG());
    }
    async function frameLayout() {
      return run(`(()=>{const r=e=>{const v=e.getBoundingClientRect();return{x:v.x,y:v.y,width:v.width,height:v.height,bottom:v.bottom,right:v.right};};const t=document.querySelector('.wp-scenery-toolbar');return{viewport:{width:innerWidth,height:innerHeight},scenery:r(document.getElementById('scenery')),surface:r(document.getElementById('wallpaperSurface')),toolbar:r(t),toolbarOnBody:t.parentNode===document.body,background:getComputedStyle(t).backgroundImage,backgroundColor:getComputedStyle(t).backgroundColor,name:r(document.querySelector('.wp-current-label')),back:r(document.getElementById('sceneryBtn')),actions:['wallpaperLibraryButton','wallpaperMuteButton','wallpaperImmersiveButton'].map(id=>r(document.getElementById(id)))};})()`);
    }
    function assertFrame(layout) {
      assert.equal(layout.toolbarOnBody, true); assert.equal(layout.background, "none"); assert.equal(layout.backgroundColor, "rgba(0, 0, 0, 0)");
      assert.deepEqual(layout.surface, layout.scenery, "The wallpaper must use the whole wood-frame opening");
      for (const control of [layout.name, layout.back, ...layout.actions]) {
        assert.ok(control.y >= -.5 && control.bottom <= layout.scenery.y + 1, "Each label/button must fit on the top wood frame");
      }
      assert.ok(layout.name.right < layout.back.x && layout.back.right < layout.actions[0].x, "The name, centre switch and options must not overlap");
    }
    async function stableMediaGeometry() {
      const samples = await run(`(async()=>{const samples=[],start=performance.now();while(performance.now()-start<1650){await new Promise(requestAnimationFrame);const e=document.querySelector('#wallpaperSurface video,#wallpaperSurface img,#wallpaperSurface > svg'),s=document.getElementById('wallpaperSurface');if(!e)throw Error('Missing media');const rect=x=>{const r=x.getBoundingClientRect();return[r.x,r.y,r.width,r.height];};samples.push({surface:rect(s),media:rect(e),transform:getComputedStyle(e).transform,time:e.tagName==='VIDEO'?e.currentTime:null});}return samples;})()`);
      assert.ok(samples.length > 5);
      for (const sample of samples) { assert.equal(sample.transform, "none"); assert.deepEqual(sample.surface, samples[0].surface); assert.deepEqual(sample.media, samples[0].media); }
      return { frames: samples.length, first: samples[0], last: samples.at(-1), stable: true };
    }
    async function nativeState() { const response = await client.request("state"); assert.equal(response.ok, true); return response.state; }
    function sameNative(actual, first, expectedY) {
      assert.equal(actual.active, true); assert.equal(actual.hwnd, first.hwnd, "Changing immersion must keep the native HWND");
      assert.equal(actual.parentHwnd, first.parentHwnd); assert.equal(actual.bounds.y, expectedY);
    }
    async function escape() {
      created.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      created.sendInputEvent({ type: "keyUp", keyCode: "Escape" }); await delay(130);
    }
    try {
      const win = BrowserWindow.fromWebContents(created);
      win.setFocusable(true); win.focus(); created.focus();
      await until(`!!${ctrl}`, "controller");
      const catalogue = await run("window.felt.wallpapers.get()");
      result.originalSelectedId = catalogue.selectedId;
      const video = catalogue.items?.find(item => item.available && item.mode === "video" && item.title.includes("Ghost of Tsushima"));
      const scene = catalogue.items?.find(item => item.available && item.mode === "scene" && item.title.includes("A Lonely Dog"));
      assert.ok(video && scene, "Safe video/Scene fixtures must be present");
      await until(`${ctrl}.getState().selectedId===${JSON.stringify(catalogue.selectedId)}`, "catalogue loaded");
      await run(`${ctrl}.choose(${JSON.stringify(video.id)})`);
      await until("document.querySelector('#wallpaperSurface video')?.videoWidth>0 && document.querySelector('#wallpaperSurface video')?.currentTime>.1", "decoded local video");
      result.frameLayout = await frameLayout(); assertFrame(result.frameLayout);
      result.focusLifecycle = { scenery: { focusable: win.isFocusable(), focused: win.isFocused() } };
      assert.equal(result.focusLifecycle.scenery.focusable, true);
      await run("window.__verifyVideo=document.querySelector('#wallpaperSurface video');window.__verifySource=__verifyVideo.currentSrc;window.__verifySeek=Math.min(7,__verifyVideo.duration/3);__verifyVideo.currentTime=__verifySeek;void 0");
      await until("!__verifyVideo.seeking && __verifyVideo.currentTime>=__verifySeek-.02", "video seek");
      const videoState = () => run("({same:document.querySelector('#wallpaperSurface video')===__verifyVideo,sourceSame:__verifyVideo.currentSrc===__verifySource,paused:__verifyVideo.paused,time:__verifyVideo.currentTime,duration:__verifyVideo.duration,width:__verifyVideo.videoWidth,height:__verifyVideo.videoHeight})");
      const before = await videoState();
      await run(`${ctrl}.setOpen(false)`);
      const paused = await videoState(); await delay(350); const stillPaused = await videoState();
      assert.equal(paused.same, true); assert.equal(paused.sourceSame, true); assert.equal(paused.paused, true);
      assert.ok(paused.time >= before.time && paused.time < before.time + 1); assert.ok(Math.abs(paused.time - stillPaused.time) < .05);
      await run(`${ctrl}.setOpen(true)`); await delay(220); const resumed = await videoState();
      assert.equal(resumed.same, true); assert.equal(resumed.sourceSame, true); assert.equal(resumed.paused, false);
      assert.ok(resumed.time >= paused.time && resumed.time < paused.time + 1.5);
      result.videoRoundTrip = { before, paused, stillPaused, resumed };
      const cycles = [];
      for (let i = 0; i < 3; i++) {
        cycles.push(await run(`(async()=>{const t=performance.now();await ${ctrl}.setOpen(false);await ${ctrl}.setOpen(true);return{ms:performance.now()-t,same:document.querySelector('#wallpaperSurface video')===__verifyVideo,time:__verifyVideo.currentTime,paused:__verifyVideo.paused};})()`));
      }
      assert.ok(cycles.every(item => item.same && !item.paused && item.time >= paused.time)); result.repeatedCycles = cycles;
      await run(`${ctrl}.openLibrary()`); const libraryPaused = await videoState(); assert.equal(libraryPaused.paused, true);
      await delay(180); await run(`${ctrl}.closeLibrary()`); const libraryResumed = await videoState();
      assert.ok(libraryResumed.same && libraryResumed.sourceSame && !libraryResumed.paused);
      assert.ok(libraryResumed.time >= libraryPaused.time && libraryResumed.time < libraryPaused.time + 1);
      result.libraryRoundTrip = { paused: libraryPaused, resumed: libraryResumed };
      await run(`Promise.all([${ctrl}.setOpen(false),${ctrl}.setOpen(true),${ctrl}.setOpen(false),${ctrl}.setOpen(true)])`);
      await delay(180); const rapid = await videoState();
      assert.ok(rapid.same && rapid.sourceSame && !rapid.paused && rapid.time >= paused.time); result.rapidToggle = rapid;
      await run("document.getElementById('wallpaperImmersiveButton').click();void 0");
      await until(`${ctrl}.getState().immersive`, "immersive video");
      result.immersiveVideo = await run(`(()=>{const r=document.getElementById('scenery').getBoundingClientRect(),s=document.getElementById('wallpaperSurface').getBoundingClientRect();return{state:${ctrl}.getState(),viewport:{width:innerWidth,height:innerHeight},scenery:{x:r.x,y:r.y,width:r.width,height:r.height},surface:{x:s.x,y:s.y,width:s.width,height:s.height},toolbarHidden:document.querySelector('.wp-scenery-toolbar').hidden,frameHidden:[...document.querySelectorAll('.fbar,.screw,#sceneryBtn,#quickPhoto,#editToggle')].every(e=>getComputedStyle(e).display==='none'),sameVideo:document.querySelector('#wallpaperSurface video')===__verifyVideo,time:__verifyVideo.currentTime};})()`);
      const immersive = result.immersiveVideo;
      assert.equal(immersive.frameHidden, true); assert.equal(immersive.toolbarHidden, true); assert.equal(immersive.sameVideo, true);
      assert.deepEqual(immersive.surface, { x: 0, y: 0, ...immersive.viewport });
      await capture("scenery-immersive-video.png");
      await escape(); await until(`!${ctrl}.getState().immersive && ${ctrl}.getState().opened`, "first Escape leaves scenery open");
      result.focusLifecycle.afterImmersiveEscape = { focusable: win.isFocusable(), focused: win.isFocused() };
      assert.equal(result.focusLifecycle.afterImmersiveEscape.focusable, true, "The next local Esc must remain reachable");
      await capture("scenery-framed-video.png");
      await escape(); await until(`!${ctrl}.getState().opened`, "second Escape returns to board");
      await delay(100);
      result.focusLifecycle.board = { focusable: win.isFocusable(), focused: win.isFocused() };
      assert.equal(result.focusLifecycle.board.focusable, false, "Returning to the board must release scenery focus");
      result.escapeOrder = true;
      await run(`${ctrl}.choose(${JSON.stringify(scene.id)})`);
      await until(`${ctrl}.getState().mode==='scene-live'`, "native Scene", 20000);
      const normalNative = await nativeState(); assert.equal(normalNative.active, true);
      assert.equal(normalNative.bounds.y, Math.round(result.frameLayout.scenery.y * screen.getDisplayMatching(win.getBounds()).scaleFactor));
      await run(`${ctrl}.setImmersive(true)`);
      const fullNative = await nativeState(); sameNative(fullNative, normalNative, 0);
      const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor * created.getZoomFactor();
      const content = win.getContentBounds(), displayScale = screen.getDisplayMatching(win.getBounds()).scaleFactor;
      assert.deepEqual(fullNative.bounds, { x: 0, y: 0, width: Math.round(content.width * displayScale), height: Math.round(content.height * displayScale) });
      await run(`${ctrl}.revealControls()`); const revealed = await nativeState(); sameNative(revealed, normalNative, Math.round(48 * scale));
      await until(`!${ctrl}.getState().controlsVisible`, "native controls auto-hide", 5000);
      await delay(130); const hidden = await nativeState(); sameNative(hidden, normalNative, 0);
      result.nativeGeometry = { normal: normalNative, full: fullNative, revealed, hidden, sameHwnd: true, revealTest: "controller through preload/IPC" };
      if (nativeHoldMs) {
        const live = { stage: "native-immersive", processId: process.pid, native: hidden, holdUntil: Date.now() + nativeHoldMs };
        fs.writeFileSync(path.join(out, "scenery-transition-live.json"), JSON.stringify(live, null, 2));
        console.log("SCENERY_NATIVE_READY " + JSON.stringify({ processId: process.pid, hwnd: hidden.hwnd, holdMs: nativeHoldMs }));
        // Optional OS-input checks by the parent agent; this hook itself injects no input.
        const holdEnd = Date.now() + nativeHoldMs;
        while (Date.now() < holdEnd) {
          await delay(250);
          const update = JSON.parse(fs.readFileSync(path.join(out, "scenery-transition-live.json"), "utf8"));
          if (update.continue === true) { result.manualInputEvidence = update.evidence || null; break; }
        }
        result.nativeAfterManualHold = await run(`${ctrl}.getState()`);
      }
      await run(`${ctrl}.setImmersive(false)`); const restored = await nativeState();
      sameNative(restored, normalNative, normalNative.bounds.y); result.nativeGeometry.restored = restored;
      await run(`${ctrl}.setOpen(false)`); const closed = await nativeState(); assert.equal(closed.active, false);
      result.nativeClosed = true;
      const oldVideoReleased = await run("({paused:__verifyVideo.paused,src:__verifyVideo.getAttribute('src'),connected:__verifyVideo.isConnected})");
      assert.equal(oldVideoReleased.paused, true); assert.equal(oldVideoReleased.src, null); assert.equal(oldVideoReleased.connected, false);
      result.sourceChangeReleasedVideo = oldVideoReleased;
      // Freeze the user's reported video while measuring, so its own camera
      // motion cannot be mistaken for a container/CSS zoom transition.
      const reported = catalogue.items.find(item => item.available && item.mode === 'video' && item.title === '加藤惠');
      if (reported) {
        await run(`${ctrl}.choose(${JSON.stringify(reported.id)})`);
        await until("document.querySelector('#wallpaperSurface video')?.videoWidth>0", "reported video decoder");
        await run("(()=>{const v=document.querySelector('#wallpaperSurface video');v.pause();v.currentTime=Math.min(2,v.duration/3);})()");
        await until("!document.querySelector('#wallpaperSurface video').seeking", "reported video fixed frame");
        result.reportedVideoGeometry = await stableMediaGeometry();
        result.reportedVideoFrame = await frameLayout(); assertFrame(result.reportedVideoFrame);
        await capture("wallpaper-frame-kato.png");
      }
      await run("document.getElementById('scDefault').click();void 0");
      await until(`${ctrl}.getState().selectedId===null`, "default selection");
      await run(`${ctrl}.setOpen(true)`); await until(`${ctrl}.getState().mode==='default'`, "default landscape");
      result.defaultGeometry = await stableMediaGeometry();
      const originalSize = win.getContentBounds();
      result.responsiveFrames = [];
      for (const size of [[1920,1080],[1366,768]]) {
        win.setContentSize(...size); await delay(200);
        const measured = await frameLayout(); assertFrame(measured); result.responsiveFrames.push(measured);
      }
      win.setContentSize(originalSize.width, originalSize.height); await delay(150);
      await run(`${ctrl}.setOpen(false)`);
      result.ok = true; await finish();
    } catch (error) {
      result.failureState = await run(`({controller:${ctrl}?.getState(),toast:document.getElementById('appToast')?.textContent})`).catch(() => null);
      await capture("scenery-transitions-failure.png").catch(() => {}); await finish(error);
    }
  });
});
app.on("quit", () => {
  for (let i = 0; i < protectedFiles.length; i++) {
    try {
      if (originals[i]) fs.writeFileSync(protectedFiles[i], originals[i]); else if (fs.existsSync(protectedFiles[i])) fs.unlinkSync(protectedFiles[i]);
      result.cleanup[path.basename(protectedFiles[i])] = hash(originals[i]) === hash(fs.existsSync(protectedFiles[i]) ? fs.readFileSync(protectedFiles[i]) : null);
    } catch (error) { result.cleanup.error = error.message; result.ok = false; }
  }
  if (!Object.values(result.cleanup).every(value => value === true)) result.ok = false;
  fs.writeFileSync(path.join(out, "scenery-transitions.json"), JSON.stringify(result, null, 2));
  console.log((result.ok ? "SCENERY_TRANSITIONS_OK " : "SCENERY_TRANSITIONS_FAIL ") + JSON.stringify({ ok: result.ok, videoRoundTrip: !!result.videoRoundTrip, immersiveVideo: !!result.immersiveVideo, nativeClosed: !!result.nativeClosed, cleanup: result.cleanup }));
});
process.on("uncaughtException", error => void finish(error));
process.on("unhandledRejection", error => void finish(error));
require("../main.js");
