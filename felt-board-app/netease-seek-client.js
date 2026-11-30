const http = require("node:http");
const { validSeekBody } = require("./media-broker");

function createNeteaseSeekClient({ url = process.env.FELT_MEDIA_BROKER_URL, token = process.env.FELT_MEDIA_BROKER_TOKEN, timeoutMs = 8500 } = {}) {
  let endpoint = null, stopped = false, running = false;
  const requests = new Set();
  try {
    const candidate = new URL(url);
    if (candidate.protocol === "http:" && candidate.hostname === "127.0.0.1" && /^\d+$/.test(candidate.port) &&
        candidate.pathname === "/" && !candidate.search && !candidate.hash && !candidate.username && !candidate.password && /^[a-f0-9]{64}$/.test(token || "")) endpoint = new URL("/seek", candidate);
  } catch {}
  function isAvailable() { return !stopped && endpoint !== null; }
  async function seek(positionMs, { songId, durationMs, isCurrent = () => true } = {}) {
    if (!isAvailable()) return { ok: false, error: "unavailable" };
    if (!validSeekBody({ positionMs, songId, durationMs })) return { ok: false, error: "invalid-position" };
    if (!isCurrent()) return { ok: false, error: "track-changed" };
    if (running) return { ok: false, error: "busy" };
    running = true;
    try {
      return await new Promise(resolve => {
        let done = false, request;
        const finish = value => {
          if (done) return;
          done = true;
          clearTimeout(deadline); clearInterval(guard);
          if (request) { requests.delete(request); request.destroy(); }
          resolve(value);
        };
        const deadline = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
        const guard = setInterval(() => { if (!isCurrent()) finish({ ok: false, error: "track-changed" }); }, 50);
        const data = Buffer.from(JSON.stringify({ positionMs, songId, durationMs }));
        request = http.request(endpoint, { method: "POST", agent: false, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": data.length } }, response => {
          let body = "", length = 0;
          response.setEncoding("utf8");
          response.on("data", chunk => { length += Buffer.byteLength(chunk); if (length > 4096) finish({ ok: false, error: "failed" }); else body += chunk; });
          response.on("error", () => finish({ ok: false, error: stopped ? "unavailable" : "failed" }));
          response.on("end", () => {
            if (!isCurrent()) { finish({ ok: false, error: "track-changed" }); return; }
            try {
              const value = JSON.parse(body);
              if (response.statusCode !== 200 || typeof value.ok !== "boolean") throw new Error();
              if (value.ok && (value.action !== "seek" || value.songId !== songId || value.acknowledgedBy !== "netease-log" ||
                  typeof value.positionMs !== "number" || !Number.isFinite(value.positionMs) || value.positionMs < 0 || value.positionMs > durationMs)) throw new Error();
              finish(value.ok ? value : { ok: false, error: typeof value.error === "string" ? value.error : "failed" });
            } catch { finish({ ok: false, error: "failed" }); }
          });
        });
        requests.add(request);
        request.on("error", () => finish({ ok: false, error: stopped ? "unavailable" : "failed" }));
        request.end(data);
      });
    } catch { return { ok: false, error: "failed" }; }
    finally { running = false; }
  }
  function stop() { stopped = true; for (const request of requests) request.destroy(); requests.clear(); }
  return { isAvailable, seek, stop, unavailableReason: endpoint ? null : "launcher-required" };
}

module.exports = { createNeteaseSeekClient };
