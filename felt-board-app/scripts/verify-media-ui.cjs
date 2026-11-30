// Electron 端到端检查：真实 main/preload/HTML + Windows 会话，不替换 IPC handler。
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.join(__dirname, "..");
const output = path.join(root, "verification");
fs.mkdirSync(output, { recursive: true });
app.setPath("userData", path.join(output, "media-test-profile"));
let finished = false;
const deadline = setTimeout(() => {
  console.error("MEDIA_UI_FAIL: timed out");
  process.exitCode = 1;
  app.quit();
}, 60000);

app.on("web-contents-created", (event, contents) => {
  const errors = [];
  contents.on("preload-error", (event, preloadPath, error) => errors.push(error.message));
  contents.on("console-message", (event, level, message) => {
    if (level >= 3 && !/Failed to load resource/.test(message)) errors.push(message);
  });
  contents.once("did-finish-load", async () => {
    try {
      const window = BrowserWindow.fromWebContents(contents);
      if (window) window.showInactive();
      let state;
      for (let i = 0; i < 45; i++) {
        state = await contents.executeJavaScript(`(async () => {
          const media = await window.felt.getSystemMedia();
          return { media: media && { appName: media.appName, title: media.title, artist: media.artist, playing: media.playing },
            active: LP.systemActive, mode: LP.mode, title: document.getElementById('msTitle').textContent,
            meta: document.getElementById('msMeta').textContent, time: document.getElementById('msTime').textContent,
            controlsDisabled: ['lpPrev','lpPlay','lpNext'].every(id => document.getElementById(id).disabled),
            controlsMatchCapabilities: [['lpPrev','canSkipPrevious'],['lpPlay',LP.playing?'canPause':'canPlay'],['lpNext','canSkipNext']].every(([id,key]) => document.getElementById(id).disabled === !(media?.controlAvailable && media?.controls?.[key])) };
        })()`);
        if (state.media && state.active && state.title === state.media.title) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      assert.ok(state.media, "No live Windows media session to verify");
      assert.equal(state.active, true);
      assert.equal(state.title, state.media.title);
      assert.equal(state.controlsMatchCapabilities, true);
      const fullUntil = Date.now() + 35000;
      let complete;
      do {
        complete = await contents.executeJavaScript(`(async () => {
          const m=await window.felt.getSystemMedia();
          return m && {title:m.title,cover:!!m.thumbnail,position:m.positionMs,duration:m.durationMs,lyricStatus:m.lyricStatus,lines:LP.lines.length};
        })()`);
        if (complete?.cover && complete.position != null && complete.duration > 0 && complete.lyricStatus !== 'loading') break;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while(Date.now() < fullUntil);
      assert.ok(complete?.cover, "No real cover");
      assert.ok(complete.position != null && complete.duration > 0, "No verified playback position/duration");
      assert.ok(complete.lines > 0 || ['instrumental','plain'].includes(complete.lyricStatus), "No lyrics or explicit instrumental result");
      // 等待字体、布局和 Chromium 绘制，不能把 did-finish-load 当成截图完成。
      await contents.executeJavaScript("document.fonts.ready");
      await new Promise(resolve => setTimeout(resolve, 1200));
      state = await contents.executeJavaScript(`(async () => {
        const media = await window.felt.getSystemMedia();
        return { media: media && { appName: media.appName, title: media.title, artist: media.artist, playing: media.playing, positionMs:media.positionMs, durationMs:media.durationMs,
            cover:!!media.thumbnail,lyricStatus:media.lyricStatus,lyricSource:media.lyricSource,timelineSource:media.timelineSource,songId:media.songId,
            sessionId:media.sessionId,controls:media.controls,controlAvailable:media.controlAvailable },
          active: LP.systemActive, mode: LP.mode, title: document.getElementById('msTitle').textContent,
          meta: document.getElementById('msMeta').textContent, time: document.getElementById('msTime').textContent,
          timedLines: LP.lines.length, activeLineIndex: LP.cur, coverLoaded:document.getElementById('msCover').naturalWidth>0,
          controlsDisabled: ['lpPrev','lpPlay','lpNext'].every(id => document.getElementById(id).disabled) };
      })()`);
      assert.equal(state.title, state.media.title);
      assert.equal(state.coverLoaded, true);
      if (state.media.positionMs == null) assert.ok(state.time.startsWith("--:--"));
      const fullPicture = await contents.capturePage(undefined, { stayAwake: true });
      assert.ok(!fullPicture.isEmpty(), "Chromium has not produced a capturable frame");
      fs.writeFileSync(path.join(output, "system-media-full.png"), fullPicture.toPNG());
      const rect = await contents.executeJavaScript(`(() => { const r=document.getElementById('mp3').getBoundingClientRect(); return {x:Math.max(0,Math.floor(r.x)-15),y:Math.max(0,Math.floor(r.y)-15),width:Math.ceil(r.width)+30,height:Math.ceil(r.height)+30}; })()`);
      const picture = await contents.capturePage(rect, { stayAwake: true });
      assert.ok(!picture.isEmpty(), "Empty player screenshot");
      fs.writeFileSync(path.join(output, "system-media-ui.png"), picture.toPNG());
      const lyricLayout = await contents.executeJavaScript(`(() => {
        const v=document.querySelector('.lp-window').getBoundingClientRect();
        const header=document.querySelector('.ms-top').getBoundingClientRect();
        const line=document.querySelector('#lpList li.on')?.getBoundingClientRect();
        const p=document.getElementById('mp3').getBoundingClientRect();
        return {viewport:{top:v.top,bottom:v.bottom,height:v.height},headerBottom:header.bottom,
          active:line&&{top:line.top,bottom:line.bottom,height:line.height},card:{left:p.left,right:p.right,bottom:p.bottom},width:innerWidth,height:innerHeight};
      })()`);
      assert.ok(lyricLayout.headerBottom <= lyricLayout.viewport.top, "Lyrics overlap the header");
      if (lyricLayout.active) {
        assert.ok(lyricLayout.active.top >= lyricLayout.viewport.top - 1, "Active lyric is covered at top");
        assert.ok(lyricLayout.active.bottom <= lyricLayout.viewport.bottom + 1, "Active lyric is covered at bottom");
      }
      assert.ok(lyricLayout.card.right <= lyricLayout.width && lyricLayout.card.bottom <= lyricLayout.height, "Player exceeds the viewport");
      // 合成文本仅作 UI 长句压力检查，不替代前面的真实歌曲/歌词测试。
      // The native reader can publish on every sampling tick. Temporarily
      // detach that subscription so a real update cannot replace the fixture.
      await contents.executeJavaScript("LP.systemUnsubscribe?.();LP.systemUnsubscribe=null;void 0;");
      const longLineLayout = await contents.executeJavaScript(`(async () => {
        const media=await window.felt.getSystemMedia();
        await showSystemMedia({...media,positionMs:1500,updatedAt:Date.now(),playing:false,
          lyrics:'[00:00.00]短句测试\\n[00:01.00]这是一段用于检查歌词自动换行与居中显示的测试文字，长句应该完整留在歌词窗口内而不会被歌曲信息或底部进度遮挡。\\n[00:10.00]下一句测试',lyricStatus:'synced'});
        syncScroll();
        await new Promise(resolve=>setTimeout(resolve,450));
        const v=document.querySelector('.lp-window').getBoundingClientRect();
        const l=document.querySelector('#lpList li.on').getBoundingClientRect();
        return {top:l.top,bottom:l.bottom,height:l.height,viewportTop:v.top,viewportBottom:v.bottom,viewportHeight:v.height};
      })()`);
      assert.ok(longLineLayout.top >= longLineLayout.viewportTop - 1 && longLineLayout.bottom <= longLineLayout.viewportBottom + 1, "Wrapped long lyric is clipped");
      fs.writeFileSync(path.join(output,"system-media-longline.png"),(await contents.capturePage(rect,{stayAwake:true})).toPNG());
      await contents.executeJavaScript("LP.systemUnsubscribe=window.felt.onSystemMedia(acceptSystemSnapshot);void 0;");
      await contents.executeJavaScript("window.felt.getSystemMedia().then(showSystemMedia)");
      await contents.executeJavaScript("document.getElementById('lpMode').click()");
      await new Promise(resolve => setTimeout(resolve, 150));
      const local = await contents.executeJavaScript("({mode:LP.mode,active:LP.systemActive,playEnabled:!document.getElementById('lpPlay').disabled})");
      assert.equal(local.mode, "local");
      assert.equal(local.active, false);
      assert.equal(local.playEnabled, true);
      await contents.executeJavaScript("document.getElementById('lpMode').click()");
      await new Promise(resolve => setTimeout(resolve, 150));
      const follow = await contents.executeJavaScript("({mode:LP.mode,active:LP.systemActive})");
      assert.equal(follow.mode, "follow");
      assert.equal(follow.active, true);
      assert.deepEqual(errors, []);
      const result = { ok: true, electron: process.versions.electron, node: process.versions.node, state, lyricLayout, longLineLayout, local, follow, errors };
      fs.writeFileSync(path.join(output, "system-media-ui.json"), JSON.stringify(result, null, 2), "utf8");
      console.log("MEDIA_UI_OK " + JSON.stringify(result));
    } catch (error) {
      process.exitCode = 1;
      console.error("MEDIA_UI_FAIL " + error.stack);
    } finally {
      finished = true;
      clearTimeout(deadline);
      app.quit();
    }
  });
});
app.on("quit", () => { if (!finished) process.exitCode = 1; });
require("../main.js");
