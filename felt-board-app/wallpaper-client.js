const http = require("node:http");
function createWallpaperClient({ url = process.env.FELT_WALLPAPER_BROKER_URL, token = process.env.FELT_WALLPAPER_BROKER_TOKEN } = {}) {
  let endpoint = null;
  try {
    const value = new URL(url);
    if (value.protocol === "http:" && value.hostname === "127.0.0.1" && /^\d+$/.test(value.port) && value.pathname === "/" &&
        !value.search && !value.hash && !value.username && !value.password && /^[a-f0-9]{64}$/.test(token || "")) endpoint = new URL("/wallpaper", value);
  } catch {}
  async function request(action, payload = {}) {
    if (!endpoint) return { ok: false, message: "请通过桌面快捷方式或 start.cmd 启动，才能使用壁纸库" };
    return new Promise(resolve => {
      let done = false, req;
      const finish = value => { if (done) return; done = true; clearTimeout(timer); req?.destroy(); resolve(value); };
      const timer = setTimeout(() => finish({ ok: false, message: "壁纸操作超时，请重试" }), 18000);
      const data = Buffer.from(JSON.stringify({ action, ...payload }));
      req = http.request(endpoint, { method: "POST", agent: false, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": data.length } }, response => {
        let text = "", bytes = 0;
        response.setEncoding("utf8");
        response.on("data", chunk => { bytes += Buffer.byteLength(chunk); if (bytes > 8 * 1024 * 1024) finish({ ok: false, message: "壁纸目录响应过大" }); else text += chunk; });
        response.on("error", () => finish({ ok: false, message: "壁纸连接中断，请重试" }));
        response.on("end", () => { try { const value = JSON.parse(text); if (response.statusCode !== 200 || typeof value.ok !== "boolean") throw Error(); finish(value); } catch { finish({ ok: false, message: "壁纸服务回应无效" }); } });
      });
      req.on("error", () => finish({ ok: false, message: "壁纸连接不可用，请通过正常入口重启毛毡板" }));
      req.end(data);
    });
  }
  return { available: !!endpoint, request };
}
module.exports = { createWallpaperClient };
