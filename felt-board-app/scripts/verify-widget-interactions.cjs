// Real main/preload/browser events and layout persistence. Temporary fixtures
// are removed by restoring the exact original layout after the app exits.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=path.join(__dirname,".."),out=path.join(root,"verification"),layoutFile=path.join(root,"renderer/layout.json");
fs.mkdirSync(out,{recursive:true});
const original=fs.readFileSync(layoutFile,"utf8");
fs.writeFileSync(path.join(out,"layout-before-interaction-check.json"),original);
app.setPath("userData",path.join(out,"widget-test-profile"));
let finished=false,contents;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deadline=setTimeout(()=>{console.error("WIDGET_UI_FAIL overall timeout");process.exitCode=1;app.quit();},60000);
app.on("web-contents-created",(event,created)=>{
  contents=created;
  created.once("did-finish-load",async()=>{
    const run=code=>created.executeJavaScript(code);
    const state=id=>run(`(()=>{const e=document.querySelector('[data-id="${id}"]'),r=e.getBoundingClientRect();return{style:{left:e.style.left,top:e.style.top},rect:{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom},saved:JSON.parse(JSON.stringify(LAYOUT.items['${id}']||{}))};})()`);
    async function point(selector){return run(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);}
    async function clickAt(p,count=1){created.sendInputEvent({type:"mouseDown",...p,button:"left",clickCount:count});created.sendInputEvent({type:"mouseUp",...p,button:"left",clickCount:count});await delay(80);}
    async function drag(p,dx,dy){created.sendInputEvent({type:"mouseDown",...p,button:"left",clickCount:1});await delay(35);created.sendInputEvent({type:"mouseMove",x:Math.round(p.x+dx),y:Math.round(p.y+dy),button:"left",modifiers:["leftButtonDown"]});await delay(45);created.sendInputEvent({type:"mouseUp",x:Math.round(p.x+dx),y:Math.round(p.y+dy),button:"left",clickCount:1});await delay(80);}
    const dragDiagnostics={readinessSamples:[]};
    async function stableQuote(){
      const until=Date.now()+5000;let previous=null,stable=0;
      while(Date.now()<until){
        const current=await state("verify-quote");
        dragDiagnostics.readinessSamples.push(current.rect);
        const unchanged=previous&&["x","y","width","height"].every(key=>Math.abs(current.rect[key]-previous.rect[key])<.05);
        stable=unchanged?stable+1:0;previous=current;
        if(stable>=3)return current;
        await delay(60);
      }
      throw Error("Quote geometry did not stabilize before pointer input: "+JSON.stringify(dragDiagnostics.readinessSamples));
    }
    try{
      const win=BrowserWindow.fromWebContents(created);win?.showInactive();win?.setFocusable(true);win?.focus();created.focus();
      await delay(700);
      await run(`(()=>{
        window.__boardPointerEvents=[];['pointerdown','pointermove','pointerup','pointercancel'].forEach(name=>document.addEventListener(name,e=>window.__boardPointerEvents.push({name,buttons:e.buttons,x:e.clientX,y:e.clientY,target:e.target.className}),true));
        localStorage.removeItem('wg-todo-verify-todo');
        LAYOUT.items['verify-quote']={s:1.1};makeWidget('quote','verify-quote',48,35);LAYOUT.added.push({type:'widget',kind:'quote',id:'verify-quote',x:48,y:35});
        makeSticky('原始便签','verify-sticky',48,62,-3);LAYOUT.added.push({type:'sticky',id:'verify-sticky',x:48,y:62});
        makeWidget('todo','verify-todo',60,45);LAYOUT.added.push({type:'widget',kind:'todo',id:'verify-todo',x:60,y:45});
        makePhoto(PLACEHOLDER,'验收照片','verify-photo',32,60,{w:300,rot:12});LAYOUT.added.push({type:'photo',id:'verify-photo',file:PLACEHOLDER,x:32,y:60,rot:12,w:300});
        persist();
      })()`);
      await run("(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return true;})()");
      const before=await stableQuote();dragDiagnostics.before=before;
      assert.ok(Number.isFinite(before.rect.x)&&before.rect.x>0,"Partial layout failed to use a default position");
      let title=await point('[data-id="verify-quote"] .wg-title');
      await drag(title,2,1);
      const small=await state("verify-quote");
      dragDiagnostics.small=small;
      assert.deepEqual(small.saved,before.saved,"A small click/jitter changed saved position");
      title=await point('[data-id="verify-quote"] .wg-title');
      dragDiagnostics.dragStart={point:title,state:await state("verify-quote")};
      await drag(title,75,30);
      const moved=await state("verify-quote");
      dragDiagnostics.moved=moved;
      dragDiagnostics.diff={x:moved.rect.x-before.rect.x,y:moved.rect.y-before.rect.y,expectedX:75,expectedY:30};
      assert.ok(Math.abs(dragDiagnostics.diff.x-75)<2&&Math.abs(dragDiagnostics.diff.y-30)<2,"Native drag did not move by the expected delta: "+JSON.stringify(dragDiagnostics.diff));
      title=await point('[data-id="verify-quote"] .wg-title');
      await drag(title,-title.x+3,-title.y+3);
      const bounded=await state("verify-quote");
      assert.ok(bounded.rect.x>=20&&bounded.rect.y>=20,"Dragged widget escaped the board");

      // Real input enters the unified editor, and an outside pointer commits it.
      await clickAt(await point('[data-id="verify-sticky"] .txt'),2);
      assert.equal(await run("document.querySelector('[data-id=\"verify-sticky\"] .txt').isContentEditable"),true,"Sticky double-click did not edit");
      await run(`(()=>{const e=document.querySelector('[data-id="verify-sticky"] .txt'),r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r);e.focus();})()`);
      created.insertText("外点保存的便签");await delay(60);
      await clickAt({x:1200,y:1200});
      const sticky=await run("({text:LAYOUT.items['verify-sticky'].text,editing:document.querySelector('[data-id=\"verify-sticky\"] .txt').isContentEditable})");
      assert.equal(sticky.text,"外点保存的便签");assert.equal(sticky.editing,false);

      const todoBefore=await state("verify-todo");
      await clickAt(await point('[data-id="verify-todo"] .wg-todo-text'));
      await run(`(()=>{const e=document.querySelector('[data-id="verify-todo"] .wg-todo-text'),r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r);e.focus();})()`);
      created.insertText("编辑后直接勾选");await delay(50);
      await clickAt(await point('[data-id="verify-todo"] .wg-todo-box'));
      const todo=await run(`(()=>{const e=document.querySelector('[data-id="verify-todo"] .wg-todo-item');return{text:e.querySelector('.wg-todo-text').textContent,done:e.classList.contains('done'),editing:e.querySelector('.wg-todo-text').isContentEditable};})()`);
      assert.equal(todo.text,"编辑后直接勾选");assert.equal(todo.done,true,"Blur swallowed the checkbox click");assert.equal(todo.editing,false);
      const todoAfter=await state("verify-todo");assert.ok(Math.abs(todoBefore.rect.x-todoAfter.rect.x)<1,"Editing dragged the todo widget");

      await run("document.querySelector('[data-id=\"verify-quote\"] .del').click()");
      assert.equal(await run("document.querySelector('[data-id=\"verify-quote\"]').style.display"),"none");
      await run("document.getElementById('appToast').querySelector('button').click()");
      assert.equal(await run("document.querySelector('[data-id=\"verify-quote\"]').style.display"),"");
      assert.equal(await run("LAYOUT.items['verify-sticky'].text"),"外点保存的便签","Undo rolled back another widget's edit");
      await run("document.querySelector('#mp3>.del').click()");
      await run("document.querySelector('[data-restore=\"mp3\"]').click()");
      assert.notEqual(await run("document.getElementById('mp3').style.display"),"none","Player restore failed after delete");

      await delay(450);
      const persisted=JSON.parse(fs.readFileSync(layoutFile,"utf8"));
      assert.equal(persisted.items['verify-sticky'].text,"外点保存的便签","Real IPC did not persist the edit");
      const reloadFinished=new Promise(resolve=>created.once("did-finish-load",resolve));created.reload();await reloadFinished;await delay(700);
      const reloaded=await state("verify-quote"),stickyReload=await run("document.querySelector('[data-id=\"verify-sticky\"] .txt').textContent");
      assert.equal(stickyReload,"外点保存的便签");
      assert.ok(Math.abs(reloaded.rect.x-bounded.rect.x)<2&&Math.abs(reloaded.rect.y-bounded.rect.y)<2,"Saved transformed position drifted after reload");
      assert.equal(await run("document.querySelector('[data-id=\"verify-photo\"]').offsetWidth"),300,"Photo width changed after reload");
      await run("document.fonts.ready");await delay(1200);
      fs.writeFileSync(path.join(out,"widget-interactions.png"),(await created.capturePage(undefined,{stayAwake:true})).toPNG());
      const result={ok:true,electron:process.versions.electron,smallClickPreserved:true,nativeDrag:{before,moved,bounded,reloaded},sticky,todo,deleteUndo:true,playerRestore:true,photoWidthAfterReload:300,realLayoutPersistence:true,originalLayoutRestoredOnExit:true};
      fs.writeFileSync(path.join(out,"widget-interactions.json"),JSON.stringify(result,null,2),"utf8");
      console.log("WIDGET_UI_OK "+JSON.stringify({drag:true,bounds:true,editSave:true,todoClick:true,undo:true,reload:true,photoWidth:300}));finished=true;
    }catch(error){process.exitCode=1;console.error("WIDGET_UI_FAIL "+error.stack);fs.writeFileSync(path.join(out,"widget-ui-failure.json"),JSON.stringify({error:error.message,drag:dragDiagnostics,state:await state("verify-quote").catch(()=>null),events:await run("window.__boardPointerEvents").catch(()=>null)},null,2));}
    finally{
      if(!created.isDestroyed())await run(`clearTimeout(saveTimer);BI.finishEditing();LAYOUT=${original};void 0;`).catch(()=>{});
      clearTimeout(deadline);app.quit();
    }
  });
});
app.on("quit",()=>{fs.writeFileSync(layoutFile,original,"utf8");if(!finished)process.exitCode=1;});
require("../main.js");
