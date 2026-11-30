// Real local catalogue, video decoder, IPC and private Wallpaper Engine pop-out.
// The source wallpaper files, Windows desktop and clipboard are never edited.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const root = path.resolve(__dirname, ".."), out = path.join(root, "verification");
fs.mkdirSync(out, { recursive: true });
const protectedFiles = ["renderer/layout.json", "ai-remote.json", "wallpaper-library.json"].map(name => path.join(root, name));
const originals = protectedFiles.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
const client = require("../wallpaper-client").createWallpaperClient();
const videoTitle = process.env.FELT_VERIFY_VIDEO_TITLE || "Ghost of Tsushima";
const holdMs = Math.max(0, Math.min(45000, Number(process.env.FELT_VERIFY_HOLD_MS ?? 18000) || 0));
const result = { ok: false, electron: process.versions.electron, realCatalogue: true, realVideo: true, realNativeScene: true, consoleErrors: [], cleanup: {} };
let contents, finishing = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => void finish(Error("Wallpaper acceptance exceeded 110 seconds")), 110000);
app.setPath("userData", path.join(out, "wallpaper-test-profile"));
async function finish(error) {
  if (finishing) return;
  finishing = true; clearTimeout(deadline);
  if (error) { result.error = error.stack || String(error); result.ok = false; process.exitCode = 1; console.error("WALLPAPER_UI_FAIL " + result.error); }
  await client.request("close");
  if (contents && !contents.isDestroyed()) await contents.executeJavaScript(`clearTimeout(saveTimer);BI.finishEditing();clearTimeout(saveTimer);LAYOUT=${originals[0].toString("utf8")};void 0;`).catch(() => {});
  app.quit();
}
app.on("web-contents-created", (_event, created) => {
  if (contents) return; contents = created;
  created.on("console-message", (_e, level, message) => { if (level >= 3) result.consoleErrors.push(message); });
  created.once("did-finish-load", async () => {
    const run = code => created.executeJavaScript(code);
    async function until(code, label, timeout = 18000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { const value = await run(code); if (value) return value; await delay(100); }
      throw Error("Timed out: " + label + "; toast=" + await run("document.getElementById('appToast').textContent"));
    }
    async function click(selector, button = "left") {
      const point = await run(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing target');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
      created.sendInputEvent({ type: "mouseDown", ...point, button, clickCount: 1 });
      created.sendInputEvent({ type: "mouseUp", ...point, button, clickCount: 1 }); await delay(150);
    }
    async function search(text) {
      await run(`(()=>{const e=document.getElementById('wallpaperSearch');e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await delay(230);
      const filtered = await run("({value:document.getElementById('wallpaperSearch').value,count:document.querySelectorAll('#wallpaperGrid .wp-library-card').length})");
      result.searches ??= []; result.searches.push(filtered);
      assert.equal(filtered.value, text, "Search input unexpectedly changed");
    }
    async function openLibrary() {
      await click("#sceneryBtn", "right"); await until("!document.getElementById('sceneryMenu').hidden", "scenery context menu");
      await click("#scLibrary"); await until("!document.getElementById('wallpaperLibrary').hidden", "wallpaper library");
    }
    async function capture(name) { await run("document.fonts.ready"); await delay(450); fs.writeFileSync(path.join(out, name), (await created.capturePage(undefined, { stayAwake: true })).toPNG()); }
    try {
      const win = BrowserWindow.fromWebContents(created); win?.setFocusable(true); win?.focus(); created.focus();
      await until("!!document.getElementById('scenery').__wallpaperController", "wallpaper controller");
      const catalogue = await run("window.felt.wallpapers.get()");
      assert.ok(catalogue.items?.length > 0 && catalogue.nativeAvailable && catalogue.enginePath);
      result.catalogue = { total: catalogue.items.length, stats: catalogue.stats, originalSelectedId: catalogue.selectedId };
      const video = catalogue.items.find(item => item.mode === "video" && item.title.includes(videoTitle));
      const scene = catalogue.items.find(item => item.mode === "scene" && item.title.includes("A Lonely Dog"));
      assert.ok(video?.available && scene?.available, "Safe local acceptance wallpapers were not detected");
      await openLibrary(); await search(videoTitle);
      await until("document.querySelectorAll('#wallpaperGrid .wp-library-card').length>0", "filtered safe wallpaper");
      await capture("wallpaper-library.png");
      await click(`[data-wallpaper-id="${video.id}"] .wp-card-favorite`);
      const favorited = await run("window.felt.wallpapers.get()");
      assert.equal(favorited.items.find(item => item.id === video.id).favorite, !video.favorite);
      await click(`[data-wallpaper-id="${video.id}"] .wp-card-select`);
      await until("(document.querySelector('#wallpaperSurface video')?.videoWidth>0 && document.querySelector('#wallpaperSurface video')?.currentTime>.1) || !!document.querySelector('.wp-native-video')", "real local video playback or truthful codec fallback");
      const compatible = await run("!!document.querySelector('.wp-native-video')");
      if (compatible) {
        const beforeOptIn = await client.request("state"); assert.equal(beforeOptIn.state?.active, false, "Unsupported video must not automatically start native audio");
        await click(".wp-native-video");
        await until("document.getElementById('wallpaperSurface').dataset.mode==='video-native'", "explicit native video playback", 12000);
        const nativeVideo = await client.request("state"); assert.equal(nativeVideo.state?.active, true);
        assert.equal(await run("document.getElementById('wallpaperMuteButton').disabled"), true);
        result.video = { mode: "video-native", requiresUserOptIn: true, noAutomaticNativeAudio: true, soundControlledBy: "Wallpaper Engine", native: nativeVideo.state };
      } else {
        result.video = await run("(()=>{const v=document.querySelector('#wallpaperSurface video');window.__verifyWallpaperVideo=v;window.__verifyWallpaperVideoSrc=v.currentSrc||v.src;return{width:v.videoWidth,height:v.videoHeight,time:v.currentTime,paused:v.paused,muted:v.muted,loop:v.loop,mode:document.getElementById('wallpaperSurface').dataset.mode};})()");
        assert.equal(result.video.paused, false); assert.equal(result.video.muted, true);
      }
      await capture("wallpaper-video.png");
      console.log("WALLPAPER_VIDEO_LIVE " + JSON.stringify({ mode: result.video.mode }));
      await delay(holdMs);
      if (!compatible) await run("window.__verifyWallpaperReturnTime=window.__verifyWallpaperVideo.currentTime;void 0;");
      await click("#sceneryBtn");
      await until("!document.body.classList.contains('scenery-open')", "return from wallpaper to board");
      if (compatible) {
        const nativeStopped = await client.request("state");
        assert.equal(nativeStopped.state?.active, false, "Returning must close native compatibility playback");
        result.videoReturn = { nativeClosed: true };
      } else {
        result.videoReturn = await run("(()=>{const v=document.querySelector('#wallpaperSurface video');return{sameNode:v===window.__verifyWallpaperVideo,src:v?(v.currentSrc||v.src):'',expectedSrc:window.__verifyWallpaperVideoSrc,paused:v?.paused,time:v?.currentTime,beforeTime:window.__verifyWallpaperReturnTime,duration:v?.duration,loop:v?.loop};})()");
        assert.equal(result.videoReturn.sameNode, true, "Returning must retain the direct video node");
        assert.equal(result.videoReturn.src, result.videoReturn.expectedSrc, "Returning must retain the direct video source");
        assert.equal(result.videoReturn.paused, true, "Returning must pause direct playback");
        let elapsed = result.videoReturn.time - result.videoReturn.beforeTime;
        if (elapsed < -0.1 && result.videoReturn.loop && Number.isFinite(result.videoReturn.duration)) elapsed += result.videoReturn.duration;
        assert.ok(elapsed >= -0.1 && elapsed <= 2, "Returning must preserve playback progress (allowing a natural loop at the end)");
      }
      result.videoClosed = true;
      await openLibrary(); await search("A Lonely Dog");
      await click(`[data-wallpaper-id="${scene.id}"] .wp-card-hide`);
      const hidden = await run("window.felt.wallpapers.get()"); assert.equal(hidden.items.find(item => item.id === scene.id).hidden, true);
      await click("#wallpaperRestoreHidden");
      await until(`!!document.querySelector('[data-wallpaper-id="${scene.id}"] .wp-card-select')`, "restored scene card");
      await click(`[data-wallpaper-id="${scene.id}"] .wp-card-select`);
      await until("document.getElementById('wallpaperSurface').dataset.mode==='scene-live' || document.querySelector('.wp-preview-notice')", "native Scene result", 15000);
      const sceneMode = await run("document.getElementById('wallpaperSurface').dataset.mode");
      if (sceneMode !== "scene-live") throw Error("Native Scene not live: " + await run("document.getElementById('wallpaperSurface').textContent"));
      const native = await client.request("state"); assert.equal(native.state?.active, true);
      result.scene = { ...native.state, verifiedByNativeParentAndBounds: true };
      result.galleryPreferences = { favorite: true, hideAndRestore: true };
      fs.writeFileSync(path.join(out, "wallpaper-scene-live.json"), JSON.stringify(result.scene, null, 2));
      console.log("WALLPAPER_SCENE_LIVE " + JSON.stringify({ windowName: result.scene.windowName, parentHwnd: result.scene.parentHwnd }));
      // Allow the parent agent to inspect the actual child HWND with Windows capture.
      await delay(holdMs);
      await click("#sceneryBtn");
      const stopped = await client.request("state"); assert.equal(stopped.state?.active, false);
      result.sceneClosed = true; result.ok = true; await finish();
    } catch (error) {
      result.failureState = await run("(()=>{const v=document.querySelector('#wallpaperSurface video');return{controller:document.getElementById('scenery').__wallpaperController?.getState(),search:document.getElementById('wallpaperSearch')?.value,label:document.querySelector('.wp-current-label')?.textContent,video:v?{src:v.currentSrc,ready:v.readyState,error:v.error?.message,paused:v.paused,time:v.currentTime,width:v.videoWidth,height:v.videoHeight}:null};})()").catch(() => null);
      await capture("wallpaper-ui-failure.png").catch(() => {});
      await finish(error);
    }
  });
});
app.on("quit", () => {
  for (let i = 0; i < protectedFiles.length; i++) {
    try {
      if (originals[i]) fs.writeFileSync(protectedFiles[i], originals[i]);
      else if (fs.existsSync(protectedFiles[i])) fs.unlinkSync(protectedFiles[i]);
      result.cleanup[path.basename(protectedFiles[i])] = true;
    } catch (error) { result.cleanup.error = error.message; result.ok = false; process.exitCode = 1; }
  }
  fs.writeFileSync(path.join(out, "wallpaper-ui.json"), JSON.stringify(result, null, 2));
  console.log((result.ok ? "WALLPAPER_UI_OK " : "WALLPAPER_UI_FAIL ") + JSON.stringify({ ok: result.ok, video: !!result.video, scene: !!result.scene, sceneClosed: !!result.sceneClosed, cleanup: result.cleanup }));
});
process.on("uncaughtException", error => void finish(error));
process.on("unhandledRejection", error => void finish(error));
require("../main.js");
