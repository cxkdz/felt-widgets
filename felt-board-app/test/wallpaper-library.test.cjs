const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { createWallpaperLibrary } = require("../wallpaper-library");

function fixture(t) {
  const prefix = path.join(os.tmpdir(), "felt-wallpaper-test-");
  const root = fs.mkdtempSync(prefix);
  t.after(() => { assert.ok(path.resolve(root).startsWith(prefix)); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (relative, value = "fixture") => {
    const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "object" && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
    return file;
  };
  const project = (directory, type, file, extra = {}) => {
    write(directory + "/project.json", { title: directory, type, file, preview: "preview.jpg", ...extra });
    write(directory + "/preview.jpg", "JPEG fixture");
    return path.join(root, directory);
  };
  const configPath = path.join(root, "store", "wallpaper-library.json");
  const library = initialRoots => createWallpaperLibrary({ configPath, initialRoots, enginePath: "" });
  return { root, write, project, configPath, library };
}

test("本地图库识别7种正常输入：中文视频、Scene包/JSON、网页/应用预览、独立图片和视频", async t => {
  const f = fixture(t);
  const video = f.project("中文 视频项目", "video", "动态 壁纸.mp4"); f.write("中文 视频项目/动态 壁纸.mp4");
  const scene = f.project("打包场景", "scene", "scene.json"); f.write("打包场景/scene.pkg", "PKGVfixture");
  const jsonScene = f.project("源场景", "scene", "scene.json"); f.write("源场景/scene.json", { general: {}, camera: {} });
  const web = f.project("网页壁纸", "web", "index.html"); f.write("网页壁纸/index.html", "<script>throw Error('MUST NEVER EXECUTE')</script>");
  const app = f.project("应用壁纸", "application", "run.exe"); f.write("应用壁纸/run.exe", "MZNOT_EXECUTED");
  const image = f.write("独立图片/风景.png"), directVideo = f.write("独立视频/movie.webm");
  const lib = f.library([video, scene, jsonScene, web, app, image, directVideo]);
  const state = await lib.refresh();
  assert.equal(state.items.length, 7); assert.equal(state.stats.total, 7);
  assert.equal(state.stats.video, 2); assert.equal(state.stats.scene, 2); assert.equal(state.stats.preview, 2);
  assert.equal(state.stats.missing, 0); assert.ok(Number.isFinite(state.stats.elapsedMs));
  const videoItem = state.items.find(item => item.title === "中文 视频项目");
  assert.equal(videoItem.mode, "video"); assert.equal(fileURLToPath(videoItem.mediaUrl), path.join(video, "动态 壁纸.mp4"));
  assert.ok(videoItem.previewUrl.startsWith("file:"));
  const sceneItem = state.items.find(item => item.title === "打包场景");
  assert.equal(sceneItem.mode, "scene"); assert.equal(sceneItem.available, true); assert.equal(sceneItem.mediaUrl, "");
  assert.equal(lib.getEntry(sceneItem.id).playPath, path.join(scene, "project.json"));
  for (const title of ["网页壁纸", "应用壁纸"]) {
    const item = state.items.find(item => item.title === title);
    assert.equal(item.mode, "preview"); assert.equal(item.mediaUrl, ""); assert.equal(item.available, true);
    assert.equal(lib.getEntry(item.id).playPath, ""); assert.match(item.reason, /不执行/);
  }
});

test("图库仅索引原资源：持久化收藏/隐藏/选择，跨实例稳定，重复导入不复制和不重复", async t => {
  const f = fixture(t), directory = f.project("原项目", "video", "clip.mp4"), file = f.write("原项目/clip.mp4", "UNCHANGED VIDEO");
  const before = fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name)).toString("hex")]);
  const lib = f.library([directory]);
  const first = await lib.refresh(), id = first.items[0].id;
  await lib.addPath(directory); const twice = await lib.addPath(file);
  assert.equal(twice.items.length, 1); assert.equal(twice.items[0].id, id);
  await lib.setPreference(id, { favorite: true, hidden: true }); await lib.select(id);
  const second = f.library([]), restored = await second.refresh();
  assert.equal(restored.items.length, 1); assert.equal(restored.items[0].id, id);
  assert.equal(restored.items[0].favorite, true); assert.equal(restored.items[0].hidden, true);
  assert.equal(restored.selectedId, id); assert.equal(restored.hiddenCount, 1);
  const shown = await second.restoreHidden();
  assert.equal(shown.hiddenCount, 0); assert.equal(shown.items[0].favorite, true);
  assert.equal((await second.select(null)).selectedId, null);
  assert.deepEqual(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name)).toString("hex")]), before);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.configPath, "utf8"))).sort(), ["catalog", "preferences", "roots", "selectedId", "version"]);
});

test("无效PKGV包被标为不可用；坏project.json不影响同目录其它项目", async t => {
  const f = fixture(t);
  const raw = f.write("独立包/valid.pkg", "PKGVfixture"), broken = f.write("独立坏包/broken.pkg", "NOT_A_SCENE");
  f.write("根目录/坏项目/project.json", "{ broken");
  f.project("根目录/好项目", "video", "clip.mp4"); f.write("根目录/好项目/clip.mp4");
  const badScene = f.project("坏Scene项目", "scene", "scene.json"); f.write("坏Scene项目/scene.pkg", "invalid");
  const lib = f.library([raw, broken, path.join(f.root, "根目录"), badScene]);
  const state = await lib.refresh();
  assert.equal(state.items.length, 4);
  assert.equal(state.items.find(item => item.title === "valid").available, true);
  for (const title of ["broken", "坏Scene项目"]) {
    const item = state.items.find(item => item.title === title);
    assert.equal(item.available, false); assert.match(item.reason, /PKGV/); assert.equal(lib.getEntry(item.id).playPath, "");
    await assert.rejects(lib.select(item.id), /不可用/);
  }
  assert.ok(state.items.some(item => item.title === "根目录/好项目"));
});

test("Scene包兼容标准uint32LE长度前缀PKGV0001和直接PKGV，拒绝截断或越界签名", async t => {
  const f = fixture(t);
  const pkg = (length, signature, payload = "payload") => {
    const prefix = Buffer.alloc(4); prefix.writeUInt32LE(length);
    return Buffer.concat([prefix, Buffer.from(signature), Buffer.from(payload)]);
  };
  const packed = f.project("标准真实包格式", "scene", "scene.json");
  f.write("标准真实包格式/scene.pkg", pkg(8, "PKGV0001"));
  const direct = f.write("direct.pkg", "PKGV0001payload");
  const long = f.write("long.pkg", pkg(12, "PKGV0001ABCD"));
  const short = f.write("short.pkg", pkg(4, "PKGV"));
  const oversized = f.write("oversized.pkg", pkg(33, "PKGV" + "A".repeat(29)));
  const truncated = f.write("truncated.pkg", pkg(12, "PKGV0001", ""));
  const wrong = f.write("wrong.pkg", pkg(8, "NOTP0001"));
  const state = await f.library([packed, direct, long, short, oversized, truncated, wrong]).refresh();
  assert.equal(state.items.length, 7);
  for (const title of ["标准真实包格式", "direct", "long"]) assert.equal(state.items.find(item => item.title === title).available, true, title);
  for (const title of ["short", "oversized", "truncated", "wrong"]) assert.equal(state.items.find(item => item.title === title).available, false, title);
});

test("项目metadata拒绝绝对路径、上级跳转与符号链接越界，不把外部文件作为媒体或预览", async t => {
  const f = fixture(t), outside = f.write("外部资源/private.mp4"), outsideImage = f.write("外部资源/private.jpg");
  const parent = f.project("目录跳转", "video", "../外部资源/private.mp4", { preview: "../外部资源/private.jpg" });
  const absolute = f.project("绝对路径", "video", outside, { preview: outsideImage });
  const junction = f.project("符号链接项目", "video", "escape/private.mp4", { preview: "escape/private.jpg" });
  fs.symlinkSync(path.join(f.root, "外部资源"), path.join(junction, "escape"), "junction");
  const linkedScene = f.project("符号链接场景", "scene", "escape/private.mp4");
  fs.symlinkSync(path.join(f.root, "外部资源"), path.join(linkedScene, "escape"), "junction");
  f.write("符号链接场景/scene.pkg", "PKGVvalid");
  const lib = f.library([parent, absolute, junction, linkedScene]), state = await lib.refresh();
  assert.equal(state.items.length, 4);
  for (const item of state.items) {
    assert.equal(item.available, false); assert.equal(item.mediaUrl, "");
    assert.match(item.reason, /越界|不存在/); assert.equal(lib.getEntry(item.id).playPath, "");
    if (["目录跳转", "绝对路径", "符号链接项目"].includes(item.title)) assert.equal(item.previewUrl, "");
  }
});

test("扫描跳过目录符号链接且限制深度，不遍历导入目录外的资源", async t => {
  const f = fixture(t), source = path.join(f.root, "source"); fs.mkdirSync(source);
  f.write("outside/secret.mp4");
  fs.symlinkSync(path.join(f.root, "outside"), path.join(source, "escape"), "junction");
  const deep = "source/a/b/c/d/e/f/g"; f.write(deep + "/too-deep.mp4");
  f.write("source/visible.mp4");
  const state = await f.library([source]).refresh();
  assert.deepEqual(state.items.map(item => item.title), ["visible"]);
});

test("源文件删除后保留明确missing条目，重启不消失且不会继续暴露旧媒体URL", async t => {
  const f = fixture(t), directory = f.project("消失的项目", "video", "clip.mp4"); f.write("消失的项目/clip.mp4");
  const lib = f.library([directory]), first = await lib.refresh(), id = first.items[0].id;
  await lib.select(id);
  fs.rmSync(directory, { recursive: true });
  const missing = await lib.refresh();
  assert.equal(missing.items.length, 1); assert.equal(missing.items[0].id, id); assert.equal(missing.stats.missing, 1);
  assert.equal(missing.items[0].available, false); assert.equal(missing.items[0].mediaUrl, ""); assert.match(missing.items[0].reason, /不存在|不可用/);
  const restarted = await f.library([]).refresh();
  assert.equal(restarted.items.length, 1); assert.equal(restarted.items[0].id, id); assert.equal(restarted.items[0].available, false);
  assert.equal(restarted.selectedId, id);
});

test("API拒绝不存在的偏好/选择及不可执行导入；返回快照不能改写内部状态", async t => {
  const f = fixture(t), image = f.write("风景.png"), exe = f.write("run.exe");
  const lib = f.library([]); await lib.addPath(image);
  const copy = lib.getState(); copy.items[0].title = "外部改写"; copy.roots.push("bad");
  assert.equal(lib.getState().items[0].title, "风景"); assert.equal(lib.getState().roots.length, 1);
  await assert.rejects(lib.addPath(exe), /请选择/);
  await assert.rejects(lib.addPath("relative.mp4"), /绝对路径/);
  await assert.rejects(lib.setPreference("unknown", { hidden: true }), /无效/);
  await assert.rejects(lib.setPreference(copy.items[0].id, { anything: true }), /无效/);
  await assert.rejects(lib.select("unknown"), /不可用/);
});
