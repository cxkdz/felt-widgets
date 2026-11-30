// Public catalogue lookup only: no login, browser cookies, account tokens or audio URLs.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const JSON_LIMIT = 1024 * 1024;
const IMAGE_LIMIT = 2 * 1024 * 1024;
const SUCCESS_TTL = 14 * 24 * 60 * 60 * 1000;
const MISS_TTL = 5 * 60 * 1000;

function normalizeName(value) {
  // Keep version words (Live, Acoustic, Remix, etc.). Only typography is ignored.
  return String(value || "").normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function artistNames(value) {
  return (Array.isArray(value) ? value : String(value || "").split(/[\/、,，;&＆]+/))
    .map(x => normalizeName(typeof x === "object" ? x.name : x)).filter(Boolean);
}

function candidateMatches(candidate, wanted) {
  if (!candidate || normalizeName(candidate.title) !== normalizeName(wanted.title)) return false;
  const requested = artistNames(wanted.artist);
  const offered = artistNames(candidate.artists || candidate.artist);
  if (requested.length && (!offered.length || !requested.every(a => offered.includes(a) || normalizeName(offered.join("")) === a))) return false;
  const expectedDuration = Number(wanted.durationMs);
  if (expectedDuration > 0 && candidate.durationMs > 0 && Math.abs(expectedDuration - candidate.durationMs) > Math.max(3000, expectedDuration * 0.02)) return false;
  return true;
}

function neteaseCandidate(raw) {
  if (!raw || !raw.id) return null;
  const artists = (raw.artists || raw.ar || []).map(a => a.name).filter(Boolean);
  const album = raw.album || raw.al || {};
  return {
    songId: String(raw.id), title: raw.name || "", artists, artist: artists.join(" / "),
    album: album.name || "", durationMs: Number(raw.duration || raw.dt) || null,
    coverUrl: album.picUrl || null,
  };
}

function neteaseResponse(value) {
  // NetEase also reports rate limits and service errors in an HTTP 200 body.
  // Treating those as an empty catalogue would cache a transient failure.
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (Object.hasOwn(value, "code") && Number(value.code) !== 200)) {
    throw new Error("NetEase catalogue service error");
  }
  return value;
}

function abortError() {
  const error = new Error("Media lookup cancelled");
  error.name = "AbortError";
  return error;
}

function trustedUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  // QQ音乐公开歌词/搜索接口（只读，无登录）：c.y.qq.com。
  if (!(host === "music.163.com" || host === "lrclib.net" || host === "c.y.qq.com" || /(?:^|\.)music\.126\.net$/.test(host))) return null;
  // Older catalogue records sometimes use HTTP for public album images.
  if (url.protocol === "http:" && /(?:^|\.)music\.126\.net$/.test(host)) url.protocol = "https:";
  if (url.protocol !== "https:" || (url.port && url.port !== "443")) return null;
  return url.href;
}

function imageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

function createMediaLibrary({ fetch: fetchImpl, cacheDir = null, timeoutMs = 4500, now = Date.now } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("createMediaLibrary requires a fetch function");
  const memory = new Map();

  async function request(url, { signal, maxBytes = JSON_LIMIT, json = true, headers } = {}) {
    const controller = new AbortController();
    if (signal?.aborted) throw abortError();
    let rejectDeadline;
    const deadline = new Promise((resolve, reject) => { rejectDeadline = reject; });
    const cancel = () => { controller.abort(); rejectDeadline(abortError()); };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      controller.abort();
      const error = new Error("Media catalogue request timed out");
      error.name = "TimeoutError";
      rejectDeadline(error);
    }, timeoutMs);
    // Do not await cancellation: a stalled stream can ignore AbortSignal or
    // leave cancel() unresolved. The separate deadline still settles request().
    const discard = body => { try { Promise.resolve(body?.cancel()).catch(() => {}); } catch {} };
    const transfer = (async () => {
      for (let hop = 0; hop < 4; hop++) {
        if (controller.signal.aborted) throw abortError();
        const safeUrl = trustedUrl(url);
        if (!safeUrl) throw new Error("Untrusted media catalogue URL");
        const response = await fetchImpl(safeUrl, {
          signal: controller.signal, credentials: "omit", redirect: "manual",
          headers: { Accept: json ? "application/json" : "image/*", "Lrclib-Client": "FeltBoard/1.0", ...(headers || {}) },
        });
        if (controller.signal.aborted) { discard(response.body); throw abortError(); }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          discard(response.body);
          if (!location || hop === 3) throw new Error("Invalid media catalogue redirect");
          url = new URL(location, safeUrl).href;
          continue;
        }
        if (!response.ok) {
          discard(response.body);
          throw new Error("Media catalogue HTTP " + response.status);
        }
        if (Number(response.headers.get("content-length")) > maxBytes) {
          discard(response.body);
          throw new Error("Media catalogue response too large");
        }
        if (!response.body) throw new Error("Empty media catalogue response");
        const reader = response.body.getReader();
        const chunks = [];
        let bytes = 0;
        while (true) {
          const part = await reader.read();
          if (controller.signal.aborted) throw abortError();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > maxBytes) { discard(reader); throw new Error("Media catalogue response too large"); }
          chunks.push(Buffer.from(part.value));
        }
        const body = Buffer.concat(chunks);
        return json ? JSON.parse(body.toString("utf8").replace(/^\uFEFF/, "")) : body;
      }
      throw new Error("Too many media catalogue redirects");
    })();
    try {
      return await Promise.race([transfer, deadline]);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  function cacheKey(track) {
    return crypto.createHash("sha256").update(JSON.stringify([normalizeName(track.title), artistNames(track.artist).sort(), Math.round((Number(track.durationMs) || 0) / 1000), String(track.songId || "")])).digest("hex");
  }
  function cached(key) {
    let entry = memory.get(key);
    if (!entry && cacheDir) {
      try {
        const file = path.join(cacheDir, key + ".json");
        if (fs.statSync(file).size < 4 * 1024 * 1024) entry = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
    }
    if (!entry || entry.version !== 1 || !entry.value || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now()) return null;
    memory.set(key, entry);
    return { ...entry.value };
  }
  function save(key, value) {
    const entry = { version: 1, expiresAt: now() + (value.source ? SUCCESS_TTL : MISS_TTL), value };
    memory.set(key, entry);
    if (memory.size > 150) memory.delete(memory.keys().next().value);
    if (cacheDir && value.source) {
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(path.join(cacheDir, key + ".json"), JSON.stringify(entry), "utf8");
      } catch { /* Caching must not break playback when Windows denies writes. */ }
    }
  }

  async function findNetease(track, signal, onCandidate) {
    const knownId = /^\d{1,16}$/.test(String(track.songId || "")) ? String(track.songId) : null;
    let candidate;
    if (knownId) {
      const details = neteaseResponse(await request("https://music.163.com/api/song/detail?" + new URLSearchParams({ ids: JSON.stringify([knownId]) }), { signal }));
      if (!Array.isArray(details.songs)) throw new Error("Invalid NetEase song details");
      candidate = neteaseCandidate(details.songs?.find(s => String(s.id) === knownId));
      if (!candidateMatches(candidate, track)) return null;
    } else {
      // A title without an artist is too ambiguous to choose a cover or timed lyrics.
      if (!normalizeName(track.title) || !artistNames(track.artist).length) return null;
      const query = new URLSearchParams({ s: `${track.title} ${track.artist}`, type: "1", limit: "20", offset: "0" });
      const result = neteaseResponse(await request("https://music.163.com/api/search/get?" + query, { signal }));
      if (!Array.isArray(result.result?.songs) && result.result?.songCount !== 0) throw new Error("Invalid NetEase search result");
      const matches = (result.result?.songs || []).map(neteaseCandidate).filter(c => candidateMatches(c, track));
      if (!matches.length) return null;
      // When time is known, select the identical performance nearest to that duration.
      matches.sort((a, b) => Math.abs((a.durationMs || 0) - (track.durationMs || a.durationMs || 0)) - Math.abs((b.durationMs || 0) - (track.durationMs || b.durationMs || 0)));
      candidate = matches[0];
      // The exact search candidate is already useful while album details load.
      onCandidate?.(candidate);
      try {
        const details = neteaseResponse(await request("https://music.163.com/api/song/detail?" + new URLSearchParams({ ids: JSON.stringify([candidate.songId]) }), { signal }));
        if (!Array.isArray(details.songs)) throw new Error("Invalid NetEase song details");
        const detailed = neteaseCandidate(details.songs.find(s => String(s.id) === candidate.songId));
        if (candidateMatches(detailed, track)) candidate = detailed;
      } catch (error) {
        if (signal?.aborted) throw abortError();
        // Detail enrichment must not discard a verified title/artist/ID.
        candidate = { ...candidate, retryable: true };
      }
    }
    return candidate;
  }

  async function cover(url, signal) {
    if (!url) return null;
    const safe = trustedUrl(url);
    if (!safe || !/(?:^|\.)music\.126\.net$/.test(new URL(safe).hostname)) return null;
    const sized = new URL(safe);
    sized.searchParams.set("param", "300y300");
    const bytes = await request(sized.href, { signal, maxBytes: IMAGE_LIMIT, json: false });
    const type = imageType(bytes);
    if (!type) throw new Error("Unsupported album image");
    return `data:${type};base64,${bytes.toString("base64")}`;
  }

  async function neteaseLyrics(songId, signal) {
    const value = neteaseResponse(await request("https://music.163.com/api/song/lyric?" + new URLSearchParams({ id: songId, lv: "-1", kv: "-1", tv: "-1" }), { signal }));
    if (value.nolyric) return { lyrics: null, plainLyrics: null, lyricStatus: "instrumental", lyricSource: "netease" };
    if (!value.uncollected && (!value.lrc || typeof value.lrc !== "object")) throw new Error("Invalid NetEase lyric result");
    const lyrics = typeof value.lrc?.lyric === "string" ? value.lrc.lyric : null;
    if (!lyrics?.trim()) return { lyrics: null, plainLyrics: null, lyricStatus: "not-found", lyricSource: null };
    const synced = /\[\d+:\d+(?:[.:]\d+)?\]/.test(lyrics);
    return { lyrics: synced ? lyrics : null, plainLyrics: synced ? null : lyrics, lyricStatus: synced ? "synced" : "plain", lyricSource: "netease" };
  }

  // QQ音乐公开歌词接口（无需登录，g_tk=5381 为公开值）：先用 smartbox 按 歌名+歌手 找 songmid，
  // 再用 songmid 取带时间轴的 LRC。参考 Mineradio 的公开接口用法，但这里没有登录态、只取歌词。
  // 网易云的版权下架曲目（如"老男孩"、周杰伦部分歌）在 QQ 库里往往有，正好互补。
  const QQ_HEADERS = { Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0" };
  const QQ_LYRIC_HEADERS = { Referer: "https://y.qq.com/portal/player.html", "User-Agent": "Mozilla/5.0" };
  function qqCommonParams(extra) {
    return new URLSearchParams({
      ...extra, g_tk: "5381", loginUin: "0", hostUin: "0",
      inCharset: "utf8", outCharset: "utf-8", notice: "0", platform: "yqq.json", needNewCode: "0",
    });
  }
  async function qqLyrics(track, signal) {
    if (!normalizeName(track.title) || !artistNames(track.artist).length) return null;
    const searchParams = qqCommonParams({ format: "json", key: `${track.title} ${track.artist}` });
    const search = await request("https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?" + searchParams, { signal, headers: QQ_HEADERS });
    const items = Array.isArray(search?.data?.song?.itemlist) ? search.data.song.itemlist : [];
    if (!items.length) return null;
    const wantedTitle = normalizeName(track.title);
    const requested = artistNames(track.artist);
    // 严格校验歌名+歌手，避免同名翻唱；mid 为 songmid（形如 001xXUin4eaeA4，非纯数字）。
    const matches = items.filter(item => {
      if (!item.mid || normalizeName(item.name) !== wantedTitle) return false;
      const offered = artistNames(item.singer);
      return offered.length && requested.some(a => offered.some(o => o === a || o.includes(a) || a.includes(o)));
    });
    if (!matches.length) return null;
    const lyricParams = qqCommonParams({ songmid: matches[0].mid, songtype: "0", format: "json", nobase64: "1" });
    const data = await request("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?" + lyricParams, { signal, headers: QQ_LYRIC_HEADERS });
    const raw = typeof data?.lyric === "string" ? data.lyric : "";
    if (!raw.trim()) return null;
    let text = raw;
    if (!/\[\d+:\d+/.test(text)) {
      try { const decoded = Buffer.from(raw, "base64").toString("utf8"); if (/\[\d+:\d+/.test(decoded)) text = decoded; } catch {}
    }
    const synced = /\[\d+:\d+(?:[.:]\d+)?\]/.test(text);
    return {
      lyrics: synced ? text : null, plainLyrics: synced ? null : text,
      lyricStatus: synced ? "synced" : "plain", lyricSource: "qq", durationMs: null,
    };
  }

  async function lrclibLyrics(track, signal) {
    // 必须有歌手才查：单靠标题会从 LRCLIB 拿到同名的错误曲目歌词，宁可显示"暂无歌词"。
    // 主流音乐 App（QQ/酷狗/网易云）的 SMTC 都上报 artist，这条路径对它们是通的。
    if (!normalizeName(track.title) || !artistNames(track.artist).length) return null;
    const result = await request("https://lrclib.net/api/search?" + new URLSearchParams({ track_name: track.title, artist_name: track.artist }), { signal });
    const wantedTitle = normalizeName(track.title);
    const requested = artistNames(track.artist);
    const candidates = (Array.isArray(result) ? result : []).filter(item => {
      // LRCLIB 常把副标题/电影名附在标题后（如 "小幸运 (电影《我的少女时代》主题曲)"），
      // 播放器上报的只是主标题。这里允许标题互相包含，但歌手必须严格匹配。
      // 时长只作排序参考、不作硬过滤：QQ音乐/酷狗未登录时常只上报 60 秒试听片段，
      // 与完整版歌词时长相差很大，硬过滤会把正确的歌词挡掉。
      const gotTitle = normalizeName(item.trackName);
      if (!gotTitle || !(gotTitle.includes(wantedTitle) || wantedTitle.includes(gotTitle))) return false;
      const offered = artistNames(item.artistName);
      if (!offered.length || !requested.every(a => offered.includes(a))) return false;
      return true;
    });
    candidates.sort((a, b) => {
      // 优先有同步歌词的版本（能滚动高亮），其次时长接近（区分 Live/重制），
      // 最后才看标题是否精确相等。标题带副标题（电影名/专辑名）不算版本差异。
      const syncA = a.syncedLyrics ? 1 : 0, syncB = b.syncedLyrics ? 1 : 0;
      if (syncA !== syncB) return syncB - syncA;
      const expected = Number(track.durationMs) || 0;
      const diff = item => (expected > 0 && Number(item.duration) > 0 ? Math.abs(expected - Number(item.duration) * 1000) : Infinity);
      const da = diff(a), db = diff(b);
      if (da !== db) return da - db;
      const exactA = normalizeName(a.trackName) === wantedTitle ? 1 : 0;
      const exactB = normalizeName(b.trackName) === wantedTitle ? 1 : 0;
      return exactB - exactA;
    });
    const match = candidates[0];
    if (!match) return null;
    return {
      lyrics: typeof match.syncedLyrics === "string" && match.syncedLyrics.trim() ? match.syncedLyrics : null,
      plainLyrics: typeof match.plainLyrics === "string" && match.plainLyrics.trim() ? match.plainLyrics : null,
      lyricStatus: match.instrumental ? "instrumental" : match.syncedLyrics ? "synced" : match.plainLyrics ? "plain" : "not-found",
      lyricSource: "lrclib", durationMs: Number(match.duration) > 0 ? Math.round(match.duration * 1000) : null,
    };
  }

  async function resolve(track, { signal, onUpdate, force = false } = {}) {
    if (signal?.aborted) throw abortError();
    track = { title: String(track?.title || "").trim(), artist: String(track?.artist || "").trim(), durationMs: Number(track?.durationMs) || null, songId: track?.songId || null };
    const key = cacheKey(track);
    const hit = force ? null : cached(key);
    if (hit) return hit;
    const output = { title: track.title, artist: track.artist, album: "", thumbnail: null, durationMs: null, lyrics: null, plainLyrics: null, source: null, lyricSource: null, lyricStatus: "not-found", songId: null, retryable: false };
    let failed = false;
    const emit = () => {
      if (signal?.aborted || !output.source || typeof onUpdate !== "function") return;
      try { onUpdate({ ...output, retryable: failed }); } catch { /* A subscriber cannot break a catalogue request. */ }
    };
    const publishCandidate = candidate => {
      Object.assign(output, { title: candidate.title, artist: candidate.artist, album: candidate.album, durationMs: candidate.durationMs, songId: candidate.songId, source: "netease", lyricStatus: "loading" });
      // Identity has been checked above; publish its duration immediately. A
      // slow image server must not hold the time line or lyrics hostage.
      emit();
    };
    let found = null;
    try { found = await findNetease(track, signal, publishCandidate); }
    catch (error) { if (signal?.aborted) throw abortError(); failed = true; }
    if (found) {
      failed ||= !!found.retryable;
      publishCandidate(found);
    }

    const coverJob = found ? (async () => {
      try { output.thumbnail = await cover(found.coverUrl, signal); }
      catch (error) { if (signal?.aborted) throw abortError(); failed = true; }
      emit();
    })() : Promise.resolve();

    const lyricJob = (async () => {
      if (found) {
        try { Object.assign(output, await neteaseLyrics(found.songId, signal)); }
        catch (error) { if (signal?.aborted) throw abortError(); failed = true; }
        if (output.lyrics || output.plainLyrics || output.lyricStatus === "instrumental") emit();
      }
      if (!output.lyrics && output.lyricStatus !== "instrumental") {
        // Keep a usable plain-lyrics result visible while looking for timing.
        if (!output.plainLyrics) output.lyricStatus = "loading";
        // QQ音乐公开歌词：补网易云版权下架的曲目（LRCLIB 之前尝试）。
        // 失败是"可选源失败"，不置 failed，继续让 LRCLIB 兜底。
        try {
          const qq = await qqLyrics(track, signal);
          if (qq && (qq.lyrics || qq.plainLyrics)) {
            const previousDuration = output.durationMs;
            Object.assign(output, qq);
            output.durationMs = previousDuration || qq.durationMs;
            output.source = output.source || "qq";
          }
        } catch (error) { if (signal?.aborted) throw abortError(); }
        // LRCLIB 最后兜底：它失败才算整体失败；QQ/网易云已拿到歌词则忽略。
        if (!output.lyrics && output.lyricStatus !== "instrumental") {
          try {
            const lyrics = await lrclibLyrics({ ...track, durationMs: output.durationMs || track.durationMs }, signal);
            if (lyrics && (lyrics.lyrics || lyrics.plainLyrics || (!output.plainLyrics && lyrics.lyricStatus === "instrumental"))) {
              const previousDuration = output.durationMs;
              Object.assign(output, lyrics);
              output.durationMs = previousDuration || lyrics.durationMs;
              output.source = output.source || "lrclib";
            }
          } catch (error) { if (signal?.aborted) throw abortError(); failed = true; }
        }
        if (!output.lyrics && !output.plainLyrics && output.lyricStatus !== "instrumental") output.lyricStatus = failed ? "error" : "not-found";
        emit();
      }
    })();

    await Promise.all([coverJob, lyricJob]);
    if (signal?.aborted) throw abortError();
    if (!output.lyrics && !output.plainLyrics && output.lyricStatus !== "instrumental" && failed) output.lyricStatus = "error";
    output.retryable = failed;
    emit();
    // Transient failures are not persisted for two weeks; next track change can retry.
    if (!failed) save(key, output);
    else { memory.set(key, { version: 1, expiresAt: now() + 30000, value: output }); }
    return { ...output };
  }

  return { resolve };
}

module.exports = { createMediaLibrary, normalizeName, candidateMatches, trustedUrl };
