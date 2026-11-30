// Ordinary Node owns the per-launch broker; Electron is Low integrity here.
const path = require("node:path");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { createMediaBroker } = require("../media-broker");
const { createWallpaperBroker } = require("../wallpaper-broker");
const { createDesktopLayerBridge } = require("../desktop-layer-bridge");

async function launch(args = process.argv.slice(2), { spawnProcess = spawn, createBroker = createMediaBroker, createWallpaperService = createWallpaperBroker, createDesktopService = createDesktopLayerBridge } = {}) {
  if (process.versions.electron) throw new Error("请使用已安装的 Node.js 启动 scripts/launch.cjs。");
  const root = path.resolve(__dirname, "..");
  const electron = process.env.FELT_ELECTRON_EXE || path.join(root, "node_modules", "electron", "dist", "electron.exe");
  if (!fs.existsSync(electron)) throw new Error("未找到 Electron，请检查毛毡板安装目录。");
  const broker = await createBroker();
  let wallpapers = null;
  try { wallpapers = await createWallpaperService(); } catch (error) { console.warn("[wallpaper] unavailable:", error.message); }
  let desktopLayer = null, desktopLayerConfig = null;
  try {
    desktopLayer = await createDesktopService();
    if (desktopLayer) {
      desktopLayerConfig = await desktopLayer.listen();
      // listen() publishes the ephemeral loopback address and launch token;
      // the bridge instance itself only exposes its lifecycle methods.
      if (!desktopLayerConfig?.url || !desktopLayerConfig?.token) desktopLayerConfig = desktopLayer;
    }
  }
  catch (error) { await desktopLayer?.close?.(); desktopLayer = null; console.warn("[desktop-layer] unavailable:", error.message); }
  let child = null, closed = false;
  const close = async () => { if (closed) return; closed = true; await Promise.allSettled([broker.close(), wallpapers?.close(), desktopLayer?.close()]); };
  const env = { ...process.env, FELT_MEDIA_BROKER_URL: broker.url, FELT_MEDIA_BROKER_TOKEN: broker.token };
  delete env.FELT_WALLPAPER_BROKER_URL;
  delete env.FELT_WALLPAPER_BROKER_TOKEN;
  if (wallpapers) { env.FELT_WALLPAPER_BROKER_URL = wallpapers.url; env.FELT_WALLPAPER_BROKER_TOKEN = wallpapers.token; }
  delete env.FELT_DESKTOP_LAYER_URL;
  delete env.FELT_DESKTOP_LAYER_TOKEN;
  if (desktopLayerConfig?.url && desktopLayerConfig?.token) {
    env.FELT_DESKTOP_LAYER_URL = desktopLayerConfig.url;
    env.FELT_DESKTOP_LAYER_TOKEN = desktopLayerConfig.token;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const switches = args.filter(arg => arg.startsWith("--"));
  const entry = args.find(arg => !arg.startsWith("--")) || root;
  const electronArgs = [...switches.filter(arg => arg !== "--no-sandbox"), "--no-sandbox", path.resolve(root, entry)];
  const signalHandler = () => { child?.kill(); close().catch(() => {}); };
  process.once("SIGINT", signalHandler);
  process.once("SIGTERM", signalHandler);
  try {
    return await new Promise((resolve, reject) => {
      child = spawnProcess(electron, electronArgs, { cwd: root, env, windowsHide: true, shell: false, stdio: "inherit" });
      if (wallpapers && child.pid) wallpapers.setOwnerPid(child.pid);
      if (desktopLayer && child.pid) desktopLayer.setOwnerPid(child.pid);
      child.once("error", async error => { await close(); reject(error); });
      child.once("exit", async (code, signal) => { await close(); resolve(code ?? (signal ? 1 : 0)); });
    });
  } finally {
    await close();
    process.removeListener("SIGINT", signalHandler);
    process.removeListener("SIGTERM", signalHandler);
  }
}

if (require.main === module) {
  launch().then(code => { process.exitCode = code; }).catch(error => {
    const message = "毛毡板启动失败：" + error.message;
    try { fs.appendFileSync(path.join(__dirname, "../run-error.log"), new Date().toISOString() + " " + message + "\n", "utf8"); } catch {}
    console.error(message);
    process.exitCode = 1;
  });
}

module.exports = { launch };
