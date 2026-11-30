// Capture the real board and inspect layout; never manufacture content or a visual pass.
// Run via scripts/launch.cjs after exiting the normal instance. This file does not
// launch an app itself when syntax checked with node --check.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), assert = require("node:assert/strict");
const root = path.resolve(__dirname, ".."), out = path.join(root, "verification");
const tag = process.env.FELT_POLISH_TAG || "after";
assert.ok(["before", "after"].includes(tag), "FELT_POLISH_TAG must be before or after");
const name = "board-polish-" + tag;
const width = Number(process.env.FELT_POLISH_WIDTH || 2560), height = Number(process.env.FELT_POLISH_HEIGHT || 1440);
assert.ok(Number.isInteger(width) && width >= 800 && width <= 7680 && Number.isInteger(height) && height >= 600 && height <= 4320, "Invalid capture viewport");
fs.mkdirSync(out, { recursive: true });
if (tag === "before") assert.equal(fs.existsSync(path.join(out, name + ".png")), false, "The saved before baseline already exists and will not be overwritten");
const protectedFiles = ["renderer/layout.json", "ai-remote.json", "wallpaper-library.json"].map(file => path.join(root, file));
const readBytes = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
const originals = protectedFiles.map(readBytes);
const sha = bytes => bytes === null ? null : crypto.createHash("sha256").update(bytes).digest("hex");
const originalLayout = originals[0] ? JSON.parse(originals[0].toString("utf8")) : { items: {}, added: [], deleted: [] };
const result = {
  ok: false, tag, capturedAt: new Date().toISOString(), electron: process.versions.electron,
  requestedViewport: { width, height }, userDataIsolated: true,
  contentSource: "Existing file-backed layout, photos and card content; no synthetic widgets or rewritten text.",
  localPreferences: "Isolated test userData; localStorage-only preferences are not copied from the normal profile.",
  visualVerdict: "manual-review-required", screenshots: {}, views: {}, consoleErrors: [], cleanup: {},
  caveats: ["Overflow flags are candidates for review, not automatic visual failures.",
    "Scrollable content and intentional ellipsis are identified separately.",
    "Rotated photographs and component overlap are not classified as defects.",
    "Computed colors are recorded; gradients and transparency require screenshot review."],
};
let contents, finishing = false, captured = false, restored = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const profile = path.join(out, "board-polish-profile-" + tag + "-" + process.pid);
app.setPath("userData", profile);
const deadline = setTimeout(() => void finish(Error("Board polish capture exceeded 90 seconds")), 90000);

function restoreProtected() {
  if (restored) return;
  restored = true;
  for (let index = 0; index < protectedFiles.length; index++) {
    const file = protectedFiles[index], original = originals[index], key = path.relative(root, file).replace(/\\/g, "/");
    try {
      const current = readBytes(file), changed = sha(current) !== sha(original);
      if (changed) {
        if (original !== null) fs.writeFileSync(file, original);
        else if (current !== null) fs.unlinkSync(file);
      }
      const after = readBytes(file);
      result.cleanup[key] = { originalSha256: sha(original), changedDuringRun: changed, restoredSha256: sha(after), exactBytesRestored: sha(original) === sha(after) };
      assert.equal(sha(after), sha(original), "Protected configuration was not restored: " + key);
    } catch (error) {
      result.cleanup[key] = { error: error.message, exactBytesRestored: false };
      result.ok = false; process.exitCode = 1;
    }
  }
}
function writeReport() {
  fs.writeFileSync(path.join(out, name + ".json"), JSON.stringify(result, null, 2), "utf8");
}
async function finish(error) {
  if (finishing) return;
  finishing = true; clearTimeout(deadline);
  if (error) { result.error = error.stack || String(error); result.ok = false; process.exitCode = 1; console.error("BOARD_POLISH_CAPTURE_FAIL " + result.error); }
  if (contents && !contents.isDestroyed()) {
    const layoutText = JSON.stringify(JSON.stringify(originalLayout));
    await Promise.race([
      contents.executeJavaScript(`(()=>{if(typeof saveTimer!=='undefined')clearTimeout(saveTimer);if(typeof BI!=='undefined')BI.finishEditing();if(typeof saveTimer!=='undefined')clearTimeout(saveTimer);if(typeof LAYOUT!=='undefined')LAYOUT=JSON.parse(${layoutText});return true;})()`).catch(() => {}),
      delay(2000),
    ]);
  }
  app.quit();
}

// Serializable, read-only DOM inspection. Text and positions are measured as-is.
function inspectPage() {
  const rect = element => { const value = element.getBoundingClientRect(); return { x: value.x, y: value.y, width: value.width, height: value.height, right: value.right, bottom: value.bottom }; };
  const visible = element => {
    const style = getComputedStyle(element), value = element.getBoundingClientRect();
    return !element.hidden && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && value.width > 0 && value.height > 0;
  };
  const describe = element => element.id ? "#" + element.id : element.dataset.id ? '[data-id="' + element.dataset.id + '"]' : element.tagName.toLowerCase() + (element.classList.length ? "." + [...element.classList].join(".") : "");
  const style = element => {
    const value = getComputedStyle(element);
    return Object.fromEntries(["display", "position", "width", "height", "padding", "margin", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "color", "backgroundColor", "backgroundImage", "borderColor", "borderRadius", "boxShadow", "opacity", "overflowX", "overflowY", "textOverflow", "whiteSpace", "transform", "zIndex", "pointerEvents"].map(property => [property, value[property]]));
  };
  const textMetrics = element => {
    const value = getComputedStyle(element), overflowX = element.scrollWidth > element.clientWidth + 1, overflowY = element.scrollHeight > element.clientHeight + 1;
    const scrollable = [value.overflowX, value.overflowY].some(item => item === "auto" || item === "scroll");
    const ellipsis = value.textOverflow === "ellipsis";
    return { target: describe(element), text: element.innerText || element.textContent || "", rect: rect(element),
      scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
      overflowX, overflowY, scrollable, ellipsis,
      clippingCandidate: !scrollable && !ellipsis && ((overflowX && ["hidden", "clip"].includes(value.overflowX)) || (overflowY && ["hidden", "clip"].includes(value.overflowY))),
      fontSize: value.fontSize, lineHeight: value.lineHeight, whiteSpace: value.whiteSpace, overflowStyle: { x: value.overflowX, y: value.overflowY } };
  };
  const components = [...document.querySelectorAll(".item")].filter(visible).map(element => {
    const texts = [element, ...element.querySelectorAll("*")].filter(candidate => visible(candidate) && [...candidate.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
    return { target: describe(element), classes: element.className, rect: rect(element), logical: { left: element.style.left, top: element.style.top, width: element.offsetWidth, height: element.offsetHeight }, style: style(element), texts: texts.slice(0, 200).map(textMetrics) };
  });
  const selectedStyles = {};
  for (const selector of [".widget", ".news-card", "#mp3", ".polaroid", "#editBar", "#widgetLib"]) {
    selectedStyles[selector] = [...document.querySelectorAll(selector)].map(element => ({ target: describe(element), visible: visible(element), rect: rect(element), style: style(element) }));
  }
  const controls = [...document.querySelectorAll("button,input,summary,[contenteditable]")].filter(visible).slice(0, 500).map(element => {
    const backgrounds = []; let parent = element;
    for (let index = 0; parent && index < 5; index++, parent = parent.parentElement) {
      const value = getComputedStyle(parent); backgrounds.push({ target: describe(parent), color: value.backgroundColor, image: value.backgroundImage, opacity: value.opacity });
    }
    return { target: describe(element), label: element.innerText || element.getAttribute("aria-label") || element.title || "", rect: rect(element), disabled: !!element.disabled, style: style(element), backgrounds };
  });
  const link = document.querySelector('link[rel="stylesheet"][href="board-polish.css"]');
  let ruleCount = null; try { if (link?.sheet) ruleCount = link.sheet.cssRules.length; } catch {}
  const library = document.getElementById("widgetLib"), editBar = document.getElementById("editBar"), editToggle = document.getElementById("editToggle");
  return { viewport: { width: innerWidth, height: innerHeight, devicePixelRatio }, bodyClasses: document.body.className,
    panels: {
      library: { hidden: library.hidden, rect: rect(library), role: library.getAttribute("role"), labelledBy: library.getAttribute("aria-labelledby"), title: document.getElementById("widgetLibTitle")?.textContent || "", closeButton: !!document.getElementById("widgetLibClose"), scrollHeight: library.scrollHeight, clientHeight: library.clientHeight },
      editBar: { visible: visible(editBar), rect: rect(editBar), scrollHeight: editBar.scrollHeight, clientHeight: editBar.clientHeight },
      editToggle: { pressed: editToggle.getAttribute("aria-pressed"), label: editToggle.getAttribute("aria-label") },
    },
    stylesheet: { present: !!link, loaded: !!link?.sheet, ruleCount }, selectedStyles, components, controls,
    wallpaper: document.getElementById("scenery")?.__wallpaperController?.getState() || null,
    candidates: components.flatMap(component => component.texts.filter(text => text.clippingCandidate).map(text => ({ component: component.target, ...text }))) };
}

app.on("web-contents-created", (_event, created) => {
  if (contents) return;
  contents = created;
  created.on("console-message", (_event, level, message) => { if (level >= 3) result.consoleErrors.push(message); });
  created.on("render-process-gone", (_event, details) => void finish(Error("Renderer terminated: " + JSON.stringify(details))));
  created.once("did-finish-load", async () => {
    const run = code => created.executeJavaScript(code);
    async function until(code, label, timeout = 12000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await run(code)) return; await delay(70); }
      throw Error("Timed out: " + label);
    }
    async function click(selector) {
      const point = await run(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw Error('Missing capture control');const value=element.getBoundingClientRect();if(!value.width||!value.height)throw Error('Capture control is hidden');return{x:Math.round(value.x+value.width/2),y:Math.round(value.y+value.height/2)};})()`);
      created.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
      created.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 }); await delay(120);
    }
    async function capture(view, suffix, expectedViewport = { width, height }) {
      await run("document.fonts.ready"); await delay(220);
      const metrics = await run("(" + inspectPage.toString() + ")()");
      const filename = name + suffix + ".png", image = await created.capturePage(undefined, { stayAwake: true });
      fs.writeFileSync(path.join(out, filename), image.toPNG());
      result.views[view] = metrics; result.screenshots[view] = { file: filename, pixels: image.getSize() };
      assert.equal(metrics.viewport.width, expectedViewport.width); assert.equal(metrics.viewport.height, expectedViewport.height);
      assert.equal(image.getSize().width, Math.round(expectedViewport.width * metrics.viewport.devicePixelRatio));
      assert.equal(image.getSize().height, Math.round(expectedViewport.height * metrics.viewport.devicePixelRatio));
      if (tag === "after") { assert.equal(metrics.stylesheet.loaded, true, "board-polish.css is not loaded"); assert.ok(metrics.stylesheet.ruleCount > 0, "board-polish.css contains no rules"); }
      assert.equal(metrics.wallpaper?.opened, false, "Board capture unexpectedly activated scenery");
      return metrics;
    }
    function assertPanelFits(panel, viewport, label) {
      const value = panel.rect;
      assert.ok(value.width > 0 && value.height > 0, label + " must be measurable");
      assert.ok(value.x >= -.5 && value.y >= -.5 && value.right <= viewport.width + .5 && value.bottom <= viewport.height + .5, label + " must stay inside the viewport");
    }
    async function escape() {
      created.focus();
      created.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      created.sendInputEvent({ type: "keyUp", keyCode: "Escape" }); await delay(120);
    }
    async function weatherReadiness() {
      const started = Date.now(), end = started + 16000;
      const readWeather = () => run(`(()=>[...document.querySelectorAll('.widget.w-weather')].filter(element=>{const s=getComputedStyle(element),r=element.getBoundingClientRect();return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0;}).map(element=>{const entry=element.querySelector('.wg-weather-place'),description=element.querySelector('.wg-weather-desc');return{target:element.dataset.id||element.id||null,temperature:element.querySelector('.wg-weather-temp')?.textContent||'',description:description?.textContent||'',statusRole:description?.getAttribute('role')||null,entry:{text:entry?.textContent||'',role:entry?.getAttribute('role')||null,tabIndex:entry?.tabIndex??null,title:entry?.getAttribute('title')||'',ariaLabel:entry?.getAttribute('aria-label')||null}};}) )()`);
      let states = await readWeather();
      const loading = list => list.some(item => /获取中|正在定位|定位中|加载中/.test(item.description));
      while (loading(states) && Date.now() < end) { await delay(200); states = await readWeather(); }
      result.weatherReadiness = { waitedMs: Date.now() - started, deadlineMs: 16000, visibleCount: states.length, timedOut: loading(states), states,
        note: "Observed real requests only; timeout is recorded and is not a visual-success verdict. No location or weather data was substituted." };
    }
    try {
      const win = BrowserWindow.fromWebContents(created); assert.ok(win, "Missing board window");
      result.actualUserData = app.getPath("userData");
      assert.equal(path.resolve(result.actualUserData), path.resolve(profile), "Main-process fallback prevented userData isolation");
      result.originalContentBounds = win.getContentBounds();
      win.setContentSize(width, height); win.setFocusable(true); win.showInactive(); win.focus(); created.focus();
      await until("typeof LAYOUT!=='undefined'&&document.querySelectorAll('.item').length>0&&!!document.getElementById('scenery').__wallpaperController", "real board initialization");
      await run("document.fonts.ready"); await delay(800);
      assert.equal(await run("document.body.classList.contains('scenery-open')||document.body.classList.contains('map-open')"), false);
      if (tag === "after") await weatherReadiness();
      const board = await capture("board", "");
      if (tag === "after") assert.equal(board.panels.editToggle.pressed, "false", "The closed edit toggle must report aria-pressed=false");
      await click("#editToggle"); await until("document.body.classList.contains('edit')", "edit mode");
      const edit = await capture("edit", "-edit");
      if (tag === "after") { assert.equal(edit.panels.editToggle.pressed, "true"); assert.ok(edit.panels.editToggle.label, "The edit toggle needs a useful accessible name"); assertPanelFits(edit.panels.editBar, edit.viewport, "Edit tools"); }
      await click('#editBar [data-add="widget"]');
      await until("!document.getElementById('widgetLib').hidden", "component library");
      const library = await capture("library", "-library");
      if (tag === "after") {
        assert.equal(library.panels.library.role, "dialog"); assert.equal(library.panels.library.labelledBy, "widgetLibTitle");
        assert.ok(library.panels.library.title && library.panels.library.closeButton, "The library needs a visible title and close control");
        assertPanelFits(library.panels.library, library.viewport, "Component library");
        await click("#widgetLibClose"); await until("document.getElementById('widgetLib').hidden", "close library button");
        assert.equal(await run("document.body.classList.contains('edit')"), true, "Closing the library must not exit editing");
        await click('#editBar [data-add="widget"]'); await until("!document.getElementById('widgetLib').hidden", "reopen library for Escape");
        await escape(); await until("document.getElementById('widgetLib').hidden", "Escape closes library");
        assert.equal(await run("document.body.classList.contains('edit')"), true, "Library Escape must leave the edit tools usable");
        await click('#editBar [data-add="widget"]'); await until("!document.getElementById('widgetLib').hidden", "reopen library before leaving edit mode");
        await click("#editToggle");
        await until("!document.body.classList.contains('edit')&&document.getElementById('widgetLib').hidden", "leaving edit mode closes library");
        assert.equal(await run("document.getElementById('editToggle').getAttribute('aria-pressed')"), "false");
        result.panelChecks = { closeButton: true, rendererEscape: true, escapeKeepsEditTools: true, leavingEditClosesLibrary: true, editPressedState: true };
        const compact = { width: 1366, height: 768 };
        win.setContentSize(compact.width, compact.height); await delay(300);
        await click("#editToggle"); await until("document.body.classList.contains('edit')", "compact edit mode");
        const compactEdit = await capture("compactEdit", "-edit-1366", compact); assertPanelFits(compactEdit.panels.editBar, compact, "Compact edit tools");
        await click('#editBar [data-add="widget"]'); await until("!document.getElementById('widgetLib').hidden", "compact library");
        const compactLibrary = await capture("compactLibrary", "-library-1366", compact); assertPanelFits(compactLibrary.panels.library, compact, "Compact component library");
        result.panelChecks.compactViewport = compact;
        await click("#widgetLibClose"); await click("#editToggle");
        win.setContentSize(width, height); await delay(200);
      } else { await click('#editBar [data-add="widget"]'); await click("#editToggle"); }
      assert.equal(await run("document.body.classList.contains('edit')"), false);
      captured = true; result.ok = true;
      await finish();
    } catch (error) { await finish(error); }
  });
});
app.on("quit", () => {
  if (!captured) { result.ok = false; process.exitCode = 1; }
  restoreProtected(); writeReport();
  console.log((result.ok ? "BOARD_POLISH_CAPTURE_OK " : "BOARD_POLISH_CAPTURE_FAIL ") + JSON.stringify({ tag, screenshots: result.screenshots, visualVerdict: result.visualVerdict, cleanup: result.cleanup }));
});
process.on("uncaughtException", error => void finish(error));
process.on("unhandledRejection", error => void finish(error instanceof Error ? error : Error(String(error))));
process.on("exit", () => { restoreProtected(); try { writeReport(); } catch {} });
require("../main.js");
