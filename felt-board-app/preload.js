const { contextBridge, ipcRenderer, webUtils } = require("electron");

// 主进程通过 additionalArguments 传入的初始渲染模式（3D 在某些显卡上会画成竖条纹）
const map2dArg = process.argv.find(a => a.indexOf("--felt-map-2d=") === 0);
const force2D = map2dArg ? map2dArg.split("=")[1] === "1" : false;

// 渲染层可用的桥接接口
contextBridge.exposeInMainWorld("felt", {
  // 地图：初始是否强制 2D + 托盘实时切换
  force2D,
  onMapMode: (cb) => ipcRenderer.on("map-mode", (e, m) => cb(m)),
  // 编辑文字时临时激活窗口（否则 contentEditable 拿不到键盘焦点）
  editFocus: (on) => ipcRenderer.send("edit-focus", !!on),
  // Widget rectangles and pointer input bridge for the transparent desktop hit-test window.
  setDesktopInputRegions: (regions, controlBounds = null) => ipcRenderer.send("desktop-input-regions", regions, controlBounds),
  onDesktopControlPosition: callback => {
    const listener = (_event, position) => callback(position);
    ipcRenderer.on("desktop-control-position", listener);
    return () => ipcRenderer.removeListener("desktop-control-position", listener);
  },
  showDesktopContextMenu: point => ipcRenderer.invoke("desktop-context-menu", point),
  forwardDesktopInput: event => ipcRenderer.send("desktop-overlay-input", event),
  onDesktopOverlayInput: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("desktop-overlay-input", listener);
    return () => ipcRenderer.removeListener("desktop-overlay-input", listener);
  },
  getSystemStats: () => ipcRenderer.invoke("get-system-stats"),
  // Local wallpaper library and this board's private native Scene window.
  wallpapers: {
    get: () => ipcRenderer.invoke("wallpapers-get"),
    refresh: () => ipcRenderer.invoke("wallpapers-refresh"),
    import: kind => ipcRenderer.invoke("wallpapers-import", kind),
    setPreference: (id, patch) => ipcRenderer.invoke("wallpapers-preference", id, patch),
    restoreHidden: () => ipcRenderer.invoke("wallpapers-restore"),
    select: id => ipcRenderer.invoke("wallpapers-select", id),
    openScene: (id, rect) => ipcRenderer.invoke("wallpapers-open-scene", id, rect),
    openNativeVideo: (id, rect) => ipcRenderer.invoke("wallpapers-open-native-video", id, rect),
    closeScene: () => ipcRenderer.invoke("wallpapers-close-scene"),
    sceneBounds: rect => ipcRenderer.invoke("wallpapers-scene-bounds", rect),
    setViewActive: on => ipcRenderer.invoke("wallpapers-set-view-active", on),
    setImmersive: on => ipcRenderer.invoke("wallpapers-set-immersive", on),
    onRevealControls: callback => {
      const listener = () => callback();
      ipcRenderer.on("wallpapers-reveal-controls", listener);
      return () => ipcRenderer.removeListener("wallpapers-reveal-controls", listener);
    },
  },
  // 歌曲
  listSongs: () => ipcRenderer.invoke("list-songs"),
  readLrc: (rel) => ipcRenderer.invoke("read-lrc", rel),
  getSystemMedia: () => ipcRenderer.invoke("get-system-media"),
  controlSystemMedia: (action, sessionId) => ipcRenderer.invoke("control-system-media", action, sessionId),
  seekSystemMedia: (positionMs, sessionId, trackKey) => ipcRenderer.invoke("seek-system-media", positionMs, sessionId, trackKey),
  retrySystemMedia: (sessionId, trackKey) => ipcRenderer.invoke("retry-system-media", sessionId, trackKey),
  onSystemMedia: (cb) => {
    const listener = (e, snapshot, revision) => cb(snapshot, revision);
    ipcRenderer.on("system-media-changed", listener);
    return () => ipcRenderer.removeListener("system-media-changed", listener);
  },
  // 布局持久化
  loadLayout: () => ipcRenderer.invoke("load-layout"),
  saveLayout: (data) => ipcRenderer.send("save-layout", data),
  // 照片导入
  pickPhoto: () => ipcRenderer.invoke("pick-photo"),
  importPhoto: (srcPath) => ipcRenderer.invoke("import-photo", srcPath),
  listPhotos: () => ipcRenderer.invoke("list-photos"),
  // 拖放的 File 对象 → 磁盘路径（Electron 32+ 移除了 file.path，改走 webUtils）
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
  // 足迹地图
  readData: (name) => ipcRenderer.invoke("read-data", name),
  loadMapPhotos: () => ipcRenderer.invoke("load-map-photos"),
  saveMapPhotos: (obj) => ipcRenderer.invoke("save-map-photos", obj),
  pickCityPhoto: (adcode) => ipcRenderer.invoke("pick-city-photo", adcode),
  deleteMapPhoto: (rel) => ipcRenderer.invoke("delete-map-photo", rel),
  // AI 推送小组件（其他 AI 助手 → ~/.mywidgets/*.json）
  listAIWidgets: () => ipcRenderer.invoke("list-aiwidgets"),
  refreshAIWidgets: () => ipcRenderer.invoke("refresh-aiwidgets"),
  onAIWidgets: (cb) => ipcRenderer.on("aiwidgets-changed", (e, list, warnings) => cb(list, warnings)),
  importNewsFromClipboard: () => ipcRenderer.invoke("import-news-from-clipboard"),
  copyNewsPrompt: () => ipcRenderer.invoke("copy-news-prompt"),
  copyNewsLink: (url) => ipcRenderer.invoke("copy-news-link", url),
  openExternal: (url) => ipcRenderer.send("open-external", String(url)),
  getAIToken: () => ipcRenderer.invoke("get-ai-token"),
  copyAIToken: () => ipcRenderer.invoke("copy-ai-token"),
  createDesktopShortcut: () => ipcRenderer.invoke("create-desktop-shortcut"),
  quitApp: () => ipcRenderer.send("app-quit"),
});
