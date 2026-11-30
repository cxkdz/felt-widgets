// Local Wallpaper Engine catalogue. Indexes files in place; never copies,
// unpacks, modifies, or executes imported wallpaper resources.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");

const VIDEO = new Set([".mp4", ".webm", ".m4v", ".mov", ".ogv"]);
const IMAGE = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]);
const MODES = new Set(["video", "image", "scene", "preview"]);
const MAX_ENTRIES = 2000, MAX_DIRS = 10000, MAX_DEPTH = 5, MAX_JSON = 1024 * 1024;
const key = value => process.platform === "win32" ? path.normalize(value).toLowerCase() : path.normalize(value);
const idFor = (kind, file) => crypto.createHash("sha256").update(kind + "\0" + key(file)).digest("hex").slice(0, 24);
const inside = (root, file) => { const relative = path.relative(root, file); return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)); };
const clone = value => JSON.parse(JSON.stringify(value));
const clean = (value, fallback, max = 180) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : fallback;

function detectWallpaperEnvironment() {
  const steam = new Map();
  const addSteam = value => {
    if (typeof value !== "string" || !value.trim()) return;
    const full = path.resolve(value.trim());
    if (fs.existsSync(full)) steam.set(key(full), full);
  };
  if (process.platform === "win32") {
    try {
      const output = execFileSync("reg.exe", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"],
        { encoding: "utf8", windowsHide: true, timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
      const match = output.match(/SteamPath\s+REG_SZ\s+([^\r\n]+)/i);
      if (match) addSteam(match[1]);
    } catch {}
    for (const folder of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) if (folder) addSteam(path.join(folder, "Steam"));
  }
  for (const root of [...steam.values()]) {
    try {
      const file = path.join(root, "steamapps", "libraryfolders.vdf");
      if (fs.statSync(file).size > MAX_JSON) continue;
      const body = fs.readFileSync(file, "utf8");
      for (const match of body.matchAll(/"path"\s*"((?:\\.|[^"\\])*)"/g)) addSteam(match[1].replace(/\\\\/g, "\\").replace(/\\"/g, '"'));
    } catch {}
  }
  const roots = [], engines = [];
  for (const root of steam.values()) {
    const base = path.join(root, "steamapps");
    for (const directory of [path.join(base, "workshop", "content", "431960"), path.join(base, "common", "wallpaper_engine", "projects", "myprojects")]) {
      try { if (fs.statSync(directory).isDirectory()) roots.push(directory); } catch {}
    }
    for (const name of ["wallpaper64.exe", "wallpaper32.exe"]) {
      const executable = path.join(base, "common", "wallpaper_engine", name);
      try { if (fs.statSync(executable).isFile()) engines.push(executable); } catch {}
    }
  }
  return { roots: [...new Map(roots.map(root => [key(root), root])).values()], enginePath: engines[0] || "" };
}

async function canonical(file) {
  const absolute = path.resolve(file);
  try { return await fs.promises.realpath(absolute); } catch { return absolute; }
}

async function safeFile(root, relative) {
  if (typeof relative !== "string" || !relative.trim() || relative.length > 2048 || /[\0:]/.test(relative) ||
      path.win32.isAbsolute(relative) || path.posix.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) return null;
  const candidate = path.resolve(root, relative.replace(/[\\/]/g, path.sep));
  if (!inside(root, candidate)) return null;
  try {
    const real = await fs.promises.realpath(candidate);
    if (!inside(root, real) || !(await fs.promises.stat(real)).isFile()) return null;
    return real;
  } catch { return null; }
}

async function validPackage(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, "r");
    const header = Buffer.alloc(36);
    const read = await handle.read(header, 0, header.length, 0);
    const magic = Buffer.from("PKGV", "ascii");
    if (read.bytesRead >= 4 && header.subarray(0, 4).equals(magic)) return true;
    // Native scene.pkg files commonly encode their signature as a uint32LE
    // byte length followed by e.g. "PKGV0001", rather than magic at offset 0.
    if (read.bytesRead < 12) return false;
    const signatureLength = header.readUInt32LE(0);
    if (signatureLength < 8 || signatureLength > 32 || read.bytesRead < 4 + signatureLength) return false;
    const signature = header.subarray(4, 4 + signatureLength);
    return signature.subarray(0, 4).equals(magic) && signature.every(byte => byte >= 0x20 && byte <= 0x7e);
  } catch { return false; }
  finally { await handle?.close().catch(() => {}); }
}

function createWallpaperLibrary(options = {}) {
  if (typeof options.configPath !== "string" || !path.isAbsolute(options.configPath)) throw new Error("Wallpaper library requires an absolute configPath");
  const configPath = options.configPath;
  let saved = {};
  try {
    if (fs.statSync(configPath).size <= 4 * MAX_JSON) saved = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {}
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const detected = options.initialRoots === undefined || options.enginePath === undefined ? detectWallpaperEnvironment() : { roots: [], enginePath: "" };
  let roots = (Array.isArray(saved.roots) ? saved.roots : options.initialRoots || detected.roots)
    .filter(root => typeof root === "string" && path.isAbsolute(root)).slice(0, 100);
  roots = [...new Map(roots.map(root => [key(root), path.resolve(root)])).values()];
  const enginePath = typeof options.enginePath === "string" ? options.enginePath : detected.enginePath;
  let selectedId = typeof saved.selectedId === "string" ? saved.selectedId : null;
  const preferences = Object.create(null);
  if (saved.preferences && typeof saved.preferences === "object") for (const [id, pref] of Object.entries(saved.preferences).slice(0, MAX_ENTRIES)) {
    if (/^[a-f0-9]{24}$/.test(id) && pref && typeof pref === "object") preferences[id] = { favorite: !!pref.favorite, hidden: !!pref.hidden };
  }
  const initialCatalog = Array.isArray(saved.catalog) ? saved.catalog.slice(0, MAX_ENTRIES) : [];
  let entries = new Map(), queue = Promise.resolve();
  let state = { items: [], roots: roots.slice(), selectedId, hiddenCount: 0, enginePath,
    stats: { total: 0, video: 0, scene: 0, preview: 0, missing: 0, elapsedMs: 0 } };

  function publicItem(entry) {
    const pref = preferences[entry.id] || {};
    return { id: entry.id, title: entry.title, type: entry.type, mode: entry.mode,
      previewUrl: entry.previewPath ? pathToFileURL(entry.previewPath).href : "",
      mediaUrl: entry.playPath && entry.available && ["video", "image"].includes(entry.mode) ? pathToFileURL(entry.playPath).href : "",
      available: !!entry.available, reason: entry.reason || "", favorite: !!pref.favorite, hidden: !!pref.hidden };
  }
  function updateState(elapsedMs = state.stats.elapsedMs) {
    const items = [...entries.values()].map(publicItem);
    state = { items, roots: roots.slice(), selectedId, hiddenCount: items.filter(item => item.hidden).length, enginePath,
      stats: { total: items.length, video: items.filter(item => item.mode === "video").length,
        scene: items.filter(item => item.mode === "scene").length, preview: items.filter(item => item.mode === "preview").length,
        missing: items.filter(item => !item.available).length, elapsedMs } };
    return clone(state);
  }
  async function persist() {
    const catalog = [...entries.values()].map(entry => ({ id: entry.id, title: entry.title, type: entry.type, mode: entry.mode,
      root: entry.root, originPath: entry.originPath, sourceRoot: entry.sourceRoot, playPath: entry.playPath, previewPath: entry.previewPath }));
    await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
    await fs.promises.writeFile(configPath, JSON.stringify({ version: 1, roots, selectedId, preferences, catalog }, null, 2), "utf8");
  }
  function enqueue(fn) {
    const task = queue.then(fn, fn);
    queue = task.catch(() => {});
    return task;
  }

  async function projectEntry(directory, sourceRoot) {
    const projectPath = await safeFile(directory, "project.json");
    if (!projectPath) return null;
    let data;
    try {
      if ((await fs.promises.stat(projectPath)).size > MAX_JSON) return null;
      data = JSON.parse((await fs.promises.readFile(projectPath, "utf8")).replace(/^\uFEFF/, ""));
    } catch { return null; }
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.type !== "string") return null;
    const type = data.type.toLowerCase(), title = clean(data.title, path.basename(directory));
    const entry = { id: idFor("project", projectPath), title, type, mode: "preview", root: directory,
      originPath: projectPath, sourceRoot, playPath: "", previewPath: "", available: false, reason: "此类型仅安全预览，不执行网页或应用" };
    const preview = typeof data.preview === "string" ? data.preview : "preview.jpg";
    const previewPath = await safeFile(directory, preview);
    if (previewPath && IMAGE.has(path.extname(previewPath).toLowerCase())) entry.previewPath = previewPath;
    // Explicitly invalid project paths cannot be rescued by an unrelated package.
    const relative = data.file;
    const unsafe = typeof relative === "string" && (/[\0:]/.test(relative) || path.win32.isAbsolute(relative) || path.posix.isAbsolute(relative) || relative.split(/[\\/]/).includes(".."));
    if (unsafe) { entry.reason = "项目资源路径越界，已拒绝加载"; return entry; }
    if (typeof relative === "string") {
      try {
        const resolved = await fs.promises.realpath(path.resolve(directory, relative.replace(/[\\/]/g, path.sep)));
        if (!inside(directory, resolved)) { entry.reason = "项目资源路径越界，已拒绝加载"; return entry; }
      } catch { /* Missing scene.json may legitimately be stored in scene.pkg. */ }
    }
    const media = await safeFile(directory, relative);
    if (type === "video") {
      entry.mode = "video";
      if (media && VIDEO.has(path.extname(media).toLowerCase())) { entry.playPath = media; entry.available = true; entry.reason = ""; }
      else entry.reason = "视频文件不存在或格式不支持";
    } else if (type === "scene") {
      entry.mode = "scene";
      const pkg = await safeFile(directory, "scene.pkg");
      const validScene = media && path.extname(media).toLowerCase() === ".json";
      const validPkg = pkg && await validPackage(pkg);
      if (validScene || validPkg) { entry.playPath = projectPath; entry.available = true; entry.reason = ""; }
      else entry.reason = pkg ? "场景包不是有效的 PKGV 文件" : "场景文件或场景包不存在";
    } else if (["image", "picture"].includes(type)) {
      entry.mode = "image";
      if (media && IMAGE.has(path.extname(media).toLowerCase())) { entry.playPath = media; entry.previewPath ||= media; entry.available = true; entry.reason = ""; }
      else entry.reason = "图片文件不存在或格式不支持";
    } else {
      entry.available = !!entry.previewPath;
    }
    return entry;
  }

  async function mediaEntry(file, sourceRoot) {
    const extension = path.extname(file).toLowerCase();
    if (!VIDEO.has(extension) && !IMAGE.has(extension) && extension !== ".pkg") return null;
    const directory = path.dirname(file);
    // An explicitly imported project video/package should merge with the same
    // project discovered through its parent workshop directory.
    if (VIDEO.has(extension) || extension === ".pkg") {
      const project = await projectEntry(directory, sourceRoot);
      if (project && ((project.mode === "video" && key(project.playPath) === key(file)) || (extension === ".pkg" && project.mode === "scene"))) return project;
    }
    const scene = extension === ".pkg", image = IMAGE.has(extension);
    const valid = !scene || await validPackage(file);
    let previewPath = image ? file : "";
    if (!previewPath) for (const name of ["preview.jpg", "preview.png", "preview.gif"]) { previewPath = await safeFile(directory, name) || ""; if (previewPath) break; }
    return { id: idFor("media", file), title: path.basename(file, extension), type: scene ? "scene" : image ? "image" : "video",
      mode: scene ? "scene" : image ? "image" : "video", root: directory, sourceRoot, originPath: file,
      playPath: valid ? file : "", previewPath, available: valid, reason: valid ? "" : "场景包不是有效的 PKGV 文件" };
  }

  async function refreshInternal() {
    const started = Date.now(), next = new Map(), visited = new Set();
    let directories = 0;
    const put = entry => { if (entry && next.size < MAX_ENTRIES && !next.has(entry.id)) next.set(entry.id, entry); };
    async function walk(location, sourceRoot, depth = 0) {
      if (next.size >= MAX_ENTRIES || depth > MAX_DEPTH || directories >= MAX_DIRS) return;
      let info;
      try { info = await fs.promises.lstat(location); } catch { return; }
      if (info.isSymbolicLink()) return;
      const actual = await canonical(location);
      if (info.isFile()) {
        if (path.basename(actual).toLowerCase() === "project.json") put(await projectEntry(path.dirname(actual), sourceRoot));
        else put(await mediaEntry(actual, sourceRoot));
        return;
      }
      if (!info.isDirectory() || visited.has(key(actual))) return;
      visited.add(key(actual)); directories++;
      const project = await projectEntry(actual, sourceRoot);
      if (project) { put(project); return; }
      let children;
      try { children = await fs.promises.readdir(actual, { withFileTypes: true }); } catch { return; }
      const hasProject = children.some(child => child.isFile() && child.name.toLowerCase() === "project.json");
      for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
        if (child.isSymbolicLink() || child.name.startsWith(".") || next.size >= MAX_ENTRIES) continue;
        if (child.isDirectory()) await walk(path.join(actual, child.name), sourceRoot, depth + 1);
        else if (!hasProject && child.isFile() && child.name.toLowerCase() !== "project.json") await walk(path.join(actual, child.name), sourceRoot, depth);
      }
    }
    roots = [...new Map((await Promise.all(roots.map(canonical))).map(root => [key(root), root])).values()];
    for (const root of roots) await walk(root, root);
    const previous = entries.size ? [...entries.values()] : initialCatalog;
    for (const old of previous) {
      if (next.has(old?.id) || next.size >= MAX_ENTRIES || !/^[a-f0-9]{24}$/.test(old?.id || "") || !MODES.has(old.mode) ||
          typeof old.sourceRoot !== "string" || !roots.some(root => key(root) === key(old.sourceRoot)) ||
          typeof old.originPath !== "string" || !(inside(old.sourceRoot, old.originPath) || key(old.sourceRoot) === key(old.originPath))) continue;
      put({ ...old, title: clean(old.title, "不可用的壁纸"), playPath: "", previewPath: "", available: false, reason: "源文件不存在或项目已不可用，请重新识别或导入" });
    }
    for (const root of roots) {
      if ([...next.values()].some(entry => key(entry.sourceRoot) === key(root))) continue;
      try { await fs.promises.lstat(root); } catch {
        put({ id: idFor("source", root), title: path.basename(root), type: "missing", mode: "preview", root: path.dirname(root),
          sourceRoot: root, originPath: root, playPath: "", previewPath: "", available: false, reason: "源目录或文件不存在，请重新导入" });
      }
    }
    entries = next;
    updateState(Date.now() - started);
    await persist();
    return clone(state);
  }

  return {
    refresh: () => enqueue(refreshInternal),
    addPath: location => enqueue(async () => {
      if (typeof location !== "string" || !path.isAbsolute(location)) throw new Error("请选择本机绝对路径");
      const info = await fs.promises.lstat(location).catch(() => null);
      if (!info || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error("目录或文件不存在，或是不可导入的符号链接");
      if (info.isFile() && path.basename(location).toLowerCase() !== "project.json" &&
          !VIDEO.has(path.extname(location).toLowerCase()) && !IMAGE.has(path.extname(location).toLowerCase()) && path.extname(location).toLowerCase() !== ".pkg") throw new Error("请选择 project.json、场景包、视频或图片");
      const actual = await canonical(location);
      if (!roots.some(root => key(root) === key(actual))) {
        if (roots.length >= 100) throw new Error("导入位置已达到上限");
        roots.push(actual);
      }
      return refreshInternal();
    }),
    getState: () => clone(state),
    getEntry: id => entries.has(id) ? clone(entries.get(id)) : null,
    setPreference: (id, patch) => enqueue(async () => {
      if (!entries.has(id) || !patch || typeof patch !== "object" || Array.isArray(patch) ||
          Object.keys(patch).some(name => !["favorite", "hidden"].includes(name)) || Object.values(patch).some(value => typeof value !== "boolean")) throw new Error("壁纸偏好无效");
      preferences[id] = { favorite: false, hidden: false, ...preferences[id], ...patch };
      updateState(); await persist(); return clone(state);
    }),
    restoreHidden: () => enqueue(async () => {
      for (const pref of Object.values(preferences)) pref.hidden = false;
      updateState(); await persist(); return clone(state);
    }),
    select: id => enqueue(async () => {
      if (id !== null && (!entries.has(id) || !entries.get(id).available)) throw new Error("这张壁纸的源文件不可用，请重新识别或导入");
      selectedId = id; updateState(); await persist(); return clone(state);
    }),
  };
}

module.exports = { createWallpaperLibrary, detectWallpaperEnvironment };
