// Send transport commands to one exact Windows media session, never global media keys.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const SYSTEM_MEDIA_HELPER_PATH = path.join(__dirname, "native", "system-media", "control", "felt-media-bridge.exe");
const MAX_POSITION_MS = 922337203685; // Whole milliseconds that fit Windows TimeSpan ticks.

const MEDIA_ACTION_CAPABILITIES = Object.freeze({
  play: "canPlay", pause: "canPause", next: "canSkipNext", previous: "canSkipPrevious",
});

function createSystemMediaControl({
  helperPath = SYSTEM_MEDIA_HELPER_PATH,
  runFile = execFile,
} = {}) {
  let child = null;
  let stopped = false;
  let running = false;

  function isAvailable() {
    return !stopped && process.platform === "win32" && process.arch === "x64" && fs.existsSync(helperPath);
  }

  async function control(action, sessionId) {
    if (!Object.hasOwn(MEDIA_ACTION_CAPABILITIES, action)) return { ok: false, error: "invalid-action" };
    return execute(action, sessionId, ["--control", action, "--session", sessionId]);
  }

  async function seek(positionMs, sessionId, trackIdentity, durationMs) {
    if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0 ||
        typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0 || durationMs > MAX_POSITION_MS) {
      return { ok: false, error: "invalid-position" };
    }
    try {
      const track = JSON.parse(trackIdentity);
      if (typeof trackIdentity !== "string" || trackIdentity.length > 16384 || !Array.isArray(track) || track.length !== 3 ||
          !track.every(value => typeof value === "string" && value.length <= 4096) || !track[0]) throw new Error();
    } catch { return { ok: false, error: "track-changed" }; }
    positionMs = Math.min(positionMs, durationMs);
    return execute("seek", sessionId, ["--seek", String(positionMs), "--session", sessionId, "--track", trackIdentity, "--duration", String(durationMs)], { trackIdentity, durationMs });
  }

  async function execute(action, sessionId, args, seekRequest = null) {
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512) return { ok: false, error: "no-session" };
    if (!isAvailable()) return { ok: false, error: "unavailable" };
    if (running) return { ok: false, error: "busy" };
    running = true;
    try {
      return await new Promise(resolve => {
        child = runFile(helperPath, args, {
          windowsHide: true, shell: false, encoding: "utf8", timeout: 7500, maxBuffer: 64 * 1024,
        }, (error, stdout) => {
          child = null;
          if (stopped) { resolve({ ok: false, error: "unavailable" }); return; }
          if (error?.killed) { resolve({ ok: false, error: "timeout" }); return; }
          try {
            const result = JSON.parse(String(stdout || "").replace(/^\uFEFF/, "").trim());
            if (typeof result.ok !== "boolean" || result.action !== action || result.sessionId !== sessionId) throw new Error("Invalid media control response");
            if (seekRequest && result.trackIdentity !== seekRequest.trackIdentity) throw new Error("Invalid media seek target");
            if (result.ok && seekRequest && (typeof result.positionMs !== "number" || !Number.isFinite(result.positionMs) || result.positionMs < 0 || result.positionMs > seekRequest.durationMs)) throw new Error("Invalid media seek result");
            if (result.ok && !error) resolve({ ok: true, action, sessionId, ...(seekRequest ? { positionMs: result.positionMs } : {}) });
            else resolve({ ok: false, action, sessionId, error: typeof result.error === "string" ? result.error : "failed" });
          } catch { resolve({ ok: false, action, sessionId, error: error?.code === "ENOENT" ? "unavailable" : "failed" }); }
        });
      });
    } catch { return { ok: false, action, sessionId, error: "failed" }; }
    finally { running = false; }
  }

  function stop() {
    stopped = true;
    if (child) child.kill();
    child = null;
  }

  return { isAvailable, control, seek, stop };
}

module.exports = { createSystemMediaControl, MEDIA_ACTION_CAPABILITIES, SYSTEM_MEDIA_HELPER_PATH };
