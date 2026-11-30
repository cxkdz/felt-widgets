const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"), path = require("node:path");
const root = path.resolve(__dirname, ".."), out = path.join(root, "verification");
const client = require("../wallpaper-client").createWallpaperClient();
app.setPath("userData", path.join(out, "wallpaper-probe-profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ x: 150, y: 140, width: 1100, height: 700, frame: false, backgroundColor: "#173336", webPreferences: { nodeIntegration: false, contextIsolation: true } });
  await win.loadURL("data:text/html,<body style='color:white;font:18px sans-serif'>Felt Board — native wallpaper embedding verification</body>");
  const catalogue = await client.request("get");
  const scene = catalogue.state?.items.find(item => item.mode === "scene" && item.title.includes("A Lonely Dog"));
  const handle = win.getNativeWindowHandle();
  const parentHwnd = (handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())).toString();
  const result = await client.request("open", { id: scene?.id, parentHwnd, bounds: { x: 10, y: 60, width: 1080, height: 620 } });
  fs.writeFileSync(path.join(out, "wallpaper-embedding-probe.json"), JSON.stringify(result, null, 2));
  console.log("NATIVE_EMBED_PROBE " + JSON.stringify(result));
  await new Promise(resolve => setTimeout(resolve, result.ok ? 20000 : 300));
  console.log("NATIVE_EMBED_CLOSE " + JSON.stringify(await client.request("close")));
  app.quit();
});
