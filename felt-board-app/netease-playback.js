// Read-only NetEase 3.x playback events. No injection, cookies, accounts, or full-log export.
// Log byte mapping/event names independently implemented from the MIT reference:
// https://github.com/WayneFerdon/WallpaperEngine.NeteaseMusicLyricDesktop
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

const INITIAL_BYTES = 2 * 1024 * 1024;
const MAX_CHUNK = 2 * 1024 * 1024;
const MAX_TRACK_AGE_MS = 24 * 60 * 60 * 1000;

function decodeLogBytes(bytes) {
  const decoded = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const high = bytes[i] >>> 4;
    const low = bytes[i] & 15;
    decoded[i] = (high ^ 3) | ((high ^ 8 ^ low) << 4);
  }
  return decoded;
}

function parsePlaybackLine(line) {
  if (!/setPlayingPosition|native播放state|【曙光点位】|"actionId":"exitApp"/.test(line)) return null;
  const stamp = line.match(/^\[(\d+):[^\]]+\]\s*\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]/);
  if (!stamp) return null;
  const at = new Date(+stamp[2], +stamp[3] - 1, +stamp[4], +stamp[5], +stamp[6], +stamp[7]).getTime();
  if (!Number.isFinite(at)) return null;
  const common = { at, pid: stamp[1] };
  if (line.includes('"actionId":"exitApp"')) return { ...common, type: "exit" };
  const start = line.indexOf("【曙光点位】,");
  if (start >= 0) {
    try {
      const data = JSON.parse(line.slice(start + "【曙光点位】,".length));
      // _pld is play-done telemetry, not a new song. Its old track must never overwrite _plv.
      if (data.action !== "_plv" || !/^\d+$/.test(String(data.data?.id || ""))) return null;
      const seconds = Number(data.data.resource_time);
      return { ...common, type: "track", songId: String(data.data.id),
        durationMs: Number.isFinite(seconds) && seconds > 0 && seconds < 24 * 3600 ? seconds * 1000 : null };
    } catch { return null; }
  }
  const seek = line.match(/"setPlayingPosition",\s*"?(-?\d+(?:\.\d+)?)/);
  if (seek && Number.isFinite(+seek[1]) && +seek[1] >= 0) return { ...common, type: "seek", positionMs: +seek[1] * 1000 };
  const state = line.match(/"native播放state",\s*([12])(?:,\s*"(\d+)(?:_[^"\r\n]*)?")?/);
  if (state) return { ...common, type: "state", playing: state[1] === "1", songId: state[2] || null };
  return null;
}

function reducePlaybackEvent(state, event, now) {
  if (!event || event.at > now + 5000 || (state && event.at < state.observedAt)) return state;
  if (event.type === "exit") return state && event.pid !== state.pid ? state : null;
  if (event.type === "track") {
    return { songId: event.songId, durationMs: event.durationMs, positionMs: 0,
      playing: false, updatedAt: event.at, observedAt: event.at, pid: event.pid };
  }
  if (!state || (state.pid && event.pid !== state.pid)) return state;
  if (event.songId && event.songId !== state.songId) return state;
  if (event.type === "seek") return { ...state, positionMs: event.positionMs, updatedAt: event.at, observedAt: event.at };
  if (event.type === "state") {
    const positionMs = state.positionMs + (state.playing ? Math.max(0, event.at - state.updatedAt) : 0);
    return { ...state, positionMs, playing: event.playing, updatedAt: event.at, observedAt: event.at };
  }
  return state;
}

function playbackSnapshot(state, fileModifiedAt, now) {
  // 正常连续播放可能几分钟没有新的状态/seek 日志。不能仅凭日志暂时不动丢弃进度。
  // 消费方必须再将 songId 对应的标题/歌手与实时 SMTC 会话匹配。
  if (!state || !Number.isFinite(fileModifiedAt) || fileModifiedAt <= 0 || now - state.observedAt > MAX_TRACK_AGE_MS || fileModifiedAt > now + 5000 || now < state.updatedAt - 5000) return null;
  let positionMs = state.positionMs + (state.playing ? Math.max(0, now - state.updatedAt) : 0);
  if (state.durationMs && positionMs > state.durationMs + 30000) return null;
  if (state.durationMs) positionMs = Math.min(positionMs, state.durationMs);
  return { songId: state.songId, positionMs: Math.max(0, positionMs), durationMs: state.durationMs,
    playing: state.playing, updatedAt: now, authoritative: true, source: "netease-log" };
}

function createNeteasePlayback({ onChange = () => {}, onError = () => {}, root, now = Date.now } = {}) {
  const directory = root || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Netease", "CloudMusic");
  const file = path.join(directory, "cloudmusic.elog");
  let state = null, offset = 0, modifiedAt = 0, identity = "", timer = null;
  let decoder = new StringDecoder("utf8"), remainder = "", lastSignature = "", initialized = false;
  let lastError = "";

  function poll() {
    try {
      const fd = fs.openSync(file, "r");
      try {
        const stat = fs.fstatSync(fd);
        const nextIdentity = stat.ino + ":" + stat.birthtimeMs;
        const reset = !initialized || stat.size < offset || identity !== nextIdentity || stat.size - offset > MAX_CHUNK;
        if (reset) {
          state = null;
          offset = Math.max(0, stat.size - INITIAL_BYTES);
          decoder = new StringDecoder("utf8");
          remainder = "";
          initialized = true;
        }
        identity = nextIdentity;
        modifiedAt = stat.mtimeMs;
        const length = Math.min(MAX_CHUNK, stat.size - offset);
        if (length > 0) {
          const bytes = Buffer.allocUnsafe(length);
          const actual = fs.readSync(fd, bytes, 0, length, offset);
          const startingInsideLine = reset && offset > 0;
          offset += actual;
          let text = remainder + decoder.write(decodeLogBytes(bytes.subarray(0, actual)));
          if (startingInsideLine) text = text.slice(text.indexOf("\n") + 1);
          const lines = text.split(/\r?\n/);
          remainder = lines.pop().slice(-MAX_CHUNK);
          for (const line of lines) state = reducePlaybackEvent(state, parsePlaybackLine(line), now());
        }
        lastError = "";
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error.code !== "ENOENT" && error.message !== lastError) { onError(error); lastError = error.message; }
      modifiedAt = 0;
    }
    const snapshot = playbackSnapshot(state, modifiedAt, now());
    const signature = snapshot ? JSON.stringify([state.songId, state.positionMs, state.playing, state.updatedAt, state.observedAt]) : "null";
    if (signature !== lastSignature) { lastSignature = signature; onChange(snapshot); }
  }

  function start() {
    if (timer) return;
    poll();
    timer = setInterval(poll, 500);
    timer.unref();
  }
  function stop() {
    clearInterval(timer); timer = null; state = null; modifiedAt = 0;
    initialized = false; offset = 0; identity = ""; remainder = ""; lastSignature = "";
    decoder = new StringDecoder("utf8");
  }
  // A confirmed seek has already appended a real log event. Read it now so
  // consumers do not wait for the next normal 500ms background poll.
  function refresh() {
    if (timer) poll();
    return playbackSnapshot(state, modifiedAt, now());
  }
  return { start, stop, refresh, getSnapshot: () => playbackSnapshot(state, modifiedAt, now()) };
}

module.exports = { createNeteasePlayback, decodeLogBytes, parsePlaybackLine, reducePlaybackEvent, playbackSnapshot };
