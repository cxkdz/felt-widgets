// Installed smoke test. Run only through the ordinary-Node distribution launcher
// with a separate FELT_DATA_DIR. Reports contain booleans/counts, never media,
// widget content, broker credentials, desktop screenshots, or user file names.
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { app, BrowserWindow } = require("electron");
const { getRuntimePaths } = require("../runtime-paths");
const paths = getRuntimePaths();
const report = { version: 1, passed: false, checks: {}, counts: { failures: 0, staticConsoleErrors: 0, preloadErrors: 0, mainFrameErrors: 0, rendererCrashes: 0 } };
const reportFile = path.join(paths.dataDir, "distribution-selftest.json");
const stateFile = path.join(paths.dataDir, "distribution-selftest-state.json");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = (name, value) => { report.checks[name] = !!value; if (!value) throw new Error(name); };
let finished = false, mediaReady = false, mediaBackendErrors = 0, isolatedDataConfirmed = false;

function fileCount(root) {
  let count = 0;
  try { for (const entry of fs.readdirSync(root, { withFileTypes: true })) count += entry.isDirectory() && !entry.isSymbolicLink() ? fileCount(path.join(root, entry.name)) : Number(entry.isFile()); } catch {}
  return count;
}

function brokerRequest(prefix, endpoint, body) {
  return new Promise(resolve => {
    const url = process.env[prefix + "_URL"], token = process.env[prefix + "_TOKEN"];
    if (!url || !token) return resolve(null);
    const data = JSON.stringify(body);
    let settled = false;
    const finish = result => { if (!settled) { settled = true; resolve(result); } };
    const request = http.request(url + endpoint, { method: "POST", timeout: 7000,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, response => {
      let text = "";
      response.on("data", bytes => { text += bytes; if (text.length > 32768) request.destroy(); });
      response.on("end", () => { try { finish({ status: response.statusCode, body: JSON.parse(text) }); } catch { finish(null); } });
    });
    request.on("error", () => finish(null));
    request.on("timeout", () => { request.destroy(); finish(null); });
    request.end(data);
  });
}

async function waitFor(callback, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await callback(); if (result) return result; await delay(100); }
  return null;
}

function writeReport() {
  if (!isolatedDataConfirmed) return;
  try { fs.mkdirSync(paths.dataDir, { recursive: true }); fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), "utf8"); } catch {}
}

function finish(code) {
  if (finished) return;
  finished = true;
  report.counts.mediaBackendErrors = mediaBackendErrors;
  report.counts.finalNativeCacheFiles = fileCount(process.env.DOTNET_BUNDLE_EXTRACT_BASE_DIR || path.join(paths.dataDir, "native-cache"));
  writeReport();
  process.exitCode = code;
  // Preserve main.js's normal media/native shutdown before forcing an exit code.
  app.once("will-quit", () => app.exit(code));
  setTimeout(() => app.exit(code), 12000).unref();
  app.quit();
}

function fixtureBitmap() {
  const bitmap = Buffer.alloc(70);
  bitmap.write("BM"); bitmap.writeUInt32LE(70, 2); bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14); bitmap.writeInt32LE(2, 18); bitmap.writeInt32LE(2, 22);
  bitmap.writeUInt16LE(1, 26); bitmap.writeUInt16LE(24, 28); bitmap.writeUInt32LE(16, 34);
  Buffer.from([180, 200, 220, 100, 150, 200, 0, 0, 100, 150, 200, 180, 200, 220, 0, 0]).copy(bitmap, 54);
  return bitmap;
}

async function run(previous) {
  await app.whenReady();
  const board = await waitFor(() => BrowserWindow.getAllWindows().find(window => !window.isDestroyed() && /\/renderer\/index\.html$/.test(window.webContents.getURL())));
  check("mainWindowCreated", board);
  const evaluate = source => board.webContents.executeJavaScript(source, true);
  check("rendererAndPreloadReady", await waitFor(() => evaluate("document.readyState === 'complete' && !!window.felt && typeof window.felt.loadLayout === 'function' && document.querySelectorAll('.item').length > 0").catch(() => false)));
  check("installedChromiumDataPath", app.getPath("userData") === paths.userData);
  check("staticRendererFromUserMirror", board.webContents.getURL().includes("/renderer/index.html"));
  const runNumber = Number.isInteger(previous?.run) ? previous.run + 1 : 1;
  report.counts.run = runNumber;
  report.checks.restartPersistenceVerified = false;
  if (runNumber > 1) {
    const prior = await evaluate("window.felt.loadLayout()");
    check("previousLayoutPersisted", prior?.distributionSelftest?.run === runNumber - 1);
    check("previousPhotoPersisted", typeof prior?.distributionSelftest?.photo === "string" && /^photos\/p[a-z0-9]+\.bmp$/.test(prior.distributionSelftest.photo) && fs.existsSync(path.join(paths.rendererDir, prior.distributionSelftest.photo)));
    const priorMap = await evaluate("window.felt.loadMapPhotos()");
    check("previousMapPersisted", priorMap?.["110000"]?.[0] === "photos/map/distribution-selftest.bmp");
    report.checks.restartPersistenceVerified = true;
  }

  const fixtures = path.join(paths.dataDir, "selftest-fixtures"); fs.mkdirSync(fixtures, { recursive: true });
  const fixture = path.join(fixtures, "distribution-selftest.bmp"); fs.writeFileSync(fixture, fixtureBitmap());
  const photo = await evaluate("window.felt.importPhoto(" + JSON.stringify(fixture) + ")");
  check("photoImportedThroughPreloadIPC", typeof photo === "string" && /^photos\/p[a-z0-9]+\.bmp$/.test(photo) && fs.existsSync(path.join(paths.rendererDir, photo)));
  check("importedPhotoLoadsThroughFileURL", await evaluate("new Promise(resolve => { const image = new Image(); image.onload = () => resolve(image.naturalWidth === 2 && image.naturalHeight === 2); image.onerror = () => resolve(false); image.src = " + JSON.stringify(photo) + "; })"));
  await evaluate("(() => { LAYOUT.distributionSelftest = " + JSON.stringify({ run: runNumber, photo }) + "; window.felt.saveLayout(LAYOUT); return true; })()");
  check("layoutSavedThroughPreloadIPC", await waitFor(async () => (await evaluate("window.felt.loadLayout()"))?.distributionSelftest?.run === runNumber, 5000));

  const china = JSON.parse(await evaluate("window.felt.readData('china.json')"));
  const province = JSON.parse(await evaluate("window.felt.readData('330000_full.json')"));
  report.counts.provinceFeatures = Array.isArray(china.features) ? china.features.length : 0;
  report.counts.cityFeatures = Array.isArray(province.features) ? province.features.length : 0;
  check("bundledMapBoundariesReadable", report.counts.provinceFeatures >= 30 && report.counts.cityFeatures > 0);
  fs.mkdirSync(path.join(paths.rendererDir, "photos", "map"), { recursive: true });
  fs.copyFileSync(fixture, path.join(paths.rendererDir, "photos", "map", "distribution-selftest.bmp"));
  await evaluate("window.felt.saveMapPhotos({'110000':['photos/map/distribution-selftest.bmp']})");
  check("mapPhotosSavedThroughPreloadIPC", (await evaluate("window.felt.loadMapPhotos()"))?.["110000"]?.[0] === "photos/map/distribution-selftest.bmp");
  check("mapFixturePhotoLoads", await evaluate("new Promise(resolve => { const image = new Image(); image.onload = () => resolve(image.naturalWidth === 2); image.onerror = () => resolve(false); image.src = 'photos/map/distribution-selftest.bmp'; })"));

  const seek = await brokerRequest("FELT_MEDIA_BROKER", "/seek", {});
  check("authenticatedMediaBrokerConnected", seek?.status === 400 && seek.body?.error === "invalid-position");
  const wallpaper = await brokerRequest("FELT_WALLPAPER_BROKER", "/wallpaper", { action: "state" });
  check("authenticatedWallpaperBrokerConnected", wallpaper?.status === 200 && wallpaper.body?.ok === true);
  const desktop = await waitFor(async () => { const value = await brokerRequest("FELT_DESKTOP_LAYER", "/desktop-layer", { mode: "check" }); return value?.body?.ok && value.body.attached ? value.body : null; });
  check("authenticatedDesktopBrokerAttached", desktop);
  const overlay = await waitFor(() => BrowserWindow.getAllWindows().find(window => !window.isDestroyed() && /\/renderer\/input-overlay\.html$/.test(window.webContents.getURL())));
  check("inputOverlayCreated", overlay);
  const native = require("../desktop-layer-bridge").createWindowsNative();
  const windowHandle = window => window.getNativeWindowHandle().readBigUInt64LE(0);
  check("actualWorkerWParentAttached", String(native.getParent(windowHandle(board))) === desktop.host && desktop.host !== "0");
  check("actualInputOverlayParentAttached", await waitFor(() => native.getParent(windowHandle(overlay)) === native.findProgman() && native.getParent(windowHandle(overlay)) !== 0n));
  check("windowsVisibleInDesktopLayer", board.isVisible() && overlay.isVisible());

  check("realSystemMediaBackendReady", await waitFor(() => mediaReady, 18000));
  const ownHelper = require("../system-media-control").SYSTEM_MEDIA_HELPER_PATH;
  check("selfContainedControlHelperIncluded", fs.existsSync(ownHelper));
  check("selfContainedControlHelperRuns", await new Promise(resolve => execFile(ownHelper, ["--control", "invalid", "--session", "distribution-selftest"], { windowsHide: true, timeout: 18000, maxBuffer: 4096 }, (error, stdout) => {
    try { const result = JSON.parse(stdout.trim()); resolve(error?.code === 1 && result.ok === false && result.error === "invalid-action"); } catch { resolve(false); }
  })));
  await delay(250);
  check("rendererStaticLoadHasNoFailures", report.counts.preloadErrors === 0 && report.counts.mainFrameErrors === 0 && report.counts.rendererCrashes === 0 && report.counts.staticConsoleErrors === 0);
  fs.writeFileSync(stateFile, JSON.stringify({ run: runNumber }), "utf8");
  report.passed = true;
  finish(0);
}

try {
  check("explicitInstalledDataRoot", paths.installed && path.isAbsolute(paths.dataDir));
  const appRoot = path.resolve(__dirname, "..");
  check("dataOutsideApplicationResources", paths.dataDir !== appRoot && !paths.dataDir.startsWith(appRoot + path.sep));
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  check("isolatedOrPriorSelftestData", !!previous?.run || (!fs.existsSync(path.join(paths.rendererDir, "layout.json")) && !fs.existsSync(path.join(paths.rendererDir, "mapdata", "photo-map.json")) && fileCount(path.join(paths.rendererDir, "photos")) === 0));
  isolatedDataConfirmed = true;
  const cache = process.env.DOTNET_BUNDLE_EXTRACT_BASE_DIR || "";
  check("privateNativeExtractionDirectory", path.isAbsolute(cache) && path.resolve(cache).startsWith(path.resolve(paths.dataDir) + path.sep));
  report.counts.initialNativeCacheFiles = fileCount(cache);
  report.checks.startedWithEmptyNativeCache = report.counts.initialNativeCacheFiles === 0;
  // Redirect optional local widgets/NetEase log discovery into this test root.
  const testHome = path.join(paths.dataDir, "selftest-home");
  process.env.USERPROFILE = testHome; process.env.HOME = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, "AppData", "Local");
  process.env.APPDATA = path.join(testHome, "AppData", "Roaming");
  for (const directory of [testHome, process.env.LOCALAPPDATA, process.env.APPDATA]) fs.mkdirSync(directory, { recursive: true });
  // Keep the real bundled backend/handshake while hiding all actual session
  // metadata from main.js and the renderer. No transport commands are sent.
  const sessions = require("windows-media-sessions");
  const originalCreateManager = sessions.createSessionManager;
  sessions.createSessionManager = (...args) => {
    const manager = originalCreateManager(...args);
    manager.on("error", () => mediaBackendErrors++);
    manager.getAllSessions = async () => { await manager.waitForReady(15000); mediaReady = true; return []; };
    manager.onSessionsChanged = callback => { manager.start(); const wrapped = () => callback([]); manager.on("sessionsChanged", wrapped); return () => manager.off("sessionsChanged", wrapped); };
    return manager;
  };
  report.checks.mediaMetadataMasked = true;
  app.on("web-contents-created", (_event, contents) => {
    contents.on("preload-error", () => report.counts.preloadErrors++);
    contents.on("render-process-gone", () => report.counts.rendererCrashes++);
    contents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) report.counts.mainFrameErrors++; });
    contents.on("console-message", (_event, level, message, _line, source) => {
      if (typeof level === "object") { source = level.sourceId; message = level.message; level = level.level === "error" ? 3 : 0; }
      if (level < 3 || !String(source).startsWith("file:")) return;
      // Clean installs intentionally show placeholders until photos are added.
      if (/photos[\\/][1-4]\.jpg(?:$|\?)/.test(String(source))) return;
      if (/Failed to load resource/.test(String(message)) && /photos/.test(String(source))) return;
      report.counts.staticConsoleErrors++;
    });
  });
  require("../main.js");
  run(previous).catch(() => { report.counts.failures++; finish(1); });
} catch {
  report.counts.failures++;
  if (app.isReady()) finish(1); else app.whenReady().then(() => finish(1));
}

setTimeout(() => { if (!finished) { report.checks.completedWithinDeadline = false; report.counts.failures++; finish(1); } }, 65000).unref();
