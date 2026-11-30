// Windows 正在播放：隔离第三方媒体桥接，UI 只收到可序列化的快照。
const fs = require("fs");
const path = require("path");
const { createSystemMediaControl, MEDIA_ACTION_CAPABILITIES, SYSTEM_MEDIA_HELPER_PATH } = require("./system-media-control");

function chooseSession(sessions, previousId) {
  const available = (Array.isArray(sessions) ? sessions : []).filter(s =>
    s && typeof s.title === "string" && s.title.trim() &&
    ["playing", "paused"].includes(s.playbackStatus) &&
    !/^felt-board(?:\.exe)?$/i.test(s.sourceAppUserModelId || "")
  );
  const playing = available.filter(s => s.playbackStatus === "playing");
  const candidates = playing.length ? playing : available;
  return candidates.find(s => s.id === previousId) || candidates[0] || null;
}

function readLocalLyrics(directory, title, artist) {
  // 匹配文件名而不拼接来自外部播放器的路径，支持「歌名.lrc」及「歌手 - 歌名.lrc」。
  const key = value => String(value || "").normalize("NFKC").toLocaleLowerCase().replace(/[\s_\-–—]+/g, "");
  const targets = [artist && `${artist} - ${title}`, title].filter(Boolean).map(key);
  try {
    const root = fs.realpathSync(directory);
    const files = fs.readdirSync(root, { withFileTypes: true }).filter(f => f.isFile() && /\.lrc$/i.test(f.name));
    for (const target of targets) {
      const file = files.find(f => key(f.name.slice(0, -4)) === target);
      if (!file) continue;
      const full = fs.realpathSync(path.join(root, file.name));
      if (!full.startsWith(root + path.sep) || fs.statSync(full).size > 1024 * 1024) continue;
      return fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "");
    }
  } catch { /* 无目录或无歌词时，保持歌曲信息显示 */ }
  return null;
}

function advanceTimeline(previous, session, now) {
  const key = JSON.stringify([session.id, session.title, session.artist || "", session.albumTitle || ""]);
  const durationMs = Number.isFinite(session.timeline?.durationMs) && session.timeline.durationMs > 0 ? session.timeline.durationMs : null;
  // 某些软件报告 0 / 0，表示没有时间线；不能把它显示成不停增长的假进度。
  const rawPosition = durationMs != null && Number.isFinite(session.timeline?.positionMs) && session.timeline.positionMs >= 0 ? session.timeline.positionMs : null;
  const playing = session.playbackStatus === "playing";
  let positionMs = rawPosition;
  if (previous && previous.key === key && previous.rawPosition === rawPosition && previous.positionMs != null) {
    // 上游会因其他会话变化重复发送相同位置，不能反复把插值起点归零。
    positionMs = previous.positionMs + (previous.playing ? Math.max(0, now - previous.updatedAt) : 0);
  }
  if (positionMs != null && durationMs != null) positionMs = Math.min(positionMs, durationMs);
  return { key, rawPosition, positionMs, durationMs, playing, updatedAt: now };
}

function normalizeArtwork(image) {
  if (typeof image !== "string" || image.length > 8 * 1024 * 1024) return null;
  // 网易云返回 image/jpeg,image/jpe,image/jpg；不能用单一 MIME 正则将真实封面丢掉。
  const match = image.match(/^data:image\/[^;]{1,120};base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) return null;
  const bytes = Buffer.from(match[1], "base64");
  let type = null;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = "jpeg";
  else if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) type = "png";
  else if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) type = "gif";
  else if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) type = "bmp";
  else if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") type = "webp";
  return type ? `data:image/${type};base64,${bytes.toString("base64")}` : null;
}

function createSystemMedia({ lyricsDir, onChange = () => {}, onError = () => {}, fetch: fetchImpl = globalThis.fetch, cacheDir,
  library: suppliedLibrary, createManager: suppliedManager, neteasePlayback: suppliedPlayback, controller: suppliedController, neteaseSeeker: suppliedNeteaseSeeker,
  lookupTimeoutMs = 15000, retryDelaysMs = [3000, 10000, 30000] } = {}) {
  const controller = suppliedController || createSystemMediaControl();
  const neteaseSeeker = suppliedNeteaseSeeker || require("./netease-seek").createNeteaseSeek();
  const library = suppliedLibrary || (typeof fetchImpl === "function" ? require("./media-library").createMediaLibrary({ fetch: fetchImpl, cacheDir }) : null);
  const netease = suppliedPlayback || require("./netease-playback").createNeteasePlayback({
    onChange: () => { if (!stopped && currentSession) publish([currentSession], false); }, onError,
  });
  let manager = null;
  let unsubscribe = null;
  let snapshot = null;
  let snapshotRevision = 0;
  let previousId = null;
  let lyricKey = "";
  let lyrics = null;
  let starting = null;
  let stopped = false;
  let timeline = null;
  let currentSession = null;
  let seekTrackIdentity = "", seekTrackEpoch = 0;
  let details = null;
  let lookupKey = "";
  let lookupGeneration = 0;
  let lookupController = null;
  let lookupLoading = false;
  let lookupFailed = false, lookupNotFound = false;
  let lookupTimer = null, lookupRetryTimer = null, lookupRetryAt = 0, lookupRetryCount = 0;
  let lookupHintId = null;

  function mergeDetails(value) {
    if (!value || typeof value !== "object") return;
    const before = details || {};
    const merged = { ...before, ...value };
    // 同一曲重试时保留已核实且可用的部分，慢歌词不能把封面和时长清掉。
    for (const key of ["songId", "source", "album", "durationMs", "thumbnail", "lyrics", "plainLyrics", "lyricSource"]) {
      if ((value[key] == null || value[key] === "") && before[key]) merged[key] = before[key];
    }
    details = merged;
  }

  function lookup(session, hintedId, { force = false, automatic = false } = {}) {
    if (!library) return;
    const next = JSON.stringify([session.id, session.title, session.artist || "", session.albumTitle || "", hintedId]);
    const changed = next !== lookupKey;
    if (!changed && !force) return;
    clearTimeout(lookupRetryTimer); lookupRetryTimer = null; lookupRetryAt = 0;
    clearTimeout(lookupTimer);
    lookupKey = next;
    // 同名歌曲可能换成不同专辑/版本 ID，旧查询结果不能跨身份保留。
    if (changed) details = null;
    if (changed || !automatic) lookupRetryCount = 0;
    lookupController?.abort();
    lookupController = new AbortController();
    const signal = lookupController.signal;
    const generation = ++lookupGeneration;
    lookupLoading = true;
    lookupFailed = false; lookupNotFound = false;
    let settled = false;
    const track = { title: session.title, artist: session.artist || "", durationMs: session.timeline?.durationMs || null, songId: hintedId };
    const current = () => !stopped && generation === lookupGeneration;
    const update = value => {
      if (!current() || settled || signal.aborted) return;
      mergeDetails(value);
      if (currentSession) publish([currentSession], false);
    };
    const complete = (value, error) => {
      if (!current() || settled) return;
      mergeDetails(value);
      settled = true;
      clearTimeout(lookupTimer); lookupTimer = null;
      lookupLoading = false;
      lookupFailed = !!error || !!value?.retryable || value?.lyricStatus === "error";
      lookupNotFound = !lookupFailed && (!details?.source || (!details?.lyrics && !details?.plainLyrics && details?.lyricStatus === "not-found"));
      if (error) onError(error);
      if (lookupFailed && lookupRetryCount < retryDelaysMs.length) {
        const wait = retryDelaysMs[lookupRetryCount++];
        lookupRetryAt = Date.now() + wait;
        lookupRetryTimer = setTimeout(() => {
          lookupRetryTimer = null; lookupRetryAt = 0;
          if (!current() || !currentSession || lookupKey !== next) return;
          lookup(currentSession, lookupHintId, { force: true, automatic: true });
          publish([currentSession], false);
        }, wait);
        lookupRetryTimer.unref?.();
      }
      if (currentSession) publish([currentSession], false);
    };
    // 独立于 fetch/stream 的硬截止，底层即使忽略 abort 也不能无限显示 loading。
    lookupTimer = setTimeout(() => {
      complete({ lyricStatus: "error", retryable: true }, new Error("Media lookup timed out"));
      if (current()) lookupController.abort();
    }, lookupTimeoutMs);
    lookupTimer.unref?.();
    (async () => {
      try {
        let result = await library.resolve(track, { signal, onUpdate: update, force });
        // 切歌的日志/SMTC 更新可能相差一帧；已知 ID 不匹配时再按标题校验查询。
        if (hintedId && !result.source && !result.retryable && !signal.aborted) result = await library.resolve({ ...track, songId: null }, { signal, onUpdate: update, force });
        if (current() && !signal.aborted) complete(result);
      } catch (error) {
        if (current() && !signal.aborted) complete({ lyricStatus: "error", retryable: true }, error);
      }
    })();
  }

  function publish(sessions, refreshTimeline = true) {
    if (stopped) return;
    const session = chooseSession(sessions, previousId);
    previousId = session ? session.id : null;
    if (!session) {
      currentSession = null;
      if (seekTrackIdentity) { seekTrackIdentity = ""; seekTrackEpoch++; }
      snapshot = null;
      timeline = null;
      details = null; lookupKey = ""; lyricKey = "";
      lookupController?.abort(); ++lookupGeneration; lookupLoading = false;
      clearTimeout(lookupTimer); clearTimeout(lookupRetryTimer);
      lookupTimer = null; lookupRetryTimer = null; lookupRetryAt = 0; lookupHintId = null;
      lookupFailed = false; lookupNotFound = false; lookupRetryCount = 0;
      onChange(null, ++snapshotRevision);
      return;
    }
    currentSession = session;
    const nextKey = JSON.stringify([session.id, session.title, session.artist || "", session.albumTitle || ""]);
    if (nextKey !== lyricKey) {
      lyricKey = nextKey;
      lyrics = readLocalLyrics(lyricsDir, session.title, session.artist);
      details = null;
      lookupHintId = null;
    }
    if (refreshTimeline || !timeline) timeline = advanceTimeline(timeline, session, Date.now());
    const sourceApp = session.sourceAppUserModelId || "";
    const isNetease = /(?:cloudmusic|netease|163music)/i.test(sourceApp);
    const logState = isNetease ? netease.getSnapshot() : null;
    // 短暂读不到日志时保留这首已观测的 ID，防止 null/ID 抖动反复取消查询。
    if (logState?.songId) lookupHintId = String(logState.songId);
    const nextSeekIdentity = JSON.stringify([nextKey, sourceApp, lookupHintId]);
    if (nextSeekIdentity !== seekTrackIdentity) { seekTrackIdentity = nextSeekIdentity; seekTrackEpoch++; }
    lookup(session, lookupHintId);
    const verifiedLog = logState && details?.songId && String(logState.songId) === String(details.songId) ? logState : null;
    const durationMs = timeline.durationMs || details?.durationMs || verifiedLog?.durationMs || null;
    const currentTime = Date.now();
    let positionMs = verifiedLog ? verifiedLog.positionMs : timeline.positionMs;
    if (!verifiedLog && positionMs != null && timeline.playing) positionMs += Math.max(0, currentTime - timeline.updatedAt);
    if (positionMs != null && durationMs) positionMs = Math.min(positionMs, durationMs);
    // 主流音乐 App 的友好名：SMTC 没给 sourceAppDisplayName 时用这些兜底。
    // 这些 App 都走通用路径（进度/控制/SMTC 封面 + LRCLIB 歌词），无网易云专属特例。
    const appNames = {
      "cloudmusic.exe": "网易云音乐", "qqmusic.exe": "QQ 音乐", "QQMusic.exe": "QQ 音乐",
      "kugou.exe": "酷狗音乐", "kugoumusic": "酷狗音乐", "com.kugou.kugou": "酷狗音乐",
      "kuwo.exe": "酷我音乐", "kuwomusic": "酷我音乐", "com.kuwo.kuwo": "酷我音乐",
      "migu.exe": "咪咕音乐", "com.migu.music": "咪咕音乐",
      "com.bilibili.bilibiliPC": "哔哩哔哩", "wxmusic.exe": "微信音乐",
    };
    const catalogueCover = normalizeArtwork(details?.thumbnail);
    const sessionCover = isNetease ? null : normalizeArtwork(session.thumbnail);
    // 网易云可能先更新歌名、后更新 SMTC 缩略图；只显示匹配过当前歌曲的目录封面。
    // 未完成校验时留空，避免上一首的图片与新标题拼接。
    const thumbnail = isNetease ? catalogueCover : sessionCover || catalogueCover;
    // npm 读取后端不提供 IsPlaybackPositionEnabled(canSeek)。**未知即视为不支持**：
    // 实测 QQ音乐 收到 TryChangePlaybackPositionAsync 会回 ok=true 却完全忽略跳转
    // （暂停后 seek 也一样，位置纹丝不动），若在此假设"可尝试"，用户拖动后没有任何
    // 反馈。真正可靠的外部进度控制只有网易云的 orpheus 专属协议(protocolSeek)。
    const canSeek = session.controls?.canSeek === true;
    const nativeSeek = canSeek && controller.isAvailable() && typeof controller.seek === "function";
    const protocolSeek = isNetease && !!verifiedLog && neteaseSeeker.isAvailable();
    snapshot = {
      revision: ++snapshotRevision,
      sessionId: String(session.id || sourceApp),
      appName: String(session.sourceAppDisplayName || appNames[sourceApp] || sourceApp || "系统播放器"),
      title: session.title,
      artist: session.artist || "",
      album: session.albumTitle || details?.album || "",
      playing: timeline.playing && (!verifiedLog || verifiedLog.playing),
      positionMs,
      durationMs,
      updatedAt: currentTime,
      thumbnail,
      artworkSource: thumbnail ? (sessionCover ? "smtc" : details?.source || null) : null,
      thumbnailSongId: thumbnail && isNetease ? details?.songId || null : null,
      lyrics: lyrics || details?.lyrics || null,
      plainLyrics: lyrics ? null : details?.plainLyrics || null,
      lyricStatus: lyrics || details?.lyrics ? "synced" : details?.plainLyrics ? "plain" : details?.lyricStatus === "instrumental" ? "instrumental" : lookupLoading ? "loading" : details?.lyricStatus || "not-found",
      lyricSource: lyrics ? "local" : details?.lyricSource || null,
      timelineSource: verifiedLog ? "netease-log" : timeline.positionMs != null ? "smtc" : null,
      metadataSource: details?.source || "smtc",
      songId: details?.songId || null,
      controls: { ...Object.fromEntries(Object.values(MEDIA_ACTION_CAPABILITIES).map(key => [key, session.controls?.[key] === true])), canSeek },
      controlAvailable: controller.isAvailable(),
      seekAvailable: (nativeSeek || protocolSeek) && Number.isFinite(durationMs) && durationMs > 0,
      // 网易云专属协议优先：它的日志校准进度比 SMTC 时间线更准，seek 也走 orpheus
      // 协议更可靠。若让 nativeSeek 抢先（尤其 npm 后端不提供 canSeek、被当作"可尝试"时），
      // 网易云会被错误地送去 helper seek 而失败——拖不动进度条。
      seekSource: protocolSeek ? "netease-protocol" : nativeSeek ? "smtc" : null,
      seekUnavailableReason: !nativeSeek && isNetease && !neteaseSeeker.isAvailable() ? neteaseSeeker.unavailableReason || "unavailable" : null,
      trackKey: lookupKey,
      lookupState: lookupLoading ? "loading" : lookupFailed ? "error" : lookupNotFound ? "not-found" : "ready",
      canRetry: lookupFailed || lookupNotFound || !!details?.retryable,
      retryAfterMs: lookupRetryTimer ? Math.max(0, lookupRetryAt - currentTime) : 0,
    };
    // 封面补齐：播放器切歌瞬间常先给空缩略图、稍后才补上，且这次补齐不保证触发
    // SMTC 变更事件。无封面时主动重读会话（同一首最多 3 次），拿到真封面再推送。
    if (!snapshot.thumbnail) {
      const retryKey = String(snapshot.sessionId || "") + "|" + String(snapshot.trackKey || "");
      if (coverRetry.key !== retryKey) coverRetry = { key: retryKey, count: 0 };
      if (coverRetry.count < 3) { coverRetry.count++; scheduleCoverRefresh(retryKey); }
    }
    onChange(snapshot, snapshot.revision);
  }

  let coverTimer = null;
  let coverRetry = { key: "", count: 0 };
  function scheduleCoverRefresh(retryKey) {
    clearTimeout(coverTimer);
    coverTimer = setTimeout(async () => {
      coverTimer = null;
      if (stopped || !manager || !snapshot) return;
      if (String(snapshot.sessionId || "") + "|" + String(snapshot.trackKey || "") !== retryKey) return;
      if (snapshot.thumbnail) return;
      try {
        const sessions = await manager.getAllSessions();
        if (!stopped && snapshot && String(snapshot.sessionId || "") + "|" + String(snapshot.trackKey || "") === retryKey && !snapshot.thumbnail) {
          publish(sessions, false);
        }
      } catch { /* 补齐失败不影响主流程 */ }
    }, 1500);
    coverTimer.unref?.();
  }

  async function start() {
    if (starting) return starting;
    if (stopped || process.platform !== "win32" || process.arch !== "x64") return;
    starting = (async () => {
      try {
        // 读取会话使用 npm 自带后端：项目 helper 的 TryGetMediaPropertiesAsync 对部分
        // 播放器（QQ音乐/Mineradio/B站 等）会抛空异常并被跳过，导致只能看到网易云，
        // 跟随到错误的会话、歌词也对不上。helper 仍用于 --control/--seek 精确控制
        // （独立进程按 SourceAppUserModelId 匹配，不依赖批量属性读取）。
        // 代价：npm 后端不提供 IsPlaybackPositionEnabled(canSeek)，未知时按"可尝试"处理，
        // 真实能力由 helper 的 seek 命令校验并在失败时如实返回。
        const createManager = suppliedManager || (() => require("windows-media-sessions").createSessionManager());
        netease.start();
        manager = createManager();
        manager.on("error", error => { publish([]); onError(error); });
        manager.on("diagnostic", onError);
        unsubscribe = manager.onSessionsChanged(publish);
        publish(await manager.getAllSessions());
      } catch (error) {
        publish([]);
        onError(error);
      }
    })();
    return starting;
  }

  async function stop() {
    stopped = true;
    clearTimeout(lookupTimer); clearTimeout(lookupRetryTimer);
    controller.stop();
    neteaseSeeker.stop();
    lookupController?.abort(); ++lookupGeneration;
    netease.stop();
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    snapshot = null;
    if (manager) await manager.stop();
    manager = null;
  }

  let controlling = false;
  async function control(action, expectedSessionId) {
    if (typeof action !== "string" || !Object.hasOwn(MEDIA_ACTION_CAPABILITIES, action)) return { ok: false, error: "invalid-action" };
    if (stopped || !snapshot || !currentSession) return { ok: false, error: "no-session" };
    if (typeof expectedSessionId !== "string" || expectedSessionId !== snapshot.sessionId) return { ok: false, error: "session-changed" };
    if (!controller.isAvailable()) return { ok: false, error: "unavailable" };
    if (!snapshot.controls[MEDIA_ACTION_CAPABILITIES[action]]) return { ok: false, error: "unsupported" };
    if (controlling) return { ok: false, error: "busy" };
    const target = String(currentSession.sourceAppUserModelId || currentSession.id);
    controlling = true;
    try { return await controller.control(action, target); }
    finally { controlling = false; }
  }

  async function seek(positionMs, expectedSessionId, expectedTrackKey) {
    if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0) return { ok: false, error: "invalid-position" };
    if (stopped || !snapshot || !currentSession) return { ok: false, error: "no-session" };
    if (typeof expectedSessionId !== "string" || expectedSessionId !== snapshot.sessionId) return { ok: false, error: "session-changed" };
    if (typeof expectedTrackKey !== "string" || expectedTrackKey !== snapshot.trackKey) return { ok: false, error: "track-changed" };
    const protocolSeek = snapshot.seekSource === "netease-protocol" && neteaseSeeker.isAvailable();
    if (!protocolSeek && (!controller.isAvailable() || typeof controller.seek !== "function")) return { ok: false, error: "unavailable" };
    if (!protocolSeek && !snapshot.controls.canSeek) return { ok: false, error: "unsupported" };
    if (!Number.isFinite(snapshot.durationMs) || snapshot.durationMs <= 0) return { ok: false, error: "unknown-duration" };
    if (controlling) return { ok: false, error: "busy" };
    const durationMs = snapshot.durationMs;
    const expectedSongId = snapshot.songId;
    const expectedEpoch = seekTrackEpoch;
    const isCurrent = () => !stopped && snapshot?.sessionId === expectedSessionId &&
      snapshot?.trackKey === expectedTrackKey && seekTrackEpoch === expectedEpoch;
    const target = String(currentSession.sourceAppUserModelId || currentSession.id);
    const identity = JSON.stringify([currentSession.title, currentSession.artist || "", currentSession.albumTitle || ""]);
    controlling = true;
    try {
      const result = protocolSeek
        ? await neteaseSeeker.seek(Math.min(positionMs, durationMs), { songId: expectedSongId, durationMs, isCurrent })
        : await controller.seek(Math.min(positionMs, durationMs), target, identity, durationMs);
      // No optimistic time line updates: only actual media snapshots/logs move it.
      if (stopped || !snapshot || snapshot.sessionId !== expectedSessionId) return { ok: false, error: "session-changed" };
      if (!isCurrent()) return { ok: false, error: "track-changed" };
      if (protocolSeek && result?.ok && result.acknowledgedBy === "netease-log" && result.songId === expectedSongId) {
        // ACK comes from a newly parsed player log, not from accepting a UI
        // target. Consume the same real event immediately instead of waiting
        // up to 500ms for the periodic reader. It also preserves actual pause.
        const beforeRefreshRevision = snapshot.revision;
        netease.refresh?.();
        if (isCurrent() && snapshot.revision === beforeRefreshRevision) publish([currentSession], false);
        if (!isCurrent() || snapshot.songId !== expectedSongId) return { ok: false, error: "track-changed" };
      }
      return result;
    } catch { return { ok: false, error: "failed" }; }
    finally { controlling = false; }
  }

  function retry(expectedSessionId, expectedTrackKey) {
    if (stopped || !snapshot || !currentSession) return { ok: false, error: "no-session" };
    if (snapshot.sessionId !== expectedSessionId || snapshot.trackKey !== expectedTrackKey) return { ok: false, error: "session-changed" };
    if (lookupLoading) return { ok: false, error: "busy" };
    lookup(currentSession, lookupHintId, { force: true });
    publish([currentSession], false);
    return { ok: true };
  }

  return { start, stop, control, seek, retry, getSnapshot: () => snapshot };
}

module.exports = { createSystemMedia, chooseSession, readLocalLyrics, advanceTimeline, normalizeArtwork };
