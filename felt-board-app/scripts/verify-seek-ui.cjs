// Real Windows session/main/IPC/native slider. This briefly seeks the user's
// current track and restores its expected position without changing play state.
// A generated, paused WAV is used only for the separate local-audio UI check.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const assert = require("node:assert/strict");
const output = path.join(__dirname, "../verification");
fs.mkdirSync(output, { recursive: true });
app.setPath("userData", path.join(output, "media-test-profile"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let initial = null, initialAt = 0, finished = false;
const commands=[],trace={};
const mediaModule=require("../system-media"),createMedia=mediaModule.createSystemMedia;
mediaModule.createSystemMedia=options=>{
  const media=createMedia(options),seek=media.seek;
  media.seek=async(...args)=>{const command={args,at:Date.now()};commands.push(command);command.result=await seek(...args);command.elapsedMs=Date.now()-command.at;return command.result;};
  return media;
};
const deadline = setTimeout(() => { console.error("SEEK_UI_FAIL overall timeout"); process.exitCode = 1; app.quit(); }, 60000);

app.on("web-contents-created", (event, contents) => {
  contents.once("did-finish-load", async () => {
    const read = () => contents.executeJavaScript(`(async()=>{
      const m=await window.felt.getSystemMedia();const r=LP.seekEl.getBoundingClientRect();
      const p=document.getElementById('mp3').getBoundingClientRect();
      return {sessionId:m?.sessionId,trackKey:m?.trackKey,title:m?.title,playing:m?.playing,positionMs:m?.positionMs,
        durationMs:m?.durationMs,seekAvailable:m?.seekAvailable,seekSource:m?.seekSource,seekBusy:LP.seekBusy,
        active:LP.systemActive,mode:LP.mode,disabled:LP.seekEl.disabled,value:Number(LP.seekEl.value),
        previewMs:LP.seekPreviewMs,pendingMs:LP.seekPendingMs,dragging:!!LP.seekDrag,time:LP.timeEl.textContent,
        slider:{x:r.x,y:r.y,width:r.width,height:r.height},card:{x:p.x,y:p.y}};
    })()`);
    async function until(predicate, description, timeout = 18000) {
      const end = Date.now() + timeout;
      let state;
      while (Date.now() < end) { state = await read(); if (predicate(state)) return state; await delay(100); }
      throw new Error(description + "; state=" + JSON.stringify(state));
    }
    async function dragTo(fraction) {
      const before = await read(), r = before.slider;
      const x = Math.round(r.x + r.width * fraction), y = Math.round(r.y + r.height / 2);
      contents.sendInputEvent({type:"mouseDown",x:Math.round(r.x+r.width*.15),y,button:"left",clickCount:1});
      await delay(80);
      contents.sendInputEvent({type:"mouseMove",x,y,button:"left",modifiers:["leftButtonDown"]});
      const preview = await until(s=>s.dragging&&Math.abs(s.value-fraction*1000)<25,"Slider preview did not follow the pointer",3000);
      assert.ok(preview.dragging && preview.previewMs > 0, "Native range did not enter drag preview: " + JSON.stringify(preview));
      assert.ok(Math.abs(preview.card.x-before.card.x)<1 && Math.abs(preview.card.y-before.card.y)<1, "Seeking dragged the player card");
      const targetMs = preview.previewMs;
      trace.before=before;trace.preview=preview;trace.targetMs=targetMs;
      const commandIndex=commands.length;
      contents.sendInputEvent({type:"mouseUp",x,y,button:"left",clickCount:1});
      let pending = null;
      if(before.active){
        pending = await until(s=>s.seekBusy || commands[commandIndex]?.result?.ok === true, "Pointer release did not start seeking", 3000);
        assert.ok(commands[commandIndex],"Pointer release did not submit a real seek command");
        assert.ok(Math.abs(commands[commandIndex].args[0]-targetMs)<before.durationMs*.002,"Preview and submitted position differ");
        if (pending.seekBusy) {
          assert.equal(pending.pendingMs, commands[commandIndex].args[0], "Pending destination jumped back");
          assert.ok(pending.time.startsWith("定位中"), "Progress did not explain that it was waiting for confirmation");
        }
      }
      return {before,preview,pending,targetMs,commandIndex};
    }
    try {
      const window = BrowserWindow.fromWebContents(contents);
      contents.setBackgroundThrottling(false);
      window?.showInactive();
      window?.setFocusable(true);
      window?.focus();
      contents.focus();
      await contents.executeJavaScript(`window.__seekEvents=[];['pointerdown','pointermove','pointerup','pointercancel','input','change','blur','focus'].forEach(name=>LP.seekEl.addEventListener(name,e=>window.__seekEvents.push({name,at:Date.now(),buttons:e.buttons,value:LP.seekEl.value,dragging:!!LP.seekDrag,preview:LP.seekPreviewMs,target:e.target.id})));window.addEventListener('blur',()=>window.__seekEvents.push({name:'window-blur',at:Date.now()}));void 0;`);
      await contents.executeJavaScript(`if(LP.mode!=='follow') document.getElementById('lpMode').click();void 0;`);
      initial = await until(s=>s.active&&s.seekAvailable&&!s.disabled&&s.positionMs!=null&&s.durationMs>0,"No real seek-capable music session");
      initialAt = Date.now();
      const systemDrag = await dragTo(.55);
      const actual = await until(s=>commands[systemDrag.commandIndex]?.result?.ok===true&&s.trackKey===initial.trackKey&&!s.seekBusy&&Math.abs(s.positionMs-systemDrag.targetMs)<2500,"Real player did not confirm slider seek");
      assert.equal(actual.playing,initial.playing,"Seek changed play/pause state");
      await contents.executeJavaScript("document.fonts.ready");
      await delay(1200);
      const rect = await contents.executeJavaScript(`(()=>{const r=document.getElementById('mp3').getBoundingClientRect();return{x:Math.floor(r.x)-15,y:Math.floor(r.y)-15,width:Math.ceil(r.width)+30,height:Math.ceil(r.height)+30};})()`);
      fs.writeFileSync(path.join(output,"seek-ui.png"),(await contents.capturePage(rect,{stayAwake:true})).toPNG());
      // Restore before the separate local-audio check so the user can listen normally.
      const restoreTarget = Math.min(initial.durationMs-200,initial.positionMs+(initial.playing?Date.now()-initialAt:0));
      const restore = await contents.executeJavaScript(`window.felt.seekSystemMedia(${restoreTarget},${JSON.stringify(initial.sessionId)},${JSON.stringify(initial.trackKey)})`);
      assert.equal(restore.ok,true,"Original position restore was rejected");
      const restored = await until(s=>s.trackKey===initial.trackKey&&Math.abs(s.positionMs-restoreTarget)<2500,"Original playback position was not restored");
      initial = null;

      const sampleRate=8000, seconds=30, pcm=Buffer.alloc(sampleRate*seconds*2), header=Buffer.alloc(44);
      header.write("RIFF");header.writeUInt32LE(pcm.length+36,4);header.write("WAVEfmt ",8);header.writeUInt32LE(16,16);
      header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(sampleRate,24);header.writeUInt32LE(sampleRate*2,28);
      header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write("data",36);header.writeUInt32LE(pcm.length,40);
      const fixture=path.join(output,"seek-paused-fixture.wav");fs.writeFileSync(fixture,Buffer.concat([header,pcm]));
      await contents.executeJavaScript(`(async()=>{LP.mode='local';LP.systemActive=false;LP.systemMedia=null;LP.demo=false;audio.pause();audio.src=${JSON.stringify(pathToFileURL(fixture).href)};audio.load();await new Promise((resolve,reject)=>{audio.onloadedmetadata=resolve;audio.onerror=reject;});updateModeButton();})()`);
      const localDrag = await dragTo(.7);
      await delay(100);
      const local = await contents.executeJavaScript("({position:audio.currentTime,duration:audio.duration,paused:audio.paused,dragging:!!LP.seekDrag})");
      assert.ok(Math.abs(local.position-localDrag.targetMs/1000)<.1,"Local native slider did not seek audio");
      assert.equal(local.paused,true,"Paused local fixture unexpectedly played");
      await contents.executeJavaScript("(async()=>{LP.mode='follow';await acceptSystemSnapshot(await window.felt.getSystemMedia());})()");
      const result={ok:true,electron:process.versions.electron,systemDrag,actual,restoreTarget,restored,local,commands,
        localFixture:"Generated paused 30-second WAV; no user audio files modified"};
      fs.writeFileSync(path.join(output,"seek-ui.json"),JSON.stringify(result,null,2),"utf8");
      console.log("SEEK_UI_OK "+JSON.stringify({title:actual.title,source:actual.seekSource,targetMs:systemDrag.targetMs,actualMs:actual.positionMs,elapsedMs:commands[systemDrag.commandIndex].elapsedMs,pendingFeedbackObserved:systemDrag.pending.seekBusy,restored:true,local:true}));
      finished=true;
    } catch(error) {
      process.exitCode=1;console.error("SEEK_UI_FAIL "+error.stack);
      const events=await contents.executeJavaScript("window.__seekEvents").catch(()=>null);
      fs.writeFileSync(path.join(output,"seek-ui-failure.json"),JSON.stringify({error:error.message,initial,trace,events,commands,focused:contents.isFocused()},null,2));
    }
    finally {
      if(initial&&!contents.isDestroyed()) {
        await until(s=>!s.seekBusy,"Pending seek did not settle before restore",8000).catch(()=>{});
        const current=await read().catch(()=>null);
        if(current?.trackKey===initial.trackKey) {
          const target=Math.min(initial.durationMs-200,initial.positionMs+(initial.playing?Date.now()-initialAt:0));
          await contents.executeJavaScript(`window.felt.seekSystemMedia(${target},${JSON.stringify(initial.sessionId)},${JSON.stringify(initial.trackKey)})`).catch(()=>{});
        }
      }
      clearTimeout(deadline);app.quit();
    }
  });
});
app.on("quit",()=>{if(!finished)process.exitCode=1;});
require("../main.js");
