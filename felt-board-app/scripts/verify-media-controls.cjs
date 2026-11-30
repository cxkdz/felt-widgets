// Real Windows control verification: clicks the actual renderer buttons and waits
// for SMTC snapshots. This changes playback; run only for an authorized controls task.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const output = path.join(__dirname, "../verification");
fs.mkdirSync(output, { recursive: true });
app.setPath("userData", path.join(output, "media-test-profile"));
let initial = null;
let contents = null;
let completed = false;
const steps = [];
const verifyArtwork = process.argv.includes("--artwork");
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const deadline = setTimeout(() => { console.error("MEDIA_CONTROL_FAIL timeout"); process.exitCode = 1; app.quit(); }, 60000);

async function read() {
  return contents.executeJavaScript(`(async () => {
    const m=await window.felt.getSystemMedia();
    return {sessionId:m?.sessionId,title:m?.title,playing:m?.playing,controls:m?.controls,
      available:m?.controlAvailable,active:LP.systemActive,busy:LP.systemControlBusy,
      localMode:LP.mode,iconPlay:document.getElementById('icPlay').style.display,
      pauseEnabled:!document.getElementById('lpPlay').disabled,nextEnabled:!document.getElementById('lpNext').disabled,
      previousEnabled:!document.getElementById('lpPrev').disabled,time:document.getElementById('msTime').textContent};
  })()`);
}

async function inspectArtwork() {
  const state = await contents.executeJavaScript(`(async () => {
    const m=await window.felt.getSystemMedia(),image=document.getElementById('msCover');
    return {title:m?.title,songId:m?.songId,thumbnailSongId:m?.thumbnailSongId,artworkSource:m?.artworkSource,
      hasCover:!!m?.thumbnail,visible:image.style.display!=='none',loaded:image.complete&&image.naturalWidth>0,
      matchesSnapshot:!!m?.thumbnail&&image.getAttribute('src')===m.thumbnail};
  })()`);
  return state;
}

async function waitForArtwork() {
  const end = Date.now() + 18000;
  while (Date.now() < end) {
    const art = await inspectArtwork();
    if (art.songId && art.thumbnailSongId === art.songId && art.artworkSource === "netease" && art.visible && art.loaded && art.matchesSnapshot) return art;
    await delay(100);
  }
  throw new Error("Artwork identity was not confirmed: " + JSON.stringify(await inspectArtwork()));
}

async function until(predicate, description, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const state = await read();
    if (predicate(state)) return state;
    await delay(100);
  }
  throw new Error(description + "; state=" + JSON.stringify(await read()));
}

async function click(id, predicate, description) {
  const before = await read();
  assert.equal(before.sessionId, initial.sessionId, "The followed player changed");
  const accepted = await contents.executeJavaScript(`(() => {
    const button=document.getElementById(${JSON.stringify(id)});
    if(button.disabled) return {enabled:false};
    button.click();
    return {enabled:true,busy:LP.systemControlBusy,locked:['lpPrev','lpPlay','lpNext'].every(id=>document.getElementById(id).disabled)};
  })()`);
  assert.equal(accepted.enabled, true, description + " button disabled");
  assert.equal(accepted.busy, true, "Command did not enter pending state");
  assert.equal(accepted.locked, true, "Pending command did not lock buttons");
  const after = await until(state => state.sessionId === initial.sessionId && !state.busy && predicate(state), description);
  steps.push({ action: description, before: { title: before.title, playing: before.playing }, after });
  return after;
}

app.on("web-contents-created", (event, created) => {
  contents = created;
  created.once("did-finish-load", async () => {
    try {
      BrowserWindow.fromWebContents(created)?.showInactive();
      initial = await until(state => state.active && state.available && state.pauseEnabled && state.nextEnabled && state.previousEnabled, "Control-capable player not ready");
      const artworkChecks = [];
      if (verifyArtwork) {
        await created.executeJavaScript(`(() => {
          window.__artworkAudit={frames:0,violations:[]};
          function check(){
            const audit=window.__artworkAudit,m=LP.systemMedia,image=document.getElementById('msCover');
            audit.frames++;
            if(LP.systemActive&&image.style.display!=='none'&&image.getAttribute('src')!==m?.thumbnail&&audit.violations.length<5) audit.violations.push({title:m?.title,reason:'visible image differs from current media snapshot'});
            requestAnimationFrame(check);
          }
          requestAnimationFrame(check);
        })()`);
        artworkChecks.push(await waitForArtwork());
      }
      // Verify both directions of play/pause while returning to the initial state.
      await click("lpPlay", state => state.playing !== initial.playing && state.pauseEnabled, initial.playing ? "pause" : "play");
      await click("lpPlay", state => state.playing === initial.playing && state.pauseEnabled, initial.playing ? "play" : "pause");
      const next = await click("lpNext", state => state.title !== initial.title && state.previousEnabled, "next");
      if (verifyArtwork) artworkChecks.push(await waitForArtwork());
      await click("lpPrev", state => state.title !== next.title, "previous");
      if (verifyArtwork) artworkChecks.push(await waitForArtwork());
      const final = await read();
      const image = await created.capturePage(undefined, { stayAwake: true });
      if (!image.isEmpty()) fs.writeFileSync(path.join(output, "system-media-controls-full.png"), image.toPNG());
      const artworkAudit = verifyArtwork ? await created.executeJavaScript("window.__artworkAudit") : null;
      if (artworkAudit) assert.deepEqual(artworkAudit.violations, []);
      const result = { ok: true, electron: process.versions.electron, initial, steps, final, artworkChecks, artworkAudit };
      fs.writeFileSync(path.join(output, "system-media-controls.json"), JSON.stringify(result, null, 2), "utf8");
      if (verifyArtwork) fs.writeFileSync(path.join(output, "system-media-artwork.json"), JSON.stringify(result, null, 2), "utf8");
      console.log("MEDIA_CONTROL_OK " + JSON.stringify(result));
      completed = true;
    } catch (error) {
      process.exitCode = 1;
      console.error("MEDIA_CONTROL_FAIL " + error.stack);
    } finally {
      // Preserve whether the user was playing or paused before this verification.
      if (initial && !created.isDestroyed()) {
        const final = await read().catch(() => null);
        if (final?.sessionId === initial.sessionId && final.playing !== initial.playing) {
          await created.executeJavaScript(`window.felt.controlSystemMedia(${JSON.stringify(initial.playing ? "play" : "pause")},${JSON.stringify(initial.sessionId)})`).catch(() => {});
          await delay(500);
        }
      }
      clearTimeout(deadline);
      app.quit();
    }
  });
});
app.on("quit", () => { if (!completed) process.exitCode = 1; });
require("../main.js");
