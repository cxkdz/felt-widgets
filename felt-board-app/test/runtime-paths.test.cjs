const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { getRuntimePaths, getLauncherShortcut } = require("../runtime-paths");
const pathApi = path.win32;
const appDir = "C:\\Program Files\\毛毡板\\resources\\app";
const dataDir = "C:\\Users\\Example\\AppData\\LocalLow\\FeltBoard";

test("开发态路径保持源码目录布局且不强制覆盖 Chromium userData", () => {
  const runtime = getRuntimePaths({ env: {}, appDir, pathApi });
  assert.equal(runtime.installed, false);
  assert.equal(runtime.dataDir, appDir);
  assert.equal(runtime.rendererDir, pathApi.join(appDir, "renderer"));
  assert.equal(runtime.configDir, appDir);
  assert.equal(runtime.userData, null);
  assert.equal(runtime.fallbackUserData, pathApi.join(appDir, ".userdata"));
  assert.equal(runtime.logFile, pathApi.join(appDir, "run-error.log"));
  assert.equal(runtime.wallpaperConfigFile, pathApi.join(appDir, "wallpaper-library.json"));
});

test("安装态资源镜像与所有可写配置和日志落到独立用户数据根", () => {
  const runtime = getRuntimePaths({ env: { FELT_DATA_DIR: dataDir }, appDir, pathApi });
  assert.equal(runtime.installed, true);
  assert.equal(runtime.appDir, appDir);
  assert.equal(runtime.dataDir, dataDir);
  assert.equal(runtime.rendererDir, pathApi.join(dataDir, "renderer"));
  assert.equal(runtime.configDir, dataDir);
  assert.equal(runtime.userData, pathApi.join(dataDir, "chromium"));
  assert.equal(runtime.fallbackUserData, pathApi.join(dataDir, "chromium-fallback"));
  assert.equal(runtime.logFile, pathApi.join(dataDir, "run-error.log"));
  assert.equal(runtime.selfTestLogFile, pathApi.join(dataDir, "selftest.log"));
  assert.equal(runtime.wallpaperConfigFile, pathApi.join(dataDir, "wallpaper-library.json"));
  assert.throws(() => getRuntimePaths({ env: { FELT_DATA_DIR: "relative" }, appDir, pathApi }), /absolute/);
});

test("安装态桌面快捷方式始终指向普通 Node 父进程的原生启动器", () => {
  const launcher = "C:\\Program Files\\毛毡板\\FeltBoard.exe";
  const shortcut = getLauncherShortcut({ env: { FELT_LAUNCHER_EXE: launcher }, appDir, pathApi });
  assert.equal(shortcut.target, launcher);
  assert.equal(shortcut.args, "");
  assert.equal(shortcut.cwd, pathApi.dirname(launcher));
  assert.equal(shortcut.icon, launcher);
  assert.doesNotMatch(shortcut.description, /SmartScreen/);
  assert.throws(() => getLauncherShortcut({ env: { FELT_LAUNCHER_EXE: "FeltBoard.exe" }, appDir, pathApi }), /absolute/);
});

test("开发态快捷方式继续使用隐藏 VBS/Node 启动链", () => {
  const shortcut = getLauncherShortcut({ env: { WINDIR: "D:\\Windows" }, appDir, pathApi });
  assert.equal(shortcut.target, "D:\\Windows\\System32\\wscript.exe");
  assert.equal(shortcut.args, '//nologo "' + appDir + '\\start.vbs"');
  assert.equal(shortcut.cwd, appDir);
  assert.equal(shortcut.icon, pathApi.join(appDir, "assets", "tray.ico"));
});
