// Real main/preload/IPC/native-click check; only the warning stage injects data.
// The GitHub source, clipboard and local widget files are never edited.
const { app, BrowserWindow, net } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const root = path.resolve(__dirname, ".."), out = path.join(root, "verification");
fs.mkdirSync(out, { recursive: true });
const files = [path.join(root, "renderer/layout.json"), path.join(root, "ai-remote.json")];
const originals = files.map(file => fs.readFileSync(file));
const config = JSON.parse(originals[1].toString("utf8"));
const source = config.urls?.find(url => new URL(url).hostname === "raw.githubusercontent.com") || config.urls?.[0];
assert.ok(source, "No configured remote source");
const sourceUrl = new URL(source).href, host = new URL(sourceUrl).hostname;
const originalFetch = net.fetch;
const result = { ok: false, electron: process.versions.electron, sourceHost: host,
  githubEdited: false, clipboardUsed: false, localWidgetFilesEdited: false, consoleErrors: [], cleanup: {} };
let contents, injection = null, finishing = false, restored = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function restore() {
  net.fetch = originalFetch; injection = null;
  if (restored) return;
  restored = true;
  files.forEach((file, index) => {
    try {
      if (!fs.readFileSync(file).equals(originals[index])) fs.writeFileSync(file, originals[index]);
      result.cleanup[index ? "remoteConfig" : "layout"] = fs.readFileSync(file).equals(originals[index]);
    } catch (error) { result.cleanup.error = error.message; result.ok = false; process.exitCode = 1; }
  });
  result.cleanup.netFetch = net.fetch === originalFetch;
}
function save(name) { fs.writeFileSync(path.join(out, name), JSON.stringify(result, null, 2)); }
async function finish(error) {
  if (finishing) return;
  finishing = true; clearTimeout(deadline); net.fetch = originalFetch; injection = null;
  if (error) { result.ok = false; result.error = error.stack || String(error); process.exitCode = 1; console.error("NEWS_SYNC_FAIL " + result.error); }
  if (contents && !contents.isDestroyed()) {
    await contents.executeJavaScript(`clearTimeout(saveTimer);BI.finishEditing();clearTimeout(saveTimer);LAYOUT=${originals[0].toString("utf8")};void 0;`).catch(() => {});
  }
  app.quit();
}
const deadline = setTimeout(() => { void finish(new Error("News sync acceptance exceeded 110 seconds")); }, 110000);
app.setPath("userData", path.join(out, "news-sync-test-profile"));
net.fetch = async function(input, options) {
  const url = typeof input === "string" ? input : input?.url || String(input);
  if (injection && !injection.used && url === sourceUrl) {
    injection.used = true;
    return new Response(JSON.stringify(injection.body), { status: 200, headers: { "content-type": "application/json" } });
  }
  return originalFetch.call(net, input, options);
};
app.on("web-contents-created", (_event, created) => {
  if (contents) return;
  contents = created;
  created.on("console-message", (_event, level, message, line, sourceId) => {
    if (level >= 3) result.consoleErrors.push({ message, line, sourceId });
  });
  created.once("did-finish-load", async () => {
    const run = code => created.executeJavaScript(code);
    async function until(code, label, timeout = 35000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { const value = await run(code); if (value) return value; await delay(60); }
      throw Error("Timed out: " + label);
    }
    async function sync() {
      await run("document.getElementById('appToast').textContent='';void 0");
      const point = await run(`(() => {const e=document.getElementById('newsRefresh'),r=e.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
      created.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
      created.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
      await until("!document.getElementById('newsRefresh').disabled && document.getElementById('appToast').textContent", "native sync response");
      await delay(400);
      return run(`(async()=>({titles:Array.from(document.querySelectorAll('#newsList .nc-title'),e=>e.textContent),status:document.getElementById('newsStatus').textContent,toast:document.getElementById('appToast').textContent,news:(await window.felt.listAIWidgets()).find(w=>w.id==='news')}))()`);
    }
    async function screenshot(name) {
      await run("document.fonts.ready");
      await delay(550);
      const bounds = await run(`(()=>{const r=document.getElementById('newsCard').getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};})()`);
      result.screenshots ??= {};
      result.screenshots[name] = bounds;
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.right < 2560 && bounds.bottom < 1440, "News card is outside the acceptance viewport");
      fs.writeFileSync(path.join(out, name), (await created.capturePage(undefined, { stayAwake: true })).toPNG());
    }
    try {
      const win = BrowserWindow.fromWebContents(created); win?.showInactive(); win?.setFocusable(true); win?.focus(); created.focus();
      await until("typeof LAYOUT !== 'undefined' && document.getElementById('newsCard').classList.contains('item')", "board initialization");
      await run(`(()=>{const e=document.getElementById('newsCard');e.style.display='';e.style.left='42%';e.style.top='20%';e.style.setProperty('--s','1');e.style.zIndex='999';clearTimeout(saveTimer);})()`);
      const response = await originalFetch.call(net, sourceUrl, { cache: "no-store", signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200, "Real configured GitHub Raw request failed");
      const raw = await response.json(), entries = Array.isArray(raw) ? raw : [raw];
      const rawNews = entries.find(item => item?.id === "news");
      assert.ok(rawNews?.items?.length, "Real source has no news items");
      const expected = rawNews.items.map(item => typeof item === "string" ? item : item?.title)
        .filter(title => typeof title === "string" && title.trim()).slice(0, 10).map(title => title.trim().slice(0, 160));
      const real = await sync();
      assert.deepEqual(real.titles, expected, "Displayed news titles do not match the current real Raw source");
      assert.equal(real.news?.updated, rawNews.updated, "Displayed news timestamp does not match real Raw");
      assert.ok(!/超过 5 分钟|updated 缺失|没有有效的资讯标题/.test(real.status), "Real current briefing still has a validation warning");
      const scrolling = await run(`(()=>{const list=document.getElementById('newsList');list.scrollTop=list.scrollHeight;const r=list.getBoundingClientRect(),last=list.lastElementChild.getBoundingClientRect();const check={itemCount:list.children.length,scrollable:list.scrollHeight>list.clientHeight,lastItemReachable:last.bottom<=r.bottom+3&&last.top>=r.top-3};list.scrollTop=0;return check;})()`);
      assert.equal(scrolling.itemCount, expected.length);
      assert.ok(scrolling.lastItemReachable, "The last real news item cannot be reached inside the scrolling list");
      result.scrolling = scrolling;
      result.real = { synthetic: false, rawUpdated: rawNews.updated, expectedTitles: expected, ...real };
      await screenshot("news-sync-real.png");

      const future = new Date(Date.now() + 11 * 60000).toISOString();
      const body = entries.map(item => item?.id === "news" ? { ...item, updated: future,
        items: [{ title: "合成时间错误验收", summary: "仅本地故障注入；不是实网资讯。", source: "本地验收" }] } : item);
      injection = { body: Array.isArray(raw) ? body : body[0], used: false };
      const warning = await sync();
      assert.ok(injection.used, "The single configured-source response was not injected");
      for (const text of [warning.toast, warning.status]) {
        assert.ok(text.includes(host) && text.includes("updated") && text.includes(future) && text.includes("5 分钟"), "Warning must identify the host, rejected updated timestamp and five-minute limit");
        assert.ok(!text.includes("资讯已同步"), "A rejected news briefing was reported as successfully synchronized");
      }
      assert.deepEqual(warning.titles, expected, "Rejected synthetic news replaced the previously verified real briefing");
      assert.equal(warning.news?.updated, rawNews.updated);
      result.warning = { synthetic: true, scope: "One local net.fetch response for the configured URL; GitHub remains unchanged", rejectedUpdated: future, ...warning };
      await screenshot("news-sync-warning.png");

      net.fetch = originalFetch; injection = null;
      const recovered = await sync();
      assert.deepEqual(recovered.titles, expected);
      assert.equal(recovered.news?.updated, rawNews.updated);
      assert.ok(!recovered.status.includes(future) && !recovered.status.includes("超过 5 分钟"), "Warning did not clear after restoring the real source");
      result.recovered = { synthetic: false, ...recovered };
      result.ok = true; await finish();
    } catch (error) { await finish(error); }
  });
});
app.on("quit", () => { restore(); save("news-sync-real.json"); save("news-sync-warning.json"); console.log((result.ok ? "NEWS_SYNC_OK " : "NEWS_SYNC_FAIL ") + JSON.stringify({ ok: result.ok, realUpdated: result.real?.rawUpdated, warningChecked: !!result.warning, recovered: !!result.recovered, cleanup: result.cleanup })); });
process.on("uncaughtException", error => { void finish(error); });
process.on("unhandledRejection", error => { void finish(error instanceof Error ? error : Error(String(error))); });
process.on("exit", () => { restore(); try { save("news-sync-real.json"); } catch {} });
require("../main.js");
