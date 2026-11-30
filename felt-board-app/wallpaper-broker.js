// High-integrity, per-launch local controller. The renderer never receives its token.
const http = require("node:http");
const crypto = require("node:crypto");
const path = require("node:path");
const LIMIT = 32768;

const ownKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
function validBounds(value) {
  return ownKeys(value, ["x", "y", "width", "height"]) && ["x", "y", "width", "height"].every(key => Number.isFinite(value[key])) &&
    value.x >= 0 && value.y >= 0 && value.width >= 1 && value.height >= 1 &&
    value.x + value.width <= 32768 && value.y + value.height <= 32768;
}
function validBody(body) {
  if (!body || typeof body !== "object") return false;
  if (["get", "refresh", "restore", "close", "state"].includes(body.action)) return ownKeys(body, ["action"]);
  if (body.action === "add") return ownKeys(body, ["action", "path"]) && typeof body.path === "string" && body.path.length <= 32000 && path.isAbsolute(body.path);
  if (body.action === "select") return ownKeys(body, ["action", "id"]) && (body.id === null || validId(body.id));
  if (body.action === "preference") return ownKeys(body, ["action", "id", "patch"]) && validId(body.id) &&
    body.patch && typeof body.patch === "object" && !Array.isArray(body.patch) && Object.keys(body.patch).length > 0 &&
    Object.keys(body.patch).every(key => ["favorite", "hidden"].includes(key) && typeof body.patch[key] === "boolean");
  const placement = ownKeys(body, ["open", "openVideo"].includes(body.action) ? ["action", "id", "parentHwnd", "bounds"] : ["action", "parentHwnd", "bounds"]) &&
    typeof body.parentHwnd === "string" && /^[1-9]\d{0,19}$/.test(body.parentHwnd) && validBounds(body.bounds);
  return placement && (body.action === "bounds" || (["open", "openVideo"].includes(body.action) && validId(body.id)));
}

async function createWallpaperBroker({ library, controller, token = crypto.randomBytes(32).toString("hex") } = {}) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid wallpaper broker token");
  library ||= require("./wallpaper-library").createWallpaperLibrary({ configPath: require("./runtime-paths").getRuntimePaths().wallpaperConfigFile });
  controller ||= require("./wallpaper-native").createWallpaperNative();
  let closed = false, loaded = false, refreshPromise = null;
  const sockets = new Set();
  const refresh = () => refreshPromise ||= library.refresh().then(state => { loaded = true; return state; }).finally(() => { refreshPromise = null; });
  const state = async () => loaded ? library.getState() : refresh();
  const authenticated = value => typeof value === "string" && /^Bearer [a-f0-9]{64}$/.test(value) &&
    crypto.timingSafeEqual(Buffer.from(value), Buffer.from("Bearer " + token));
  const server = http.createServer((request, response) => {
    const reply = (status, data) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify(data));
    };
    if (closed || request.socket.remoteAddress !== "127.0.0.1" || request.headers.origin !== undefined || !authenticated(request.headers.authorization)) {
      reply(403, { ok: false, message: "壁纸连接不可用" }); request.resume(); return;
    }
    if (request.method !== "POST" || request.url !== "/wallpaper") { reply(404, { ok: false }); request.resume(); return; }
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] || "")) { reply(415, { ok: false }); request.resume(); return; }
    if (request.headers["content-encoding"] || Number(request.headers["content-length"]) > LIMIT) { reply(413, { ok: false }); request.resume(); return; }
    let text = "", size = 0, rejected = false;
    request.setEncoding("utf8");
    request.on("data", chunk => { size += Buffer.byteLength(chunk); if (size > LIMIT) { rejected = true; reply(413, { ok: false }); } else text += chunk; });
    request.on("error", () => {});
    request.on("end", async () => {
      if (rejected || closed) return;
      let body;
      try { body = JSON.parse(text); } catch { reply(400, { ok: false }); return; }
      if (!validBody(body)) { reply(400, { ok: false, message: "壁纸请求参数无效" }); return; }
      try {
        let value;
        switch (body.action) {
          case "get": value = { ok: true, state: await state() }; break;
          case "refresh": value = { ok: true, state: await refresh() }; break;
          case "add": value = { ok: true, state: await library.addPath(body.path) }; loaded = true; break;
          case "preference": value = { ok: true, state: await library.setPreference(body.id, body.patch) }; break;
          case "restore": value = { ok: true, state: await library.restoreHidden() }; break;
          case "select": value = { ok: true, state: await library.select(body.id) }; break;
          case "state": value = { ok: true, state: controller.getState() }; break;
          case "close": value = await controller.close(); break;
          case "bounds": value = await controller.updateBounds({ parentHwnd: body.parentHwnd, bounds: body.bounds }); break;
          case "open": case "openVideo": {
            await state();
            const entry = library.getEntry(body.id);
            if (!entry || entry.mode !== (body.action === "openVideo" ? "video" : "scene") || !entry.available) { value = { ok: false, message: "该壁纸不是可播放的已登记本地项目" }; break; }
            value = await controller.open({ enginePath: library.getState().enginePath, playPath: entry.playPath, parentHwnd: body.parentHwnd, bounds: body.bounds });
            break;
          }
        }
        reply(200, value);
      } catch (error) { reply(200, { ok: false, message: String(error?.message || "壁纸操作失败").slice(0, 240) }); }
    });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 5000;
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    url: "http://127.0.0.1:" + server.address().port, token,
    setOwnerPid: pid => controller.setOwnerPid(pid),
    async close() {
      if (closed) return;
      closed = true;
      await controller.close().catch(() => {});
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
module.exports = { createWallpaperBroker, validBody, validBounds };
