// Installed entry point, run by the bundled ordinary Node (never Electron).
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function rendererFiles(dir, prefix = "") {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error("Static renderer must not contain links: " + relative);
    if (entry.isDirectory()) {
      if ((!prefix && ["lib", "mapdata"].includes(entry.name))) result.push(...rendererFiles(path.join(dir, entry.name), relative));
    } else if (entry.isFile() && ((!prefix && /\.(?:html|js|css)$/.test(entry.name)) ||
      (prefix === "lib" && /\.(?:js|txt|md)$/.test(entry.name)) ||
      (prefix === "mapdata" && /^(?:\d{6}_full|china|city-centers)\.json$/.test(entry.name)))) result.push(relative);
  }
  return result.sort();
}

function prepareDistribution({ appRoot = path.resolve(__dirname, ".."), env = process.env } = {}) {
  if (!env.FELT_DATA_DIR || !path.isAbsolute(env.FELT_DATA_DIR)) throw new Error("Installed data directory must be absolute.");
  const dataRoot = path.resolve(env.FELT_DATA_DIR);
  const installRoot = path.dirname(appRoot);
  if (dataRoot === appRoot || dataRoot.startsWith(appRoot + path.sep)) throw new Error("User data must be outside installed application files.");
  const source = path.join(appRoot, "renderer"), destination = path.join(dataRoot, "renderer");
  const files = rendererFiles(source);
  for (const relative of files) {
    const from = path.join(source, relative), to = path.join(destination, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const data = fs.readFileSync(from);
    let same = false;
    try { same = fs.readFileSync(to).equals(data); } catch {}
    if (!same) { const temporary = to + ".update-" + crypto.randomBytes(6).toString("hex"); fs.writeFileSync(temporary, data); fs.renameSync(temporary, to); }
  }
  for (const dir of ["photos/map", "lyrics", "aiwidgets-fallback", "mapdata"]) fs.mkdirSync(path.join(destination, dir), { recursive: true });
  const extractRoot = path.join(dataRoot, "native-cache"); fs.mkdirSync(extractRoot, { recursive: true });
  env.FELT_ELECTRON_EXE = path.join(installRoot, "runtime", "electron", "electron.exe");
  env.FELT_LAUNCHER_EXE = path.join(installRoot, "FeltBoard.exe");
  env.DOTNET_BUNDLE_EXTRACT_BASE_DIR = extractRoot;
  delete env.ELECTRON_RUN_AS_NODE;
  if (!fs.existsSync(env.FELT_ELECTRON_EXE)) throw new Error("Bundled Electron runtime is missing.");
  return { appRoot, dataRoot, staticFiles: files.length, electron: env.FELT_ELECTRON_EXE };
}

async function main(args = process.argv.slice(2)) {
  const state = prepareDistribution();
  const log = path.join(state.dataRoot, "distribution.log");
  fs.appendFileSync(log, new Date().toISOString() + " start " + JSON.stringify({ version: require("../package.json").version, node: process.version, staticFiles: state.staticFiles }) + "\n");
  const { launch } = require("./launch.cjs");
  if (args.includes("--distribution-selftest")) args = ["--no-sandbox", path.join(__dirname, "distribution-selftest.cjs")];
  const code = await launch(args);
  fs.appendFileSync(log, new Date().toISOString() + " exit " + code + "\n");
  return code;
}

if (require.main === module) main().then(code => { process.exitCode = code; }).catch(error => {
  try { fs.appendFileSync(path.join(process.env.FELT_DATA_DIR || require("node:os").tmpdir(), "distribution.log"), new Date().toISOString() + " error " + error.stack + "\n"); } catch {}
  process.exitCode = 1;
});
module.exports = { rendererFiles, prepareDistribution, main };
