// Real Electron/main/preload/clipboard and native mouse-event acceptance check.
// All article text below is synthetic and explicitly marked as an acceptance sample.
// Run only after closing the normal board: node scripts/launch.cjs --no-sandbox scripts/verify-news-ui.cjs
const { app, BrowserWindow, clipboard } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");

const root = path.resolve(__dirname, "..");
const out = path.join(root, "verification");
fs.mkdirSync(out, { recursive: true });
const layoutFile = path.join(root, "renderer", "layout.json");
const configFile = path.join(root, "ai-remote.json");
const newsFiles = [path.join(os.homedir(), ".mywidgets", "api-news.json"),
  path.join(root, "renderer", "aiwidgets-fallback", "api-news.json")];
const protectedFiles = [layoutFile, ...newsFiles, configFile];
const originals = new Map(protectedFiles.map(file => [file, fs.existsSync(file) ? fs.readFileSync(file) : null]));
const originalLayout = JSON.parse(originals.get(layoutFile).toString("utf8"));
const result = {
  ok: false,
  electron: process.versions.electron,
  syntheticNews: true,
  realMainPreloadIPC: true,
  remoteSourceConfigChangedByTest: false,
  remoteNetworkVerification: "Actual configured sources are refreshed; no requirement that an external service be reachable.",
  checks: {},
  consoleErrors: [],
  cleanup: {},
};
let contents, clipboardBackup, completed = false, finishing = false, restored = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function saveResult() {
  fs.writeFileSync(path.join(out, "news-ai-ui.json"), JSON.stringify(result, null, 2), "utf8");
}

function restoreFiles() {
  if (restored) return;
  restored = true;
  for (const [file, original] of originals) {
    try {
      const current = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (file === configFile) result.cleanup.startupConfigWriteRestored = !current?.equals(original);
      if (original !== null) {
        if (!current?.equals(original)) fs.writeFileSync(file, original);
        assert.ok(fs.readFileSync(file).equals(original));
      } else if (current !== null) {
        fs.unlinkSync(file);
        assert.equal(fs.existsSync(file), false);
      }
      result.cleanup[file === layoutFile ? "layout" : file === configFile ? "remoteConfig" : file === newsFiles[0] ? "primaryNews" : "fallbackNews"] = true;
    } catch (error) {
      result.cleanup.errors ??= [];
      result.cleanup.errors.push({ target: file === configFile ? "remoteConfig" : path.basename(file), message: error.message });
      result.ok = false;
      process.exitCode = 1;
    }
  }
}

function restoreClipboard() {
  if (!clipboardBackup) return;
  try {
    clipboard.write(clipboardBackup);
    assert.equal(clipboard.readText(), clipboardBackup.text);
    assert.equal(clipboard.readHTML(), clipboardBackup.html);
    assert.equal(clipboard.readRTF(), clipboardBackup.rtf);
    result.cleanup.clipboardCommonFormats = true;
  } catch (error) {
    result.cleanup.clipboardCommonFormats = false;
    result.cleanup.clipboardError = error.message;
    result.ok = false;
    process.exitCode = 1;
  }
  clipboardBackup = null;
}

async function finish(error) {
  if (finishing) return;
  finishing = true;
  clearTimeout(deadline);
  if (error) {
    result.ok = false;
    result.error = error.stack || String(error);
    process.exitCode = 1;
    console.error("NEWS_UI_FAIL " + result.error);
  }
  try {
    if (contents && !contents.isDestroyed()) {
      await contents.executeJavaScript(`clearTimeout(saveTimer); BI.finishEditing(); clearTimeout(saveTimer); LAYOUT=${JSON.stringify(originalLayout)}; void 0;`).catch(() => {});
      await delay(100);
    }
  } finally {
    restoreClipboard();
    app.quit();
  }
}

const deadline = setTimeout(() => { void finish(new Error("News UI check exceeded 110 seconds")); }, 110000);
app.setPath("userData", path.join(out, "news-test-profile"));

app.on("web-contents-created", (_event, created) => {
  if (contents) return;
  contents = created;
  created.on("console-message", (_event, level, message, line, sourceId) => {
    if (level >= 3) result.consoleErrors.push({ message, line, sourceId });
  });
  created.on("render-process-gone", (_event, details) => { void finish(new Error("Renderer terminated: " + JSON.stringify(details))); });
  created.once("did-finish-load", async () => {
    const run = code => created.executeJavaScript(code);
    async function until(code, label, timeout = 6000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const value = await run(code);
        if (value) return value;
        await delay(60);
      }
      throw new Error("Timed out: " + label);
    }
    async function click(selector) {
      const point = await run(`(() => {const e=document.querySelector(${JSON.stringify(selector)}); if(!e) throw Error('Missing click target'); e.scrollIntoView({block:'nearest'}); const r=e.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
      created.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
      created.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
      await delay(90);
    }
    const toast = () => run("document.getElementById('appToast').textContent");
    const newsTitles = () => run("Array.from(document.querySelectorAll('#newsList .nc-title'),e=>e.textContent)");
    try {
      const win = BrowserWindow.fromWebContents(created);
      win?.showInactive(); win?.setFocusable(true); win?.focus(); created.focus();
      await until("typeof LAYOUT !== 'undefined' && document.getElementById('newsCard').classList.contains('item')", "board initialization");
      await run(`(() => {const e=document.getElementById('newsCard');e.style.display=''; e.style.left='42%';e.style.top='30%';e.style.setProperty('--s','1');e.style.zIndex='999';clearTimeout(saveTimer);})()`);
      // Wait for the actual remote poll before taking the compatibility baseline.
      const initialRefresh = await run("window.felt.refreshAIWidgets()");
      const baseline = initialRefresh.widgets;
      result.checks.initialRemoteRefresh = { failed: !!initialRefresh.failed, otherWidgetCount: baseline.filter(w => w.id !== "news").length };
      const latest = Math.max(Date.now(), ...baseline.filter(w => w.id === "news").map(w => Date.parse(w.updated) || 0));
      assert.ok(latest <= Date.now() + 60000, "An existing future-dated briefing prevents a safe short-lived acceptance sample");
      const originalFormats = clipboard.availableFormats();
      result.checks.clipboardBackup = { commonFormatsSaved: ["text", "html", "rtf", "image", "bookmark"], customFormatsNotRecreated: originalFormats.filter(format => !/^(text\/|image\/|HTML Format$|Rich Text Format$|UnicodeText$|Text$|Bitmap$|DIB$|DIBV5$|UniformResourceLocator)/i.test(format)) };
      assert.equal(result.checks.clipboardBackup.customFormatsNotRecreated.length, 0, "Clipboard contains custom formats; stop before changing it so they remain intact");
      const bookmark = clipboard.readBookmark();
      clipboardBackup = { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(), image: clipboard.readImage() };
      if (bookmark.title) clipboardBackup.bookmark = bookmark.title;

      await click("#newsCopyPrompt");
      await until("document.getElementById('appToast').textContent.includes('已复制')", "copy prompt response");
      const prompt = clipboard.readText();
      assert.match(prompt, /id 固定为 news/);
      assert.match(prompt, /不要编造/);
      assert.match(prompt, /summary/);
      result.checks.copyPrompt = { ok: true, includesJsonSchema: true };

      const existingFiles = newsFiles.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
      clipboard.writeText("");
      await click("#newsImport");
      await until("document.getElementById('appToast').textContent.includes('先复制')", "empty clipboard feedback");
      result.checks.emptyClipboard = await toast();
      clipboard.writeText("这是一段验收样例，故意不是 JSON。");
      await click("#newsImport");
      await until("document.getElementById('appToast').textContent.includes('JSON')", "bad JSON feedback");
      result.checks.invalidJson = await toast();
      newsFiles.forEach((file, index) => assert.deepEqual(fs.existsSync(file) ? fs.readFileSync(file) : null, existingFiles[index], "Invalid imports must not write a briefing"));

      const sample = { id: "news", title: "热点资讯", updated: new Date(latest + 1000).toISOString(), items: [
        { title: "验收样例：由你选择的 AI 整理", summary: "验收样例，属于合成资讯。这里验证摘要可以展开，内容不会作为真实新闻发布。", source: "验收样例 · 本地测试", url: "https://example.com/news-ui-acceptance" },
        { title: "验收样例：中文、长标题和纯文本 <b>保留</b>", summary: "验收样例，属于合成资讯。<img src=x onerror=alert(1)> 应只显示为文字。", source: "验收样例 · 纯文本测试" },
        { title: "验收样例：本机保存与页面重载", summary: "验收样例，属于合成资讯。测试完成后会恢复原有简报与布局。", source: "验收样例 · 持久化测试" },
      ] };
      clipboard.writeText("```json\n" + JSON.stringify(sample, null, 2) + "\n```");
      await click("#newsImport");
      await until("document.querySelector('#newsList .nc-title')?.textContent === '验收样例：由你选择的 AI 整理'", "real clipboard import");
      assert.deepEqual(await newsTitles(), sample.items.map(item => item.title));
      assert.equal(await run("document.querySelectorAll('#newsList img,#newsList b,#newsList script').length"), 0, "Article fields must remain plain text");
      const afterImport = await run("window.felt.listAIWidgets()");
      assert.deepEqual(afterImport.filter(w => w.id !== "news"), baseline.filter(w => w.id !== "news"), "Import changed another AI widget");
      const saved = newsFiles.map(file => {
        try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
      }).find(record => record?.items?.[0]?.title === sample.items[0].title);
      assert.ok(saved, "The real main-process file writer did not persist the briefing");
      assert.equal(saved.updated, sample.updated, "Import must preserve a valid AI briefing timestamp");
      result.checks.import = { ok: true, fencedJson: true, nativeMouse: true, titleCount: sample.items.length, pureText: true, otherWidgetsUnchanged: true, actualFileSaved: true, updatedPreserved: true };

      await click("#newsList summary");
      assert.equal(await run("document.querySelector('#newsList details').open"), true, "Native click did not expand the article");
      const detail = await run("document.querySelector('#newsList .nc-detail').textContent");
      assert.ok(detail.includes(sample.items[0].summary) && detail.includes(sample.items[0].source));
      await click("#newsList .nc-copy");
      await until("document.getElementById('appToast').textContent.includes('链接已复制')", "copy link feedback");
      assert.equal(clipboard.readText(), sample.items[0].url);
      result.checks.detailsAndCopy = { expanded: true, summaryAndSource: true, actualClipboardLink: true };

      const reloaded = new Promise(resolve => created.once("did-finish-load", resolve));
      created.reload(); await reloaded;
      await until("document.querySelector('#newsList .nc-title')?.textContent === '验收样例：由你选择的 AI 整理'", "persisted briefing after reload");
      assert.deepEqual(await newsTitles(), sample.items.map(item => item.title));
      result.checks.reloadPersisted = true;
      await run(`(() => {const e=document.getElementById('newsCard');e.style.display=''; e.style.left='42%';e.style.top='25%';e.style.setProperty('--s','1');e.style.zIndex='999';clearTimeout(saveTimer);})()`);
      await click("#newsRefresh");
      await until("!document.getElementById('newsRefresh').disabled", "real source synchronization", 65000);
      assert.deepEqual(await newsTitles(), sample.items.map(item => item.title), "Synchronization replaced a newer valid local briefing");
      result.checks.syncPreservesLocal = { ok: true, message: await toast() };
      await click("#newsList summary");
      await run("document.fonts.ready"); await delay(250);
      const bounds = await run(`(() => {const e=document.getElementById('newsCard'),r=e.getBoundingClientRect(); return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,viewportWidth:innerWidth,viewportHeight:innerHeight};})()`);
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.right <= bounds.viewportWidth && bounds.bottom <= bounds.viewportHeight, "News card is clipped in the acceptance viewport");
      fs.writeFileSync(path.join(out, "news-ai-ui.png"), (await created.capturePage(undefined, { stayAwake: true })).toPNG());
      result.checks.layout = bounds;
      result.ok = true; completed = true;
      await finish();
    } catch (error) { await finish(error); }
  });
});

app.on("quit", () => {
  restoreFiles();
  if (!completed) { result.ok = false; process.exitCode = 1; }
  saveResult();
  console.log((result.ok ? "NEWS_UI_OK " : "NEWS_UI_FAIL ") + JSON.stringify({ ...result.checks, cleanup: result.cleanup }));
});
process.on("uncaughtException", error => { void finish(error); });
process.on("unhandledRejection", error => { void finish(error instanceof Error ? error : new Error(String(error))); });
process.on("exit", () => { restoreFiles(); try { saveResult(); } catch {} });
require("../main.js");
