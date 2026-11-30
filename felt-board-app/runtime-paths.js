// Keep installed user data outside the immutable application resources.
const path = require("node:path");

function getRuntimePaths({ env = process.env, appDir = __dirname, pathApi = path } = {}) {
  const configured = typeof env.FELT_DATA_DIR === "string" ? env.FELT_DATA_DIR.trim() : "";
  if (configured && !pathApi.isAbsolute(configured)) throw new Error("FELT_DATA_DIR must be an absolute path");
  const installed = !!configured;
  const dataDir = installed ? pathApi.normalize(configured) : appDir;
  return {
    installed,
    appDir,
    dataDir,
    configDir: dataDir,
    rendererDir: pathApi.join(dataDir, "renderer"),
    userData: installed ? pathApi.join(dataDir, "chromium") : null,
    fallbackUserData: pathApi.join(dataDir, installed ? "chromium-fallback" : ".userdata"),
    logFile: pathApi.join(dataDir, "run-error.log"),
    selfTestLogFile: pathApi.join(dataDir, "selftest.log"),
    wallpaperConfigFile: pathApi.join(dataDir, "wallpaper-library.json"),
  };
}

function getLauncherShortcut({ env = process.env, appDir = __dirname, pathApi = path } = {}) {
  const launcher = typeof env.FELT_LAUNCHER_EXE === "string" ? env.FELT_LAUNCHER_EXE.trim() : "";
  if (launcher) {
    if (!pathApi.isAbsolute(launcher)) throw new Error("FELT_LAUNCHER_EXE must be an absolute path");
    return {
      target: pathApi.normalize(launcher),
      args: "",
      cwd: pathApi.dirname(launcher),
      icon: pathApi.normalize(launcher),
      description: "毛毡板桌面（双击启动）",
    };
  }
  return {
    target: pathApi.join(env.WINDIR || "C:\\Windows", "System32", "wscript.exe"),
    args: '//nologo "' + pathApi.join(appDir, "start.vbs") + '"',
    cwd: appDir,
    icon: pathApi.join(appDir, "assets", "tray.ico"),
    description: "毛毡板桌面（双击启动）",
  };
}

module.exports = { getRuntimePaths, getLauncherShortcut };
