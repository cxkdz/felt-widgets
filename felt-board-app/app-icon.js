// App 图标回退：当媒体会话没有专辑封面时，用该播放器 exe 的图标当封面。
// SMTC 会话不带 exe 路径，这里用 Windows 进程查询按 AppUserModelId/displayName 找进程路径，
// 再用 Electron 的 app.getFileIcon() 取图标。纯只读，不访问账号/媒体内容。
const { execFile } = require("node:child_process");
const path = require("node:path");

// AppUserModelId / displayName → 可能的进程名（小写）。覆盖主流音乐 App + 常见电台。
const APP_HINTS = {
  "cloudmusic.exe": ["cloudmusic"], "网易云音乐": ["cloudmusic"],
  "qqmusic.exe": ["qqmusic"], "QQMusic.exe": ["qqmusic"], "QQ音乐": ["qqmusic"], "QQ 音乐": ["qqmusic"],
  "kugou.exe": ["kugou"], "kugoumusic": ["kugou"], "com.kugou.kugou": ["kugou"], "酷狗音乐": ["kugou"],
  "kuwo.exe": ["kuwo"], "kuwomusic": ["kuwo"], "酷我音乐": ["kuwo"],
  "migu.exe": ["migu"], "咪咕音乐": ["migu"],
  "com.mineradio.desktop": ["mineradio"], "Mineradio": ["mineradio"],
  "MSEdge": ["msedge"], "Microsoft Edge": ["msedge"],
  "com.bilibili.bilibiliPC": ["bilibili"], "哔哩哔哩": ["bilibili"],
};

function hintsFor(appId, displayName) {
  const out = [];
  for (const key of [appId, displayName]) {
    if (!key) continue;
    const hit = APP_HINTS[String(key)];
    if (hit) out.push(...hit);
    // 通用兜底：取 id 里最后一段或名字本身
    let tail = String(key).split(/[.\\/]/).pop().replace(/\.exe$/i, "").toLowerCase();
    // 过滤无意义段（com/desktop/exe 等），避免拿 "desktop" 去误匹配别的进程
    if (["com", "desktop", "exe", "app", "www", "http", "https", "音乐", "music"].includes(tail)) tail = "";
    if (tail && tail.length > 2 && !out.includes(tail)) out.push(tail);
  }
  return [...new Set(out)].slice(0, 4);
}

// 用 PowerShell 查进程路径（只读）。返回第一条匹配到的 exe 路径。
function findProcessPath(hints) {
  if (!hints.length) return Promise.resolve(null);
  const names = hints.map(h => h.replace(/[^\w.-]/g, "")).filter(Boolean);
  if (!names.length) return Promise.resolve(null);
  const filter = names.map(n => `$_.ProcessName -ieq '${n}'`).join(" -or ");
  const script = `Get-Process -ErrorAction SilentlyContinue | Where-Object { ${filter} } | Select-Object -First 1 -ExpandProperty Path`;
  return new Promise(resolve => {
    execFile("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, timeout: 6000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const p = String(stdout).trim().split(/\r?\n/)[0];
      resolve(p && /\.exe$/i.test(p) ? p : null);
    });
  });
}

// 取 App 图标 dataURL（带缓存，按 appId+displayName）。失败返回 null，不影响主功能。
function createAppIconProvider(app) {
  const cache = new Map();
  const inflight = new Map();
  return async function appIconFor(appId, displayName) {
    const key = String(appId || "") + "|" + String(displayName || "");
    if (cache.has(key)) return cache.get(key);
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      try {
        const exe = await findProcessPath(hintsFor(appId, displayName));
        if (!exe) throw new Error("no exe");
        const icon = await app.getFileIcon(exe, { size: "normal" });
        if (icon.isEmpty()) throw new Error("empty icon");
        const data = "data:image/png;base64," + icon.toPNG().toString("base64");
        cache.set(key, data);
        return data;
      } catch {
        cache.set(key, null);
        return null;
      } finally { inflight.delete(key); }
    })();
    inflight.set(key, job);
    return job;
  };
}

module.exports = { createAppIconProvider, hintsFor };
