// A per-launch, authenticated loopback bridge for one media operation only.
const http = require("node:http");
const crypto = require("node:crypto");

const BODY_LIMIT = 2048;
function validSeekBody(body) {
  return !!body && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).length === 3 && Object.keys(body).every(key => ["positionMs", "songId", "durationMs"].includes(key)) &&
    typeof body.positionMs === "number" && Number.isFinite(body.positionMs) && body.positionMs >= 0 &&
    typeof body.songId === "string" && /^\d{1,16}$/.test(body.songId) &&
    typeof body.durationMs === "number" && Number.isFinite(body.durationMs) && body.durationMs > 0 && body.durationMs <= 86400000;
}

async function createMediaBroker({ seeker = require("./netease-seek").createNeteaseSeek(), token = crypto.randomBytes(32).toString("hex") } = {}) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid media broker token");
  let closed = false;
  const pending = new Set();
  const sockets = new Set();
  const authorized = value => typeof value === "string" && /^Bearer [a-f0-9]{64}$/.test(value) &&
    crypto.timingSafeEqual(Buffer.from(value), Buffer.from("Bearer " + token));
  const server = http.createServer(async (request, response) => {
    const reply = (status, body) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify(body));
    };
    if (closed) { reply(503, { ok: false, error: "unavailable" }); return; }
    if (request.socket.remoteAddress !== "127.0.0.1" || request.headers.origin !== undefined || !authorized(request.headers.authorization)) {
      reply(403, { ok: false, error: "forbidden" }); request.resume(); return;
    }
    if (request.method !== "POST" || request.url !== "/seek") { reply(404, { ok: false, error: "not-found" }); request.resume(); return; }
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] || "")) { reply(415, { ok: false, error: "content-type" }); request.resume(); return; }
    if (request.headers["content-encoding"] || Number(request.headers["content-length"]) > BODY_LIMIT) { reply(413, { ok: false, error: "too-large" }); request.resume(); return; }
    let bytes = 0, text = "", oversize = false;
    request.setEncoding("utf8");
    request.on("data", chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > BODY_LIMIT) { oversize = true; reply(413, { ok: false, error: "too-large" }); return; }
      text += chunk;
    });
    request.on("error", () => {});
    request.on("end", async () => {
      if (oversize || closed || response.destroyed) return;
      let body;
      try { body = JSON.parse(text); } catch { reply(400, { ok: false, error: "invalid-json" }); return; }
      if (!validSeekBody(body)) { reply(400, { ok: false, error: "invalid-position" }); return; }
      if (!seeker.isAvailable()) { reply(503, { ok: false, error: "unavailable" }); return; }
      const operation = { active: true };
      pending.add(operation);
      response.once("close", () => { operation.active = false; });
      try {
        const result = await seeker.seek(body.positionMs, { songId: body.songId, durationMs: body.durationMs,
          isCurrent: () => !closed && operation.active && !response.destroyed });
        reply(200, result);
      } catch { reply(500, { ok: false, error: "failed" }); }
      finally { operation.active = false; pending.delete(operation); }
    });
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const url = "http://127.0.0.1:" + server.address().port;
  async function close() {
    if (closed) return;
    closed = true;
    for (const operation of pending) operation.active = false;
    seeker.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
  return { url, token, close };
}

module.exports = { createMediaBroker, validSeekBody };
