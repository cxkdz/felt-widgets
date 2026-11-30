const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createMediaLibrary, normalizeName, candidateMatches, trustedUrl } = require("../media-library");

const song = (id = 42, name = "测试歌曲（Acoustic Version）") => ({ id, name, artists: [{ name: "测试歌手" }], duration: 180000, album: { name: "测试专辑", picUrl: "https://p1.music.126.net/cover.jpg" } });
const json = value => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

function catalogueFetch(calls, options = {}) {
  return async (address, init) => {
    const url = new URL(address);
    calls.push({ url, init });
    if (url.pathname === "/api/search/get") return json({ result: { songs: [song(41, "测试歌曲"), song()] }, code: 200 });
    if (url.pathname === "/api/song/detail") return json({ songs: [song()], code: 200 });
    if (url.pathname === "/api/song/lyric") return json(options.lyricResponse || { lrc: { lyric: "[00:01.00]fixture line" }, code: 200 });
    if (url.hostname === "p1.music.126.net") return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg" } });
    if (url.hostname === "lrclib.net") return json(options.lrclib || []);
    throw new Error("Unexpected test URL " + address);
  };
}

test("精确版本匹配，不把录音室版本替代 Acoustic / Live", () => {
  assert.equal(normalizeName("歌曲（Acoustic Version）"), normalizeName("歌曲 (Acoustic Version)"));
  assert.equal(candidateMatches({ title: "歌曲", artist: "歌手", durationMs: 180000 }, { title: "歌曲 (Acoustic Version)", artist: "歌手" }), false);
  assert.equal(candidateMatches({ title: "歌曲 (Live)", artist: "歌手" }, { title: "歌曲", artist: "歌手" }), false);
  assert.equal(candidateMatches({ title: "歌曲", artist: "另一歌手" }, { title: "歌曲", artist: "歌手" }), false);
  assert.equal(candidateMatches({ title: "歌曲", artist: "歌手", durationMs: 180000 }, { title: "歌曲", artist: "歌手", durationMs: 220000 }), false);
});

test("读取真实目录字段形状，获取 JPEG/LRC，缓存后不重复请求", async () => {
  const calls = [];
  const library = createMediaLibrary({ fetch: catalogueFetch(calls) });
  const query = { title: "测试歌曲 (Acoustic Version)", artist: "测试歌手" };
  const value = await library.resolve(query);
  assert.equal(value.songId, "42");
  assert.equal(value.durationMs, 180000);
  assert.equal(value.album, "测试专辑");
  assert.equal(value.lyricStatus, "synced");
  assert.match(value.thumbnail, /^data:image\/jpeg;base64,/);
  assert.match(value.lyrics, /^\[00:01/);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.init.credentials === "omit"));
  await library.resolve(query);
  assert.equal(calls.length, 4);
});

test("已知 songId 不搜索且仍校验标题歌手", async () => {
  const calls = [];
  const library = createMediaLibrary({ fetch: catalogueFetch(calls) });
  const value = await library.resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(value.songId, "42");
  assert.ok(!calls.some(c => c.url.pathname === "/api/search/get"));
  const mismatch = await library.resolve({ title: "另一首歌", artist: "测试歌手", songId: 42 });
  assert.equal(mismatch.songId, null);
  assert.equal(mismatch.lyrics, null);
});

test("没有歌手时不选择歧义搜索结果", async () => {
  const calls = [];
  const result = await createMediaLibrary({ fetch: catalogueFetch(calls) }).resolve({ title: "测试歌曲" });
  assert.equal(result.source, null);
  assert.equal(calls.length, 0);
});

test("不支持的封面主机不会发请求，普通歌词保持 plain", async () => {
  const calls = [];
  const base = catalogueFetch(calls, { lyricResponse: { lrc: { lyric: "untimed fixture" } } });
  const library = createMediaLibrary({ fetch: async (address, init) => {
    if (new URL(address).pathname === "/api/song/detail") return json({ songs: [{ ...song(), album: { picUrl: "https://127.0.0.1/private" } }] });
    return base(address, init);
  } });
  const result = await library.resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(result.thumbnail, null);
  assert.equal(result.lyricStatus, "plain");
  assert.equal(result.plainLyrics, "untimed fixture");
  assert.equal(calls.some(c => c.url.hostname === "127.0.0.1"), false);
  assert.equal(trustedUrl("http://music.163.com/api/search/get"), null);
  assert.equal(trustedUrl("http://p1.music.126.net/a.jpg"), "https://p1.music.126.net/a.jpg");
});

test("LRCLIB 回退也严格匹配歌曲版本与歌手", async () => {
  const calls = [];
  const library = createMediaLibrary({ fetch: async (address, init) => {
    if (new URL(address).hostname === "music.163.com") return json({ result: { songs: [] } });
    return catalogueFetch(calls, { lrclib: [
      { trackName: "测试歌曲", artistName: "测试歌手", syncedLyrics: "[00:00.00]wrong fixture" },
      { trackName: song().name, artistName: "测试歌手", duration: 180, syncedLyrics: "[00:00.00]right fixture" },
    ] })(address, init);
  } });
  const result = await library.resolve({ title: song().name, artist: "测试歌手" });
  assert.equal(result.source, "lrclib");
  assert.equal(result.durationMs, 180000);
  assert.equal(result.lyrics, "[00:00.00]right fixture");
});

test("重定向不能越过 HTTPS 白名单；取消不缓存半条结果", async () => {
  let calls = 0;
  const badRedirect = createMediaLibrary({ fetch: async () => { calls++; return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }); } });
  const result = await badRedirect.resolve({ title: song().name, artist: "测试歌手" });
  assert.equal(result.source, null);
  assert.equal(result.lyricStatus, "error");
  assert.equal(calls, 3); // NetEase, QQ and LRCLIB each stop before the unsafe redirect.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(badRedirect.resolve({ title: "cancel", artist: "a" }, { signal: controller.signal }), { name: "AbortError" });
});

test("磁盘缓存保存成功结果而不访问播放软件目录", async () => {
  const directory = fs.mkdtempSync(path.join(__dirname, ".media-library-cache-"));
  try {
    const query = { title: song().name, artist: "测试歌手" };
    await createMediaLibrary({ fetch: catalogueFetch([]), cacheDir: directory }).resolve(query);
    const files = fs.readdirSync(directory);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9]{64}\.json$/);
    const cached = await createMediaLibrary({ fetch: async () => { throw new Error("network should not be called"); }, cacheDir: directory }).resolve(query);
    assert.equal(cached.source, "netease");
    assert.equal(cached.songId, "42");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("慢封面不会阻塞已核实的歌曲 ID、时长和歌词更新", async () => {
  let deliverCover;
  const updates = [];
  let deliverLyrics;
  const gotLyrics = new Promise(resolve => { deliverLyrics = resolve; });
  const base = catalogueFetch([]);
  const library = createMediaLibrary({ fetch: (address, init) => {
    if (new URL(address).hostname === "p1.music.126.net") return new Promise(resolve => { deliverCover = resolve; });
    return base(address, init);
  } });
  const pending = library.resolve({ title: song().name, artist: "测试歌手", songId: 42 }, { onUpdate: value => {
    updates.push(value);
    if (value.lyricStatus === "synced") deliverLyrics();
  } });
  try {
    await Promise.race([gotLyrics, new Promise((resolve, reject) => setTimeout(() => reject(new Error("lyrics blocked by cover")), 300))]);
    assert.equal(updates[0].songId, "42");
    assert.equal(updates[0].durationMs, 180000);
    assert.equal(updates[0].lyricStatus, "loading");
    assert.equal(updates[0].lyrics, null, "progress snapshots must not mutate after publication");
    assert.equal(updates.at(-1).lyricStatus, "synced");
    assert.equal(updates.at(-1).thumbnail, null);
  } finally {
    deliverCover?.(new Response(Buffer.from([0xff,0xd8,0xff,0xe0])));
    await pending;
  }
});

test("忽略取消信号的 fetch 或正文读取也会在截止时间后结束", { timeout: 1500 }, async () => {
  const never = () => new Promise(() => {});
  const first = await createMediaLibrary({ fetch: never, timeoutMs: 15 }).resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(first.lyricStatus, "error");
  assert.equal(first.retryable, true);
  const base = catalogueFetch([]);
  const second = await createMediaLibrary({ timeoutMs: 15, fetch: (address, init) => {
    if (new URL(address).hostname === "p1.music.126.net") return Promise.resolve({
      ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({ read: never, cancel: never }) },
    });
    return base(address, init);
  } }).resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(second.songId, "42");
  assert.equal(second.durationMs, 180000);
  assert.equal(second.lyricStatus, "synced");
  assert.equal(second.retryable, true);
  assert.equal(second.thumbnail, null);
});

test("主动重试绕过错误短缓存，完成后不再标记可自动重试", async () => {
  let fail = true;
  let calls = 0;
  const base = catalogueFetch([]);
  const library = createMediaLibrary({ fetch: (address, init) => {
    calls++;
    if (fail) throw new Error("temporary network failure");
    return base(address, init);
  } });
  const query = { title: song().name, artist: "测试歌手", songId: 42 };
  const failed = await library.resolve(query);
  assert.equal(failed.retryable, true);
  const failedCalls = calls;
  fail = false;
  assert.equal((await library.resolve(query)).retryable, true);
  assert.equal(calls, failedCalls);
  const recovered = await library.resolve(query, { force: true });
  assert.equal(recovered.lyricStatus, "synced");
  assert.equal(recovered.retryable, false);
  assert.ok(calls > failedCalls);
});

test("备用源失败保留已有普通歌词，取消挂起请求会立即结束", { timeout: 1500 }, async () => {
  const base = catalogueFetch([], { lyricResponse: { lrc: { lyric: "plain fixture" } } });
  const result = await createMediaLibrary({ fetch: (address, init) => {
    if (new URL(address).hostname === "lrclib.net") throw new Error("fallback unavailable");
    return base(address, init);
  } }).resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(result.lyricStatus, "plain");
  assert.equal(result.plainLyrics, "plain fixture");
  assert.match(result.thumbnail, /^data:image\//);
  assert.equal(result.retryable, true);
  const controller = new AbortController();
  const pending = createMediaLibrary({ fetch: () => new Promise(() => {}) }).resolve({ title: song().name, artist: "测试歌手", songId: 42 }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("详情挂起时先发布已核实搜索候选，详情失败仍可取得封面与歌词", { timeout: 1500 }, async () => {
  let failDetails = true;
  const calls = [];
  const updates = [];
  const base = catalogueFetch(calls);
  const library = createMediaLibrary({ timeoutMs: 25, fetch: (address, init) => {
    if (new URL(address).pathname === "/api/song/detail" && failDetails) return new Promise(() => {});
    return base(address, init);
  } });
  const query = { title: song().name, artist: "测试歌手" };
  const pending = library.resolve(query, { onUpdate: value => updates.push(value) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates[0].songId, "42");
  assert.equal(updates[0].durationMs, 180000);
  assert.equal(updates[0].lyricStatus, "loading");
  const partial = await pending;
  assert.equal(partial.songId, "42");
  assert.equal(partial.lyricStatus, "synced");
  assert.match(partial.thumbnail, /^data:image\/jpeg;base64,/);
  assert.equal(partial.retryable, true);
  assert.equal(calls.some(call => call.url.hostname === "lrclib.net"), false);
  failDetails = false;
  assert.equal((await library.resolve(query, { force: true })).retryable, false);
});

test("网易云 HTTP 200 业务错误与不完整响应可重试且不会落盘为长期成功缓存", async t => {
  for (const endpoint of ["/api/search/get", "/api/song/detail", "/api/song/lyric"]) {
    for (const invalidResponse of [{ code: 500 }, { code: 200 }]) {
      await t.test(endpoint + " " + JSON.stringify(invalidResponse), async () => {
        const directory = fs.mkdtempSync(path.join(__dirname, ".media-library-cache-"));
        let broken = true;
        let clock = 0;
        let failedEndpointCalls = 0;
        const base = catalogueFetch([]);
        const library = createMediaLibrary({ cacheDir: directory, now: () => clock, fetch: (address, init) => {
          if (new URL(address).pathname === endpoint) {
            failedEndpointCalls++;
            if (broken) return json(invalidResponse);
          }
          return base(address, init);
        } });
        const query = { title: song().name, artist: "测试歌手", ...(endpoint !== "/api/search/get" ? { songId: 42 } : {}) };
        try {
          const failed = await library.resolve(query);
          assert.equal(failed.retryable, true);
          assert.equal(failed.lyricStatus, "error");
          assert.deepEqual(fs.readdirSync(directory), []);
          const previousCalls = failedEndpointCalls;
          broken = false;
          clock = 31000; // Retry after the transient cache, without forcing it.
          const recovered = await library.resolve(query);
          assert.equal(recovered.lyricStatus, "synced");
          assert.equal(recovered.retryable, false);
          assert.ok(failedEndpointCalls > previousCalls);
          assert.equal(fs.readdirSync(directory).length, 1);
        } finally { fs.rmSync(directory, { recursive: true, force: true }); }
      });
    }
  }
});

test("目录明确返回零结果与未收录歌词仍视为正常未找到", async () => {
  const empty = await createMediaLibrary({ fetch: async address => {
    if (new URL(address).pathname === "/api/search/get") return json({ code: 200, result: { songCount: 0 } });
    return json([]);
  } }).resolve({ title: song().name, artist: "测试歌手" });
  assert.equal(empty.lyricStatus, "not-found");
  assert.equal(empty.retryable, false);
  const uncollected = await createMediaLibrary({ fetch: catalogueFetch([], { lyricResponse: { code: 200, uncollected: true } }) })
    .resolve({ title: song().name, artist: "测试歌手", songId: 42 });
  assert.equal(uncollected.source, "netease");
  assert.equal(uncollected.lyricStatus, "not-found");
  assert.equal(uncollected.retryable, false);
});

test("QQ 公开歌词源：网易云无结果时按歌名+歌手查 QQ 并取回同步歌词", async () => {
  const calls = [];
  const json = obj => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
  const fetch = async address => {
    const u = new URL(String(address));
    calls.push(u.hostname + u.pathname);
    if (u.hostname === "music.163.com") return json({ result: { songs: [] } });
    if (u.pathname.includes("smartbox_new")) return json({ data: { song: { itemlist: [
      { mid: "001xXUin4eaeA4", name: "测试歌曲", singer: "测试歌手" }
    ] } } });
    if (u.pathname.includes("fcg_query_lyric_new")) return json({ retcode: 0, lyric: "[00:12.00]一句歌词\n[00:20.00]二句歌词" });
    if (u.hostname === "lrclib.net") return json([]);
    return json({});
  };
  const library = createMediaLibrary({ fetch, cacheDir: null, timeoutMs: 8000 });
  const result = await library.resolve({ title: "测试歌曲", artist: "测试歌手" });
  assert.equal(result.source, "qq");
  assert.equal(result.lyricSource, "qq");
  assert.equal(result.lyricStatus, "synced");
  assert.match(result.lyrics, /\[00:12\.00\]/);
  // QQ 命中后不必再查 LRCLIB；且查询走了 smartbox + lyric 两步。
  assert.ok(!calls.some(c => c.includes("lrclib.net")));
  assert.ok(calls.some(c => c.includes("smartbox_new")));
  assert.ok(calls.some(c => c.includes("fcg_query_lyric_new")));
});

test("QQ 歌词源严格匹配歌手：同名不同歌手不采用", async () => {
  const json = obj => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
  const fetch = async address => {
    const u = new URL(String(address));
    if (u.hostname === "music.163.com") return json({ result: { songs: [] } });
    if (u.pathname.includes("smartbox_new")) return json({ data: { song: { itemlist: [
      { mid: "xxx", name: "测试歌曲", singer: "别的歌手" }
    ] } } });
    return json({});
  };
  const library = createMediaLibrary({ fetch, cacheDir: null, timeoutMs: 8000 });
  const result = await library.resolve({ title: "测试歌曲", artist: "测试歌手" });
  assert.notEqual(result.lyricSource, "qq");
});
