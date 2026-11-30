const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the production functions in memory. No user files, clipboard,
// network requests, Electron processes or desktop settings are touched.
const main = fs.readFileSync(path.join(__dirname, "../main.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
function section(source, from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, "Production source boundaries changed: " + from);
  return source.slice(start, end);
}
const normalization = section(main, "  function normalizeNewsUrl(", "  function deleteAIWidget(");
const listing = section(main, "  const aiRemoteWidgetsByUrl = new Map();", "  let aiWatchTimer =");
const parsing = section(main, "  function parseAIRemoteWidgets(", "  async function fetchAIRemoteUrl(");
const clipboardIPC = section(main, "  function copyNewsText(", "  // 卡片外链只允许");
const refreshIPC = section(main, '  ipcMain.handle("refresh-aiwidgets"', "\n\n  // 令牌备用入口");
const remoteUpdate = section(main, "  async function updateAIRemoteWidgets()", "  function startAIRemotePolling()");
const plain = value => JSON.parse(JSON.stringify(value));
const at = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
const brief = (title, updated = at) => ({ id: "news", updated, items: [{ title, summary: "摘要", source: "来源" }] });

test("远端资讯：缺失或错误updated产生字段警告，不进入有效候选", () => {
  const h = mainHarness();
  for (const updated of [undefined, "not-a-date"]) {
    const value = brief("时间无效验收"); value.updated = updated;
    const parsed = h.api.parseAIRemoteWidgets(JSON.stringify(value));
    assert.deepEqual(plain(parsed.widgets), []);
    assert.equal(parsed.warnings[0].code, "news-time-invalid");
  }
});

test("自动推送：随快照应用新警告，源恢复后自动清除旧警告", () => {
  let listener;
  const rendered = [];
  const context = vm.createContext({
    newsSyncWarning: "上一次时间警告",
    window: { felt: { onAIWidgets: callback => { listener = callback; } } },
    renderAIWidgets: list => rendered.push({ list, warning: context.newsSyncWarning }),
  });
  vm.runInContext(section(html, "  if (window.felt && window.felt.onAIWidgets)", "  setInterval(refreshAIWidgets"), context);
  listener([brief("旧简报")], [{ message: "当前源的news时间超前" }]);
  assert.equal(rendered[0].warning, "当前源的news时间超前");
  listener([brief("恢复后的真实简报")], []);
  assert.equal(rendered[1].warning, "");
});
function futureNewsTime(minutes = 11) {
  const value = new Date(Date.now());
  value.setMinutes(value.getMinutes() + minutes, 0, 0);
  return value.toISOString();
}
function beijingTime(iso) {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai" }).format(new Date(iso));
}

function mainHarness() {
  const files = new Map(), handlers = new Map(), writes = [], responses = new Map();
  const primary = path.join("X:", "test-fixtures", "widgets");
  const renderer = path.join("X:", "test-fixtures", "renderer");
  let clipboard = "", readError = false, writeError = false, saveError = false, pushes = 0;
  const context = vm.createContext({
    URL, Buffer, Date, path, MYWIDGETS_DIR: primary, RENDERER_DIR: renderer,
    AI_REMOTE_MAX_WIDGETS: 500, aiRemote: { urls: [] },
    AI_REMOTE_MAX_BYTES: 1024 * 1024, AI_REMOTE_MAX_URLS: 10, AI_REMOTE_TIMEOUT_MS: 15000,
    fs: {
      mkdirSync() {},
      readdirSync: dir => [...files.keys()].filter(file => path.dirname(file) === dir).map(file => path.basename(file)),
      readFileSync: file => { if (!files.has(file)) throw new Error("ENOENT"); return files.get(file); },
      writeFileSync: (file, value) => {
        if (saveError && path.basename(file).startsWith("api-")) throw new Error("EPERM");
        files.set(file, value); writes.push(file);
      },
      unlinkSync: file => files.delete(file),
    },
    clipboard: {
      readText: () => { if (readError) throw new Error("clipboard blocked"); return clipboard; },
      writeText: value => { if (writeError) throw new Error("clipboard blocked"); clipboard = value; },
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    pushAIUpdate: () => pushes++,
    fetchAIRemoteUrl: async url => {
      const value = responses.get(url);
      if (value instanceof Error) throw value;
      if (value === undefined) throw new Error("unexpected remote source: " + url);
      return value;
    },
    console: { warn() {} }, clearTimeout, setTimeout, setInterval() {},
  });
  vm.runInContext(normalization + listing + parsing + clipboardIPC + `
    const aiRemoteNewsWarningsByUrl = new Map();
    globalThis.news = { normalizeNewsItems, normalizeNewsUrl, normalizeAIWidget,
      listAIWidgets, parseAIRemoteWidgets, upsertAIWidget,
      remote: aiRemoteWidgetsByUrl, config: aiRemote };
  `, context);
  vm.runInContext(remoteUpdate + refreshIPC + `
    globalThis.news.updateRemote = updateAIRemoteWidgets;
    globalThis.news.setPoll = fn => { pollAIRemoteWidgets = fn; };
  `, context);
  return {
    api: context.news, handlers, files, primary, renderer,
    setClipboard: value => { clipboard = value; }, clipboard: () => clipboard,
    failRead: () => { readError = true; }, failCopy: () => { writeError = true; },
    failSave: () => { saveError = true; }, pushes: () => pushes,
    setRemoteResponse: (url, value) => responses.set(url, value),
    refreshIPC: () => handlers.get("refresh-aiwidgets")(),
    saved: () => writes.filter(file => path.basename(file).startsWith("api-")),
    addLocal: (name, value, fallback = false) => files.set(path.join(fallback ? path.join(renderer, "aiwidgets-fallback") : primary, name + ".json"), JSON.stringify(value)),
    addRemote: (url, values) => {
      context.news.config.urls.push(url);
      context.news.remote.set(url, values.map(context.news.normalizeAIWidget).filter(Boolean));
    },
    import: value => {
      clipboard = typeof value === "string" ? value : JSON.stringify(value);
      return handlers.get("import-news-from-clipboard")();
    },
  };
}

test("资讯标准化：最多十条，限长且保留纯文本，危险或带凭据链接被去除", () => {
  const h = mainHarness();
  const entries = [{ title: "  <img src=x onerror=alert(1)>  ", summary: "s".repeat(700), source: "z".repeat(90), url: "javascript:alert(1)" },
    { title: "带凭据", url: "https://user:pass@example.com/a" }, { title: "正常原文", url: "https://example.com/a?q=新闻" },
    "旧版文字条目", null, { title: "  " }, ...Array.from({ length: 8 }, (_, i) => ({ title: "标题" + i }))];
  const result = plain(h.api.normalizeNewsItems(entries));
  assert.equal(result.length, 10);
  assert.equal(result[0].title, "<img src=x onerror=alert(1)>");
  assert.equal(result[0].summary.length, 600); assert.equal(result[0].source.length, 80);
  assert.equal(result[0].url, ""); assert.equal(result[1].url, "");
  assert.equal(new URL(result[2].url).hostname, "example.com");
  assert.equal(result[3].title, "旧版文字条目");
  assert.equal(h.api.normalizeNewsUrl("https://example.com/" + "x".repeat(2050)), "");
});

test("资讯条数：合法七条完整保留，超过十条仅保留前十且不限制普通任务清单", () => {
  const h = mainHarness();
  const entries = Array.from({ length: 12 }, (_, index) => ({ title: "资讯" + (index + 1), summary: "摘要" + (index + 1), source: "来源" }));
  const seven = { id: "news", updated: at, items: entries.slice(0, 7) };
  const remote = h.api.parseAIRemoteWidgets(JSON.stringify(seven));
  assert.deepEqual(plain(remote.widgets[0].items).map(item => item.title), entries.slice(0, 7).map(item => item.title));
  assert.equal(remote.widgets[0].items[6].summary, "摘要7");
  const imported = h.import({ id: "news", updated: at, items: entries });
  assert.equal(imported.ok, true);
  const news = imported.widgets.find(widget => widget.id === "news");
  assert.deepEqual(plain(news.items).map(item => item.title), entries.slice(0, 10).map(item => item.title));
  const tasks = h.api.normalizeAIWidget({ id: "tasks", items: entries.map(item => item.title) });
  assert.deepEqual(plain(tasks.items), entries.map(item => item.title));
});

test("粘贴导入：保留AI提供的有效整理时间，走真实标准化、写入和列表返回", () => {
  const h = mainHarness(), result = h.import(brief("已核实资讯"));
  assert.equal(result.ok, true);
  assert.equal(result.widgets.find(w => w.id === "news").updated, at);
  assert.equal(h.saved().length, 1); assert.equal(h.pushes(), 1);
  const stored = JSON.parse(h.files.get(h.saved()[0]));
  assert.equal(stored.items[0].title, "已核实资讯"); assert.equal(stored.updated, at);
});

test("粘贴导入：支持完整json代码块，缺失整理时间时以本次导入时间补齐", () => {
  const h = mainHarness(), value = brief("代码块资讯"); delete value.updated;
  const before = Date.now();
  const result = h.import("```json\r\n" + JSON.stringify(value) + "\r\n```");
  assert.equal(result.ok, true);
  const timestamp = Date.parse(result.widgets.find(w => w.id === "news").updated);
  assert.ok(timestamp >= before && timestamp <= Date.now());
});

test("资讯时间：拒绝超前五分钟的导入及远端候选，容忍五分钟内时钟误差", () => {
  const future = new Date(Date.now() + 6 * 60 * 1000).toISOString();
  const h = mainHarness(), rejected = h.import(brief("错误未来资讯", future));
  assert.equal(rejected.ok, false); assert.match(rejected.message, /时间|日期|时区/);
  assert.equal(h.saved().length, 0); assert.equal(h.pushes(), 0);
  assert.equal(h.api.normalizeAIWidget(brief("错误未来资讯", future)), null);
  const remote = h.api.parseAIRemoteWidgets(JSON.stringify(brief("错误未来资讯", future)));
  assert.deepEqual(plain(remote.widgets), []);
  assert.equal(remote.warnings[0].code, "news-time-future");
  assert.equal(remote.warnings[0].retryAfter, new Date(Date.parse(future) - 5 * 60 * 1000).toISOString());
  const slightOffset = new Date(Date.now() + 4 * 60 * 1000).toISOString();
  const accepted = h.import(brief("轻微时钟误差", slightOffset));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.widgets.find(w => w.id === "news").updated, slightOffset);
});

test("粘贴导入：过时简报仍保存，但明确反馈当前显示时间更新的简报", () => {
  const h = mainHarness();
  h.addRemote("https://example.com/latest", [brief("较新的远端简报", new Date(Date.now() - 10 * 60 * 1000).toISOString())]);
  const oldTime = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const result = h.import(brief("刚粘贴的旧简报", oldTime));
  assert.equal(result.ok, true);
  assert.match(result.message, /当前显示时间更新的简报/);
  assert.equal(result.widgets.find(w => w.id === "news").items[0].title, "较新的远端简报");
  const stored = JSON.parse(h.files.get(h.saved()[0]));
  assert.equal(stored.items[0].title, "刚粘贴的旧简报"); assert.equal(stored.updated, oldTime);
});

test("粘贴导入：空、超长、非JSON、错误id和无有效标题均不写入，不发成功推送", () => {
  const h = mainHarness();
  for (const value of ["", " ", "x".repeat(65537), "下面是JSON: {}", "null", "[]", { id: "other", items: ["内容"] },
    { id: "news" }, { id: "news", items: [] }, { id: "news", items: [null, {}, "  "] }]) {
    const result = h.import(value);
    assert.equal(result.ok, false, JSON.stringify(value).slice(0, 100));
    assert.ok(result.message);
  }
  assert.equal(h.saved().length, 0); assert.equal(h.pushes(), 0);
});

test("粘贴导入：读取剪贴板或持久化失败不会伪报成功", () => {
  const h = mainHarness(); h.failSave();
  assert.equal(h.import(brief("写入失败")).ok, false);
  assert.equal(h.saved().length, 0); assert.equal(h.pushes(), 0);
  h.failRead();
  assert.equal(h.import(brief("读取失败")).ok, false);
});

test("主进程复制：提示词可交给任意AI，原文链接校验且剪贴板失败如实返回", () => {
  const h = mainHarness();
  assert.equal(h.handlers.get("copy-news-prompt")(), true);
  assert.match(h.clipboard(), /JSON/); assert.match(h.clipboard(), /news/);
  assert.match(h.clipboard(), /不要编造/); assert.match(h.clipboard(), /updated/);
  assert.match(h.clipboard(), /3\s*(?:到|至|[-–—~～])\s*10|最多\s*10/);
  assert.doesNotMatch(h.clipboard(), /3\s*(?:到|至|[-–—~～])\s*5\s*条/);
  assert.equal(h.handlers.get("copy-news-link")(null, "file:///C:/secret"), false);
  assert.equal(h.handlers.get("copy-news-link")(null, "https://example.com/article"), true);
  assert.equal(h.clipboard(), "https://example.com/article");
  h.failCopy(); assert.equal(h.handlers.get("copy-news-prompt")(), false);
});

test("资讯合并：本机和远端选时间较新的有效简报，更新的空资讯不得清空卡片", () => {
  const h = mainHarness();
  const ago = minutes => new Date(Date.now() - minutes * 60 * 1000).toISOString();
  h.addLocal("a-valid", brief("较早本机资讯", ago(120)));
  h.addLocal("z-invalid", { id: "news", updated: ago(10), items: [null, {}] });
  h.addRemote("https://example.com/a", [brief("较新远端资讯", ago(60))]);
  h.addRemote("https://example.com/b", [{ id: "news", updated: ago(5), items: [] }]);
  const result = h.api.listAIWidgets().find(w => w.id === "news");
  assert.equal(result.items[0]?.title, "较新远端资讯");
  h.addLocal("latest", brief("最新本机资讯", ago(30)));
  assert.equal(h.api.listAIWidgets().find(w => w.id === "news").items[0]?.title, "最新本机资讯");
});

test("远端解析：仅含无效资讯时失败以保留旧快照，混合数据不得产生空资讯候选", () => {
  const h = mainHarness();
  const emptyNews = brief("无items", at); emptyNews.items = [];
  const empty = h.api.parseAIRemoteWidgets(JSON.stringify(emptyNews));
  assert.deepEqual(plain(empty.widgets), []); assert.equal(empty.warnings[0].code, "news-items-invalid");
  const missingTitle = h.api.parseAIRemoteWidgets(JSON.stringify({ id: "news", updated: at, items: [{ title: " " }] }));
  assert.deepEqual(plain(missingTitle.widgets), []); assert.equal(missingTitle.warnings[0].code, "news-items-invalid");
  const list = h.api.parseAIRemoteWidgets(JSON.stringify([{ id: "news", updated: at, items: [] }, { id: "other", value: 42 }]));
  assert.equal(list.widgets.some(w => w.id === "news"), false);
  assert.equal(list.widgets.find(w => w.id === "other").value, "42");
  assert.equal(list.warnings[0].code, "news-items-invalid");
  assert.deepEqual(plain(h.api.parseAIRemoteWidgets("[]")), { widgets: [], warnings: [] });
});

test("远端解析：未来时间的news给出5分钟重试时间建议，同一响应的其它卡片仍可更新", () => {
  const h = mainHarness(), updated = futureNewsTime();
  const parsed = h.api.parseAIRemoteWidgets(JSON.stringify([
    brief("时间超前的热点", updated),
    { id: "tasks", title: "其他卡片", value: "仍可同步", updated: at },
  ]));
  assert.deepEqual(plain(parsed.widgets).map(widget => widget.id), ["tasks"]);
  assert.equal(parsed.widgets[0].value, "仍可同步");
  assert.equal(parsed.warnings.length, 1);
  assert.equal(parsed.warnings[0].code, "news-time-future");
  assert.equal(parsed.warnings[0].updated, updated);
  const retryAfter = new Date(Date.parse(updated) - 5 * 60 * 1000).toISOString();
  assert.equal(parsed.warnings[0].retryAfter, retryAfter);
});

test("远端轮询：纯未来news是warning而非网络失败，且旧news单源快照保留", async () => {
  const h = mainHarness(), url = "https://raw.githubusercontent.com/example/project/main/widgets.json";
  const old = [h.api.normalizeAIWidget(brief("上次有效简报", new Date(Date.now() - 30 * 60 * 1000).toISOString())),
    h.api.normalizeAIWidget({ id: "tasks", value: "上次任务" })];
  h.api.remote.set(url, old); h.api.config.urls.push(url);
  const updated = futureNewsTime();
  const response = h.api.parseAIRemoteWidgets(JSON.stringify(brief("未来简报", updated)));
  h.setRemoteResponse(url, response);
  const result = await h.api.updateRemote();
  assert.equal(result.failed, false);
  assert.equal(result.warnings.length, 1);
  const warning = result.warnings[0];
  assert.equal(warning.host, "raw.githubusercontent.com");
  assert.equal(warning.updated, updated);
  assert.equal(warning.retryAfter, new Date(Date.parse(updated) - 5 * 60 * 1000).toISOString());
  assert.match(warning.message, /raw\.githubusercontent\.com/);
  assert.match(warning.message, new RegExp(beijingTime(warning.retryAfter)));
  assert.equal(h.api.remote.get(url)[0].items[0].title, "上次有效简报");
  assert.deepEqual(plain(h.api.remote.get(url)), plain(old), "Pure future-news must retain the entire previous source snapshot");
});

test("远端刷新IPC：透传源主机及5分钟后可重试的具体资讯警告", async () => {
  const h = mainHarness(), future = futureNewsTime();
  const warning = { code: "news-time-future", host: "raw.githubusercontent.com", updated: future,
    retryAfter: new Date(Date.parse(future) - 5 * 60 * 1000).toISOString(),
    message: `raw.githubusercontent.com 的资讯时间超前，建议在 ${beijingTime(new Date(Date.parse(future) - 5 * 60 * 1000).toISOString())}（北京时间）后重试。` };
  h.api.setPoll(async () => ({ failed: false, warnings: [warning] }));
  const result = await h.refreshIPC();
  assert.equal(result.failed, false);
  assert.equal(result.warnings[0].host, "raw.githubusercontent.com");
  assert.equal(result.warnings[0].retryAfter, warning.retryAfter);
  assert.equal(result.warnings[0].message, warning.message);
});

test("远端轮询：混合future-news时保留上一条news并接受同源其它卡片", async () => {
  const h = mainHarness(), url = "https://raw.githubusercontent.com/example/project/main/widgets.json";
  const previousNews = brief("此前有效资讯", new Date(Date.now() - 30 * 60 * 1000).toISOString());
  h.api.remote.set(url, [h.api.normalizeAIWidget(previousNews), h.api.normalizeAIWidget({ id: "tasks", value: "旧数据" })]);
  h.api.config.urls.push(url);
  const updated = futureNewsTime();
  const body = [brief("未来资讯不应覆盖", updated), { id: "tasks", value: "新数据" }, { id: "quote", value: "仍然同步" }];
  h.setRemoteResponse(url, h.api.parseAIRemoteWidgets(JSON.stringify(body)));
  const result = await h.api.updateRemote(), snapshot = h.api.remote.get(url);
  assert.equal(result.failed, false); assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].host, "raw.githubusercontent.com");
  assert.equal(snapshot.find(widget => widget.id === "news").items[0].title, "此前有效资讯");
  assert.equal(snapshot.find(widget => widget.id === "tasks").value, "新数据");
  assert.equal(snapshot.find(widget => widget.id === "quote").value, "仍然同步");
});

test("远端轮询：网络失败保留快照并标failed，warning与failed互不混淆", async () => {
  const h = mainHarness(), url = "https://raw.githubusercontent.com/example/project/main/widgets.json";
  const old = [h.api.normalizeAIWidget(brief("网络故障前简报"))];
  h.api.remote.set(url, old); h.api.config.urls.push(url); h.setRemoteResponse(url, new Error("socket disconnected"));
  const result = await h.api.updateRemote();
  assert.equal(result.failed, true); assert.deepEqual(plain(result.warnings), []);
  assert.deepEqual(plain(h.api.remote.get(url)), plain(old));
});

test("通用AI卡兼容：仍转换字符串字段并保持按来源顺序覆盖", () => {
  const h = mainHarness();
  const card = plain(h.api.normalizeAIWidget({ id: "todo", title: 7, value: false, sub: null, items: [1, true], updated: at }));
  assert.equal(card.title, "7"); assert.equal(card.value, "false"); assert.equal(card.sub, "");
  assert.deepEqual(card.items, ["1", "true"]);
  h.addLocal("local", { id: "todo", value: "本机", updated: "2026-11-21T15:00:00+08:00" });
  h.addRemote("https://example.com/first", [{ id: "todo", value: "远程一", updated: at }]);
  h.addRemote("https://example.com/second", [{ id: "todo", value: "远程二", updated: "2026-11-19T09:00:00+08:00" }]);
  assert.equal(h.api.listAIWidgets().find(w => w.id === "todo").value, "远程二");
});

function element(tag = "div") {
  return { tag, children: [], dataset: {}, style: {}, textContent: "", attrs: {}, listeners: {},
    classList: { toggle() {} },
    set innerHTML(value) { throw new Error("News must render with textContent, never innerHTML: " + value); },
    append(...children) { this.children.push(...children); }, appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
  };
}
function rendererHarness() {
  const nodes = Object.fromEntries(["newsRefresh", "newsStatus", "newsList", "newsImport", "newsCopyPrompt"].map(id => [id, element()]));
  nodes.newsStatus.textContent = "等待导入";
  const genericCreated = [], cards = {}, copied = [], toasts = [];
  const context = vm.createContext({
    Intl, Date, Set, AI_CARDS: cards, aiWidgetsRenderRevision: 0,
    aiRelTime: () => "刚刚", showToast: value => toasts.push(value),
    window: { felt: { copyNewsLink: async url => { copied.push(url); return true; } } },
    document: { getElementById: id => nodes[id], createElement: element, createDocumentFragment: () => element("fragment") },
    ensureAICard: widget => {
      genericCreated.push(widget.id);
      const fields = new Map();
      const el = element(); el.querySelector = selector => { if (!fields.has(selector)) fields.set(selector, element()); return fields.get(selector); };
      return cards[widget.id] = { el, pos: {} };
    },
  });
  vm.runInContext(section(html, "const newsRefresh =", "function setupNewsActions(")
    + section(html, "  function renderAIWidgets(list", "  function refreshAIWidgets()")
    + "\nglobalThis.news = { renderNews, renderAIWidgets };", context);
  return { api: context.news, nodes, genericCreated, cards, copied, toasts };
}

test("资讯渲染：标题摘要来源按纯文本显示，更新相同内容保留展开节点", async () => {
  const h = rendererHarness(), value = brief("<img src=x onerror=alert(1)>");
  value.items[0].summary = "<script>throw new Error('unsafe')</script>";
  value.items[0].url = "https://example.com/article";
  h.api.renderNews(value);
  const row = h.nodes.newsList.children[0], details = row.children[0];
  assert.equal(details.tag, "details");
  assert.equal(details.children[0].textContent, value.items[0].title);
  assert.equal(details.children[1].children[0].textContent, value.items[0].summary);
  assert.equal(details.children[1].children[1].textContent, "来源 · 来源");
  await details.children[1].children[2].listeners.click();
  assert.deepEqual(h.copied, [value.items[0].url]);
  h.api.renderNews({ ...value, updated: "2026-11-21T12:00:00+08:00" });
  assert.equal(h.nodes.newsList.children[0], row);
});

test("资讯渲染：固定热点卡消费news，通用AI卡不重复创建news副本", () => {
  const h = rendererHarness();
  h.api.renderAIWidgets([brief("固定卡片"), { id: "tasks", title: "任务", items: ["一项"], updated: at }]);
  assert.deepEqual(h.genericCreated, ["tasks"]);
  assert.equal(h.nodes.newsList.children.length, 1);
  h.api.renderAIWidgets([]);
  assert.equal(h.nodes.newsList.children.length, 0);
  assert.equal(h.nodes.newsStatus.textContent, "等待导入");
  assert.equal(h.cards.tasks.el.style.display, "none");
});

function actionHarness(action, responseValue = null) {
  const refresh = element("button"), copy = element("button"), importer = element("button");
  const rendered = [], toasts = [];
  let revision = 0, resolve;
  const pending = new Promise(done => { resolve = done; });
  const render = widgets => { rendered.push(widgets); revision++; };
  const context = vm.createContext({
    newsRefresh: refresh, newsImport: importer, newsCopyPrompt: copy,
    showToast: message => toasts.push(message), newsStatus: element(),
    window: { felt: { refreshAIWidgets: () => responseValue ? Promise.resolve(responseValue) : pending,
      importNewsFromClipboard: () => responseValue ? Promise.resolve(responseValue) : pending } },
  });
  vm.runInContext(section(html, "function setupNewsActions(", "/* ────────── 便签")
    + "\nglobalThis.setup = setupNewsActions;", context);
  context.setup(render, () => revision);
  return { button: action === "refresh" ? refresh : importer, rendered, toasts, resolve, push: render, status: context.newsStatus };
}

for (const action of ["refresh", "import"]) {
  test("资讯异步：" + action + "迟到返回不能覆盖等待期间收到的新推送", async () => {
    const h = actionHarness(action);
    const response = h.button.listeners.click();
    assert.equal(h.button.disabled, true);
    const fresh = [brief("较新推送")]; h.push(fresh);
    h.resolve({ ok: true, widgets: [brief("迟到旧回应")], failed: false });
    await response;
    assert.equal(h.rendered.length, 1);
    assert.equal(h.rendered[0], fresh);
    assert.equal(h.button.disabled, false);
  });

  test("资讯异步：" + action + "没有新推送时接收正常返回并释放按钮", async () => {
    const h = actionHarness(action), response = h.button.listeners.click();
    const widgets = [brief("正常请求结果")];
    h.resolve({ ok: true, widgets, failed: false }); await response;
    assert.equal(h.rendered.length, 1); assert.equal(h.rendered[0], widgets);
    assert.equal(h.button.disabled, false);
  });
}

for (const newerPush of [false, true]) {
  test("定时列表：" + (newerPush ? "迟到的旧列表不能覆盖推送" : "没有新推送时正常接收列表"), async () => {
    let resolve;
    const pending = new Promise(done => { resolve = done; }), rendered = [];
    const context = vm.createContext({
      aiWidgetsRenderRevision: 0,
      window: { felt: { listAIWidgets: () => pending } },
      renderAIWidgets: value => { rendered.push(value); context.aiWidgetsRenderRevision++; },
    });
    vm.runInContext(section(html, "  function refreshAIWidgets()", "  setupNewsActions(renderAIWidgets")
      + "\nglobalThis.refresh = refreshAIWidgets;", context);
    context.refresh();
    const fresh = [brief("推送内容")], fetched = [brief("请求时的列表")];
    if (newerPush) context.renderAIWidgets(fresh);
    resolve(fetched); await pending; await Promise.resolve();
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0], newerPush ? fresh : fetched);
  });
}

test("同步UI：只有future-news warning时展示来源及时刻建议，不显示资讯已同步", async () => {
  const future = futureNewsTime(), retryAfter = new Date(Date.parse(future) - 5 * 60 * 1000).toISOString();
  const warning = { code: "news-time-future", host: "raw.githubusercontent.com",
    retryAfter,
    message: `raw.githubusercontent.com 的资讯时间超前；核对时区或在 ${beijingTime(retryAfter)}（北京时间）后重试。` };
  const h = actionHarness("refresh", { widgets: [brief("保留的旧简报")], failed: false, warnings: [warning] });
  await h.button.listeners.click();
  assert.deepEqual(h.toasts, [warning.message]);
  assert.equal(h.toasts.includes("资讯已同步"), false);
  assert.match(h.toasts[0], /raw\.githubusercontent\.com/);
  assert.match(h.toasts[0], new RegExp(beijingTime(retryAfter)));
  assert.equal(h.status.textContent, warning.message);
  assert.equal(h.button.disabled, false);
});

test("同步UI：news warning与网络失败区分，正常同步仍提示成功", async () => {
  const network = actionHarness("refresh", { widgets: [brief("缓存简报")], failed: true, warnings: [] });
  await network.button.listeners.click();
  assert.deepEqual(network.toasts, ["有来源暂时无法连接，已保留可用的资讯"]);
  assert.equal(network.toasts.includes("资讯已同步"), false);

  const normal = actionHarness("refresh", { widgets: [brief("新鲜简报")], failed: false, warnings: [] });
  await normal.button.listeners.click();
  assert.deepEqual(normal.toasts, ["资讯已同步"]);
});
