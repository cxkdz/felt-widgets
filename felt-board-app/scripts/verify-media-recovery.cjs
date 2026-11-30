// Real main/preload/renderer + live Windows session. Only the catalogue fetch
// is deliberately failed during the outage step; playback is never controlled.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const output = path.join(__dirname, "../verification");
fs.mkdirSync(output, { recursive: true });
app.setPath("userData", path.join(output, "media-test-profile"));

let offline = false, rejectedRequests = 0, completed = false;
const catalogue = require("../media-library");
const createLibrary = catalogue.createMediaLibrary;
catalogue.createMediaLibrary = options => createLibrary({ ...options, fetch: (...args) => {
  if (offline) { rejectedRequests++; return Promise.reject(new Error("Injected catalogue outage for recovery verification")); }
  return options.fetch(...args);
} });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = setTimeout(() => {
  console.error("MEDIA_RECOVERY_FAIL overall timeout");
  process.exitCode = 1;
  app.quit();
}, 90000);

app.on("web-contents-created", (event, contents) => {
  const sent = [], consoleErrors = [];
  const send = contents.send.bind(contents);
  contents.send = (channel, ...args) => {
    if (channel === "system-media-changed") {
      const m = args[0];
      sent.push({at:Date.now(),state:m?.lookupState,track:m?.trackKey,revision:args[1]});
    }
    return send(channel, ...args);
  };
  contents.on("console-message", (event, level, message) => { if (level >= 3) consoleErrors.push(message); });
  contents.once("did-finish-load", async () => {
    const errors = [];
    contents.on("preload-error", (event, file, error) => errors.push(error.message));
    const read = () => contents.executeJavaScript(`(async () => {
      const m=await window.felt.getSystemMedia(),button=document.getElementById('lpRetry');
      const cover=document.getElementById('msCover');
      return {sessionId:m?.sessionId,trackKey:m?.trackKey,title:m?.title,songId:m?.songId,
        lookupState:m?.lookupState,lyricStatus:m?.lyricStatus,canRetry:m?.canRetry,retryAfterMs:m?.retryAfterMs,
        cover:!!m?.thumbnail,coverLoaded:cover.style.display!=='none'&&cover.complete&&cover.naturalWidth>0,
        durationMs:m?.durationMs,positionMs:m?.positionMs,lines:LP.lines.length,
        active:LP.systemActive,mode:LP.mode,retryVisible:!button.hidden,retryDisabled:button.disabled,
        rendererLookup:LP.systemMedia?.lookupState,rendererRetryable:LP.systemMedia?.canRetry,retryBusy:LP.systemRetryBusy,
        stateToken:LP.stateToken,
        revision:m?.revision,rendererRevision:LP.systemRevision,
        retryLabel:button.textContent,placeholder:document.querySelector('#lpList .lp-empty')?.textContent||null};
    })()`);
    async function until(predicate, description, timeout = 30000) {
      const end = Date.now() + timeout;
      let state;
      while (Date.now() < end) {
        state = await read();
        if (predicate(state)) return state;
        await delay(100);
      }
      throw new Error(description + "; state=" + JSON.stringify(state));
    }
    try {
      BrowserWindow.fromWebContents(contents)?.showInactive();
      await contents.executeJavaScript(`
        window.__recoveryEvents=[];
        window.felt.onSystemMedia((m,revision)=>window.__recoveryEvents.push({kind:'receive',at:Date.now(),state:m?.lookupState,track:m?.trackKey,revision}));
        const originalShow=showSystemMedia;
        showSystemMedia=async function(m){window.__recoveryEvents.push({kind:'show',at:Date.now(),state:m?.lookupState,track:m?.trackKey,revision:m?.revision,mode:LP.mode});return originalShow(m);};
        void 0;
      `);
      await contents.executeJavaScript(`if(LP.mode!=='follow') document.getElementById('lpMode').click()`);
      const initial = await until(s => s.active && s.lookupState === "ready" && s.coverLoaded && s.durationMs > 0 && s.lines > 0,
        "Live catalogue data did not load", 40000);
      offline = true;
      const started = await contents.executeJavaScript(`(async () => {
        const m=await window.felt.getSystemMedia();
        return window.felt.retrySystemMedia(m.sessionId,m.trackKey);
      })()`);
      assert.equal(started.ok, true);
      const failed = await until(s => s.lookupState === "error" && s.retryVisible && !s.retryDisabled,
        "Injected outage did not expose retry", 5000);
      assert.ok(rejectedRequests > 0, "Failure must reach the real resolver");
      assert.equal(failed.trackKey, initial.trackKey, "Live track changed during verification");
      assert.ok(failed.coverLoaded && failed.durationMs > 0 && failed.lines > 0, "Outage erased valid data");
      assert.ok(failed.retryAfterMs > 0, "Automatic retry was not scheduled");
      await contents.executeJavaScript("document.fonts.ready");
      // Native image data can be decoded before Chromium has composited the
      // initially inactive window. Allow its first full frame before capture.
      await delay(1200);
      const rect = await contents.executeJavaScript(`(() => { const r=document.getElementById('mp3').getBoundingClientRect();
        return {x:Math.max(0,Math.floor(r.x)-15),y:Math.max(0,Math.floor(r.y)-15),width:Math.ceil(r.width)+30,height:Math.ceil(r.height)+30}; })()`);
      fs.writeFileSync(path.join(output,"system-media-recovery-error.png"),(await contents.capturePage(rect,{stayAwake:true})).toPNG());

      offline = false;
      const click = await contents.executeJavaScript(`(() => {
        const b=document.getElementById('lpRetry');b.click();
        return {disabled:b.disabled,label:b.textContent};
      })()`);
      assert.equal(click.disabled, true, "Retry did not lock immediately");
      assert.equal(click.label, "重试中…");
      const recovered = await until(s => s.lookupState === "ready" && !s.canRetry && !s.retryVisible && s.coverLoaded && s.lines > 0,
        "Retry did not recover through the live catalogue");
      assert.equal(recovered.trackKey, initial.trackKey);
      assert.equal(recovered.rendererRevision, recovered.revision);

      // Explicitly synthetic UI-only state: verify the empty/error prompt and
      // button layout without substituting for the real recovery checks above.
      const errorLayout = await contents.executeJavaScript(`(async () => {
        const m=await window.felt.getSystemMedia();
        await showSystemMedia({...m,lyrics:null,plainLyrics:null,thumbnail:null,positionMs:null,durationMs:null,
          lyricStatus:'error',lookupState:'error',canRetry:true,retryAfterMs:3000});
        const b=document.getElementById('lpRetry').getBoundingClientRect(),t=document.getElementById('msTime').getBoundingClientRect();
        const screen=document.querySelector('.mp3-screen').getBoundingClientRect();
        return {text:document.querySelector('#lpList .lp-empty')?.textContent,
          visible:!document.getElementById('lpRetry').hidden,buttonRight:b.right,screenRight:screen.right,buttonLeft:b.left,timeRight:t.right};
      })()`);
      assert.equal(errorLayout.text, "网络暂不可用，稍后自动重试");
      assert.ok(errorLayout.visible && errorLayout.buttonLeft >= errorLayout.timeRight && errorLayout.buttonRight <= errorLayout.screenRight);
      await delay(250);
      fs.writeFileSync(path.join(output,"system-media-recovery-empty.png"),(await contents.capturePage(rect,{stayAwake:true})).toPNG());
      await contents.executeJavaScript("window.felt.getSystemMedia().then(showSystemMedia)");
      assert.deepEqual(errors, []);
      const received = await contents.executeJavaScript("window.__recoveryEvents");
      const applied = received.filter(event => event.kind === "show" && Number.isSafeInteger(event.revision));
      for (let index = 1; index < applied.length; index++) {
        assert.ok(applied[index].revision >= applied[index - 1].revision, "An older push overwrote a newer state");
      }
      let latestReceived = 0, outOfOrderReceived = 0;
      for (const event of received.filter(event => event.kind === "receive")) {
        if (event.revision < latestReceived) outOfOrderReceived++;
        latestReceived = Math.max(latestReceived, event.revision);
      }
      const result = {ok:true,electron:process.versions.electron,initial,failed,click,recovered,rejectedRequests,
        outage:"Catalogue fetch failure injected; Windows sessions and all IPC handlers are real",
        errorLayout:{...errorLayout,synthetic:true},outOfOrderReceived,appliedRevisionsNeverDecrease:true,sent,received,errors};
      fs.writeFileSync(path.join(output,"system-media-recovery.json"),JSON.stringify(result,null,2),"utf8");
      console.log("MEDIA_RECOVERY_OK " + JSON.stringify({ok:true,electron:result.electron,title:recovered.title,
        failedState:failed.lookupState,recoveredState:recovered.lookupState,rejectedRequests,outOfOrderReceived}));
      completed = true;
    } catch (error) {
      process.exitCode = 1;
      console.error("MEDIA_RECOVERY_FAIL " + error.stack);
      const received = await contents.executeJavaScript("window.__recoveryEvents").catch(() => null);
      fs.writeFileSync(path.join(output,"system-media-recovery-failure.json"),JSON.stringify({error:error.message,sent,received,consoleErrors},null,2),"utf8");
    } finally {
      offline = false;
      clearTimeout(deadline);
      app.quit();
    }
  });
});
app.on("quit", () => { if (!completed) process.exitCode = 1; });
require("../main.js");
