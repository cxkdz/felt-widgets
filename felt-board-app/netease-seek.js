// NetEase desktop's own orpheus web command; no injection or account data.
// Public format reference (independently implemented and verified on 3.1.43):
// https://github.com/TIANLI0/MediaDuet/blob/main/windows/core/src/handoff/Handoff.cpp
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { decodeLogBytes, parsePlaybackLine, reducePlaybackEvent, playbackSnapshot } = require("./netease-playback");

const LOG_LIMIT = 2 * 1024 * 1024;

function neteaseSeekUri(positionMs) {
  if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0) throw new Error("invalid-position");
  const payload = { cmd: "seek", value: Math.round(positionMs / 100) / 10 };
  return "orpheus://" + Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function createLogObserver(file, now) {
  let offset = 0, identity = null, state = null, modifiedAt = 0;
  let remainder = "";
  const decoder = new StringDecoder("utf8");
  function read() {
    const events = [];
    const fd = fs.openSync(file, "r");
    try {
      const stat = fs.fstatSync(fd);
      const fileIdentity = stat.ino + ":" + stat.birthtimeMs;
      const first = identity === null;
      if (!first && (identity !== fileIdentity || stat.size < offset || stat.size - offset > LOG_LIMIT)) throw new Error("log-unavailable");
      identity = fileIdentity;
      if (first) offset = Math.max(0, stat.size - LOG_LIMIT);
      const beginsInsideLine = first && offset > 0;
      modifiedAt = stat.mtimeMs;
      const bytes = Buffer.alloc(stat.size - offset);
      const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
      offset += count;
      let text = remainder + decoder.write(decodeLogBytes(bytes.subarray(0, count)));
      if (beginsInsideLine) text = text.slice(text.indexOf("\n") + 1);
      const lines = text.split(/\r?\n/);
      remainder = lines.pop().slice(-LOG_LIMIT);
      for (const line of lines) {
        const event = parsePlaybackLine(line);
        state = reducePlaybackEvent(state, event, now());
        if (event) events.push(event);
      }
      return { events, state, snapshot: playbackSnapshot(state, modifiedAt, now()) };
    } finally { fs.closeSync(fd); }
  }
  return { read };
}

function createNeteaseSeek({
  executable = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "C:\\Program Files"]
    .filter(Boolean).map(root => path.join(root, "Netease", "CloudMusic", "cloudmusic.exe")).find(file => fs.existsSync(file)) || null,
  logFile = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Netease", "CloudMusic", "cloudmusic.elog"),
  spawnProcess = spawn, dispatchUri = null, timeoutMs = 6500, pollMs = 100, now = Date.now,
} = {}) {
  let stopped = false, running = false, child = null;
  function isAvailable() { return !stopped && process.platform === "win32" && process.arch === "x64" &&
    (typeof dispatchUri === "function" || (!!executable && fs.existsSync(executable))) && fs.existsSync(logFile); }

  async function seek(positionMs, { songId, durationMs, isCurrent = () => true } = {}) {
    if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0 ||
        typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 24 * 3600 * 1000) return { ok: false, error: "invalid-position" };
    if (!/^\d{1,16}$/.test(String(songId || ""))) return { ok: false, error: "track-changed" };
    if (!isAvailable()) return { ok: false, error: "unavailable" };
    if (running) return { ok: false, error: "busy" };
    running = true;
    try {
      const observer = createLogObserver(logFile, now);
      const initial = observer.read();
      if (!isCurrent() || initial.snapshot?.songId !== String(songId)) return { ok: false, error: "track-changed" };
      // The protocol has no song-id argument. Recheck the newest log immediately
      // before dispatch and require the same track throughout acknowledgement.
      const latest = observer.read();
      if (!isCurrent() || latest.snapshot?.songId !== String(songId)) return { ok: false, error: "track-changed" };
      const pid = latest.state.pid;
      const bounded = Math.min(positionMs, durationMs);
      const targetMs = Math.floor(bounded / 100) * 100;
      let launchError = null;
      const started = now();
      const deadline = started + timeoutMs;
      const uri = neteaseSeekUri(targetMs);
      if (typeof dispatchUri === "function") {
        // Shell dispatch can itself stall. Observe its rejection without
        // awaiting it so the independent acknowledgement deadline still wins.
        try { Promise.resolve(dispatchUri(uri)).catch(error => { launchError = error || new Error("Protocol dispatch failed"); }); }
        catch (error) { launchError = error || new Error("Protocol dispatch failed"); }
      } else {
        child = spawnProcess(executable, ["--webcmd=" + uri], { windowsHide: true, shell: false, stdio: "ignore" });
        child.on("error", error => { launchError = error; });
      }
      while (now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, pollMs));
        if (stopped) return { ok: false, error: "unavailable" };
        if (launchError) return { ok: false, error: "failed" };
        const current = observer.read();
        if (!isCurrent() || current.snapshot?.songId !== String(songId) || current.state?.pid !== pid) return { ok: false, error: "track-changed" };
        if (current.events.some(event => (event.type === "track" && event.songId !== String(songId)) || (event.type === "exit" && event.pid === pid))) return { ok: false, error: "track-changed" };
        const acknowledgement = current.events.find(event => event.type === "seek" && event.pid === pid && event.at >= started - 1000 && Math.abs(event.positionMs - targetMs) < 150);
        if (acknowledgement) {
          const acknowledgedAtMs = now();
          return { ok: true, action: "seek", songId: String(songId), positionMs: acknowledgement.positionMs, acknowledgedBy: "netease-log",
            acknowledgedAtMs, logEventAtMs: acknowledgement.at, elapsedMs: Math.max(0, acknowledgedAtMs - started) };
        }
      }
      return { ok: false, error: "timeout", launchExitCode: child?.exitCode ?? null, launchSignal: child?.signalCode ?? null };
    } catch { return { ok: false, error: "failed" }; }
    finally {
      // This is only our one-shot launcher, never the existing music process.
      if (child && child.exitCode === null) child.kill();
      child = null;
      running = false;
    }
  }

  function stop() { stopped = true; if (child && child.exitCode === null) child.kill(); child = null; }
  return { isAvailable, seek, stop };
}

module.exports = { createNeteaseSeek, neteaseSeekUri };
