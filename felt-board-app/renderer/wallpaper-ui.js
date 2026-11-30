// Scenery and local Wallpaper Engine library. Media stays in its source folder.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.initSceneryWallpapers = api.initSceneryWallpapers;
    root.FeltWallpaperUI = { filterItems: api.filterItems, sceneRect: api.sceneRect };
  }
})(typeof window === "object" ? window : globalThis, function (root) {
  const label = item => item?.mode === "scene" ? "Scene · 原生引擎"
    : item?.mode === "video" ? "Video · 动态播放"
      : item?.mode === "image" ? "Image · 本地图片" : "安全预览 · 不执行项目";
  function filterItems(items, query = "", favoritesOnly = false) {
    const needle = String(query).trim().toLocaleLowerCase();
    return (Array.isArray(items) ? items : []).filter(item => item && !item.hidden &&
      (!favoritesOnly || item.favorite) && (!needle || String(item.title || "").toLocaleLowerCase().includes(needle)))
      .sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
  }
  function sceneRect(rect, buttonBottom = 0, { immersive = false, controlsVisible = false, reserveControls = false } = {}) {
    const x = immersive ? 0 : Number(rect?.x ?? rect?.left);
    const y = immersive ? (controlsVisible && reserveControls ? 48 : 0) : Number(rect?.y ?? rect?.top);
    const right = Number(rect?.right ?? x + Number(rect?.width));
    const bottom = Number(rect?.bottom ?? Number(rect?.y ?? rect?.top) + Number(rect?.height));
    if (![x, y, right, bottom].every(Number.isFinite) || right <= x || bottom <= y) return null;
    return { x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.floor(right - x)), height: Math.max(1, Math.floor(bottom - y)) };
  }
  function initSceneryWallpapers({ showToast = () => {} } = {}) {
    const document = root.document, felt = root.felt, backend = felt?.wallpapers;
    const scenery = document?.getElementById("scenery"), scBtn = document?.getElementById("sceneryBtn");
    if (!scenery || !scBtn) return null;
    if (scenery.__wallpaperController) return scenery.__wallpaperController;
    const scMenu = document.getElementById("sceneryMenu");
    const defaults = Array.from(scenery.childNodes, node => node.cloneNode(true));
    const readStorage = (key, fallback = null) => { try { return root.localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
    const writeStorage = (key, value) => { try { value == null ? root.localStorage.removeItem(key) : root.localStorage.setItem(key, value); } catch {} };
    const make = (tag, className, text) => {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text != null) element.textContent = text;
      return element;
    };
    const button = (text, className = "wp-button", title = text) => {
      const element = make("button", className, text); element.type = "button"; element.title = title; return element;
    };
    const toolbar = make("div", "wp-scenery-toolbar"); toolbar.dataset.noDrag = "";
    const currentLabel = make("span", "wp-current-label", "默认山谷湖景");
    const toolbarActions = make("div", "wp-scenery-actions");
    const libraryButton = button("选壁纸", "wp-scenery-button", "打开本地壁纸库"); libraryButton.id = "wallpaperLibraryButton";
    const muteButton = button("静音", "wp-scenery-button", "视频壁纸声音"); muteButton.id = "wallpaperMuteButton";
    const immersiveButton = button("沉浸", "wp-scenery-button", "隐藏木框和控制条，仅显示壁纸；Esc退出"); immersiveButton.id = "wallpaperImmersiveButton";
    const backButton = button("返回", "wp-scenery-button", "关闭风景，回到毛毡板"); backButton.id = "wallpaperBackButton";
    toolbarActions.append(libraryButton, muteButton, immersiveButton, backButton); toolbar.append(currentLabel, toolbarActions);
    const surface = make("div", "wp-scenery-surface"); surface.id = "wallpaperSurface";
    scenery.replaceChildren(surface);
    document.body.append(toolbar);
    const overlay = make("div", "wp-library-overlay"); overlay.id = "wallpaperLibrary"; overlay.hidden = true; overlay.dataset.noDrag = "";
    const dialog = make("section", "wp-library-dialog"); dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-modal", "true"); dialog.setAttribute("aria-labelledby", "wallpaperLibraryTitle");
    const header = make("header", "wp-library-header");
    const titles = make("div", "wp-library-titles");
    titles.append(make("p", "wp-library-eyebrow", "LOCAL WALLPAPER LIBRARY"));
    const heading = make("h2", "", "Wallpaper Engine 壁纸库"); heading.id = "wallpaperLibraryTitle";
    titles.append(heading, make("p", "wp-library-description", "只索引本地文件，不复制大型资源。Video 直接播放，Scene 使用本机原生引擎，网页与应用仅安全预览。"));
    const closeButton = button("×", "wp-library-close", "关闭壁纸库"); closeButton.setAttribute("aria-label", "关闭壁纸库");
    header.append(titles, closeButton);
    const controls = make("div", "wp-library-controls");
    const search = make("input", "wp-library-search"); search.id = "wallpaperSearch"; search.type = "search"; search.placeholder = "搜索壁纸名称"; search.setAttribute("aria-label", "搜索壁纸名称");
    const projectButton = button("导入项目 / 场景包"); projectButton.id = "wallpaperImportProject";
    const directoryButton = button("导入目录"); directoryButton.id = "wallpaperImportDirectory";
    const refreshButton = button("刷新识别"); refreshButton.id = "wallpaperRefresh";
    const restoreButton = button("恢复隐藏"); restoreButton.id = "wallpaperRestoreHidden";
    controls.append(search, projectButton, directoryButton, refreshButton, restoreButton);
    const filterRow = make("div", "wp-library-filter-row");
    const allButton = button("全部", "wp-filter active"), favoriteButton = button("★ 收藏", "wp-filter"); favoriteButton.id = "wallpaperFavorites";
    allButton.setAttribute("aria-pressed", "true"); favoriteButton.setAttribute("aria-pressed", "false");
    const summary = make("p", "wp-library-summary", "正在读取本地壁纸库…"); summary.id = "wallpaperLibrarySummary"; summary.setAttribute("role", "status");
    filterRow.append(allButton, favoriteButton, summary);
    const grid = make("div", "wp-library-grid"); grid.id = "wallpaperGrid";
    const empty = make("p", "wp-library-empty", "没有找到壁纸。可以导入 Wallpaper Engine 项目、场景包或整个目录。");
    const footer = make("p", "wp-library-footer", "★ 收藏置顶　× 仅从图库隐藏，不删除原文件。选择后显示在「看风景」木框内。");
    dialog.append(header, controls, filterRow, grid, empty, footer); overlay.append(dialog); document.body.append(overlay);

    let state = { items: [], selectedId: null, stats: {}, hiddenCount: 0, nativeAvailable: false };
    let opened = false, requestedOpen = false, libraryOpened = false, menuOpened = false, favoritesOnly = false, disposed = false, nativeRequested = false;
    let immersive = false, controlsVisible = false, controlsTimer, immersionSerial = 0, immersionPending = false, immersionQueue = Promise.resolve();
    let mediaKey = "", preparationCancel = null, closingNative = null;
    let viewNoticeSerial = 0;
    let media = null, token = 0, queryTimer, resizeTimer, lastFocus = null, busy = false, selectionBusy = false, measuredRow = 0;
    let muted = readStorage("sceneryMuted", "true") !== "false", loadError = "";
    // Compatibility playback is opt-in per wallpaper for this app session.
    const nativeVideoChoices = new Set();
    const cleanups = [];
    const listen = (element, event, handler, options) => { if (!element) return; element.addEventListener(event, handler, options); cleanups.push(() => element.removeEventListener(event, handler, options)); };
    const notify = message => { if (!disposed && message) showToast(String(message)); };
    const errorMessage = error => typeof error?.message === "string" ? error.message : "暂时无法完成，请稍后重试";
    function notifyViewActive(on) {
      if (typeof backend?.setViewActive !== "function") return;
      const serial = ++viewNoticeSerial;
      const failed = error => {
        if (serial !== viewNoticeSerial || disposed) return;
        const message = "风景焦点状态同步失败：" + errorMessage(error);
        root.console?.warn?.("[wallpaper-view] " + message);
        notify(message);
      };
      try {
        void Promise.resolve(backend.setViewActive(!!on)).then(result => {
          if (result?.ok === false) throw Error(result.message || result.error || "操作未完成");
        }).catch(failed);
      } catch (error) { failed(error); }
    }
    const invoke = async (method, ...args) => {
      if (typeof backend?.[method] !== "function") throw Error("壁纸接口暂不可用，请从正常入口重启毛毡板");
      const value = await backend[method](...args);
      if (value?.ok === false) throw Error(value.message || value.error || "操作未完成");
      return value;
    };
    const accept = value => {
      const next = value?.state || value;
      if (!next || !Array.isArray(next.items)) throw Error("没有收到有效的壁纸列表");
      state = { ...state, ...next };
      renderGrid();
      return state;
    };
    const current = () => state.items.find(item => item.id === state.selectedId) || null;
    function discardVideo(video) {
      if (video?.tagName !== "VIDEO") return;
      try { video.pause(); video.removeAttribute("src"); video.load(); } catch {}
    }
    function stopVideo(release = false) {
      if (media?.tagName === "VIDEO") {
        try { media.pause(); } catch {}
        if (release) discardVideo(media);
      }
      if (release) { media = null; mediaKey = ""; }
    }
    function nextToken() {
      ++token;
      const cancel = preparationCancel; preparationCancel = null; cancel?.();
      return token;
    }
    function sourceInfo() {
      const item = current();
      if (item) return { item, key: `${item.id}|${item.mode}|${item.mediaUrl || item.previewUrl || ""}` };
      const custom = readStorage("sceneryCustom");
      return { item: null, custom, key: custom ? "custom|" + custom : "default" };
    }
    async function closeNative(silent = true) {
      if (closingNative) return closingNative;
      if (!nativeRequested) return true;
      if (typeof backend?.closeScene !== "function") return false;
      const operation = (async () => {
        try {
          const result = await backend.closeScene();
          if (result?.ok === false) throw Error(result.message || "原生壁纸未能关闭");
          nativeRequested = false;
          if (surface.dataset.mode === "scene-live") surface.dataset.mode = "scene";
          if (surface.dataset.mode === "video-native" || surface.dataset.mode === "video-native-loading") surface.dataset.mode = "video-preview";
          return true;
        } catch (error) { if (!silent) notify(errorMessage(error)); return false; }
      })();
      closingNative = operation;
      try { return await operation; } finally { if (closingNative === operation) closingNative = null; }
    }
    function renderDefaults() {
      if (mediaKey !== "default") { stopVideo(true); surface.replaceChildren(...defaults.map(node => node.cloneNode(true))); mediaKey = "default"; }
      surface.dataset.mode = "default";
    }
    function setLabel(text) { currentLabel.textContent = text; currentLabel.title = text; }
    function updateAudio(item, playbackMode = surface.dataset.mode) {
      const nativeAudio = item?.mode === "scene" || playbackMode === "video-native" || playbackMode === "video-native-loading";
      const direct = item?.mode === "video" && !nativeAudio && playbackMode !== "video-preview";
      muteButton.disabled = !direct;
      muteButton.textContent = nativeAudio ? "WE 声音" : direct ? (muted ? "静音" : "有声") : item?.mode === "video" ? "未播放" : "声音";
      muteButton.setAttribute("aria-pressed", String(direct && muted));
      muteButton.title = nativeAudio ? "声音沿用 Wallpaper Engine 设置，本按钮不控制原生播放声音"
        : direct ? "切换视频壁纸声音" : "当前没有直接播放的视频声音";
    }
    function commitMedia(element, mode, key) {
      if (media !== element) stopVideo(true);
      surface.replaceChildren(...(element ? [element] : []));
      media = element; mediaKey = key; surface.dataset.mode = mode;
    }
    function imageElement(url, alternative) {
      if (!url) return null;
      const image = make("img", "wp-wallpaper-image"); image.alt = alternative || "壁纸预览"; image.draggable = false; image.src = url;
      return image;
    }
    function previewImage(url, alternative, mode, key = sourceInfo().key) {
      const image = imageElement(url, alternative);
      commitMedia(image, mode, key);
    }
    function notice(text) { const element = make("p", "wp-preview-notice", text); surface.append(element); }
    function nativeRect() {
      const bounds = immersive ? { x: 0, y: 0, width: Number(root.innerWidth) || scenery.getBoundingClientRect().width,
        height: Number(root.innerHeight) || scenery.getBoundingClientRect().height } : scenery.getBoundingClientRect();
      const rect = sceneRect(bounds, 0, { immersive, controlsVisible, reserveControls: true });
      return rect && rect.width > 1 && rect.height > 1 ? rect : null;
    }
    async function syncNativeBounds() {
      if (!opened || !requestedOpen || libraryOpened || menuOpened || !nativeRequested || !["scene-live", "video-native"].includes(surface.dataset.mode)) return;
      const rect = nativeRect(), version = token;
      if (!rect) return;
      try { await invoke("sceneBounds", rect); }
      catch (error) { if (version === token && nativeRequested && opened) notify(errorMessage(error)); }
    }
    function updateImmersiveControls() {
      document.body.classList.toggle("scenery-immersive", immersive);
      document.body.classList.toggle("scenery-controls-visible", immersive && controlsVisible);
      toolbar.hidden = immersive && !controlsVisible;
      immersiveButton.textContent = immersive ? "退出沉浸" : "沉浸";
      immersiveButton.setAttribute("aria-pressed", String(immersive));
    }
    function scheduleHideControls() {
      if (controlsTimer || !immersive || !controlsVisible) return;
      controlsTimer = root.setTimeout(() => {
        controlsTimer = null;
        if (!immersive || !opened || libraryOpened || menuOpened) return;
        controlsVisible = false; updateImmersiveControls(); void syncNativeBounds();
      }, 1500);
    }
    function revealControls() {
      if (disposed || !immersive || !opened) return Promise.resolve(false);
      clearTimeout(controlsTimer); controlsTimer = null;
      controlsVisible = true; updateImmersiveControls(); scheduleHideControls();
      return syncNativeBounds();
    }
    async function setImmersive(on) {
      const target = !!on;
      if (disposed) return false;
      if (target && !requestedOpen) await setOpen(true);
      if (target && !opened) return false;
      if (!target && !immersive && !immersionPending) return true;
      const serial = ++immersionSerial; immersionPending = true;
      const operation = immersionQueue.catch(() => {}).then(() => invoke("setImmersive", target));
      immersionQueue = operation.catch(() => {});
      try {
        await operation;
        if (disposed || serial !== immersionSerial) return false;
        immersive = target; controlsVisible = false; clearTimeout(controlsTimer); controlsTimer = null;
        updateImmersiveControls(); await syncNativeBounds();
        return true;
      } catch (error) { if (serial === immersionSerial) notify(errorMessage(error)); return false; }
      finally { if (serial === immersionSerial) immersionPending = false; }
    }
    function makeVisible(version) {
      if (disposed || version !== token || !requestedOpen || libraryOpened || menuOpened || document.body.classList.contains("map-open")) return false;
      const entering = !opened;
      opened = true; document.body.classList.toggle("scenery-open", true); scBtn.textContent = "回毛毡板";
      if (entering) notifyViewActive(true);
      return true;
    }
    function waitForMedia(element, version, type) {
      if (!element) return Promise.resolve("ready");
      const readiness = () => type === "video" ? (element.readyState >= 2 ? (element.videoWidth > 0 ? "ready" : "unsupported") : null)
        : element.complete ? (element.naturalWidth > 0 ? "ready" : "error") : null;
      const immediate = readiness(); if (immediate) return Promise.resolve(immediate);
      return new Promise(resolve => {
        let done = false, timer;
        const events = type === "video" ? ["loadedmetadata", "loadeddata", "error"] : ["load", "error"];
        const cancel = () => finish("cancelled");
        const finish = status => {
          if (done) return; done = true; clearTimeout(timer);
          for (const event of events) element.removeEventListener(event, observed);
          if (preparationCancel === cancel) preparationCancel = null;
          resolve(status);
        };
        const observed = event => {
          if (version !== token) { finish("cancelled"); return; }
          if (event.type === "error") { finish(type === "video" ? "unsupported" : "error"); return; }
          if (type === "video" && element.readyState >= 1 && !element.videoWidth) { finish("unsupported"); return; }
          const ready = readiness(); if (ready) finish(ready);
        };
        preparationCancel = cancel;
        for (const event of events) element.addEventListener(event, observed);
        timer = root.setTimeout(() => finish("error"), 12000);
        if (type === "video") { try { element.load(); } catch { finish("error"); } }
      });
    }
    async function startNativeVideo(item, version) {
      if (!state.nativeAvailable || !state.enginePath) throw Error("原生引擎不可用，请从正常入口启动毛毡板并确认已安装 Wallpaper Engine");
      const rect = nativeRect();
      if (!rect) throw Error("风景区域太小，暂时无法显示原生视频");
      nativeRequested = true; surface.dataset.mode = "video-native-loading";
      updateAudio(item, "video-native-loading"); setLabel((item.title || "Video") + " · 正在启动兼容播放…");
      try {
        await invoke("openNativeVideo", item.id, rect);
        if (disposed || version !== token || !requestedOpen || !opened || libraryOpened || menuOpened) return false;
        nativeVideoChoices.add(item.id); surface.dataset.mode = "video-native";
        surface.querySelectorAll(".wp-video-fallback").forEach(element => element.remove());
        setLabel((item.title || "Video") + " · 原生兼容播放（重新进入会重新加载）"); updateAudio(item, "video-native");
        return true;
      } catch (error) {
        if (version !== token) return false;
        nativeRequested = false; surface.dataset.mode = "video-preview"; updateAudio(item, "video-preview"); throw error;
      }
    }
    function videoFallback(item, version, details = "该视频编码不支持直接播放") {
      if (disposed || version !== token || !requestedOpen || !opened || libraryOpened || menuOpened) return;
      previewImage(item.previewUrl, item.title || "视频预览", "video-preview");
      setLabel((item.title || "Video") + " · 该视频编码不支持直接播放"); updateAudio(item, "video-preview");
      const panel = make("div", "wp-preview-notice wp-video-fallback"); panel.append(make("strong", "wp-native-video-title", details));
      const compatibility = button("使用 Wallpaper Engine 兼容播放", "wp-native-video");
      compatibility.disabled = !state.nativeAvailable || !state.enginePath;
      compatibility.title = compatibility.disabled ? "原生引擎不可用，请确认已安装 Wallpaper Engine 并从正常入口启动" : "仅在点击后使用原生引擎播放，声音沿用 Wallpaper Engine 设置";
      const sound = make("span", "wp-native-video-audio", "声音沿用 Wallpaper Engine 设置");
      compatibility.addEventListener("click", async () => {
        if (disposed || !requestedOpen || !opened || libraryOpened || menuOpened || sourceInfo().item?.id !== item.id) return;
        compatibility.disabled = true; const currentVersion = token;
        try { await startNativeVideo(item, currentVersion); }
        catch (error) { if (currentVersion === token) { compatibility.disabled = false; setLabel((item.title || "Video") + " · 仅预览"); notify(errorMessage(error)); } }
      });
      panel.append(compatibility, sound); surface.append(panel);
    }
    async function playVideo(video, item) {
      video.muted = muted;
      try { await video.play(); }
      catch (error) {
        if (video === media && requestedOpen && opened && !libraryOpened && !menuOpened) {
          if (error?.name === "NotSupportedError") videoFallback(item, token);
          else if (error?.name !== "AbortError") notify("视频播放未开始，请检查文件编码或重新选择壁纸");
        }
      }
      // A late play() completion may unpause the element after the user closed it.
      // Do not pause a newer active view of this very same retained element.
      if (media !== video || !requestedOpen || !opened || libraryOpened || menuOpened || document.hidden) { try { video.pause(); } catch {} }
    }
    async function applyCurrent() {
      const source = sourceInfo(), item = source.item;
      if (requestedOpen && opened && !libraryOpened && !menuOpened && source.key === mediaKey && media?.tagName === "VIDEO" && !media.paused) return true;
      const version = nextToken(); stopVideo();
      if (closingNative && !await closingNative) return false;
      if (disposed || version !== token) return false;
      if (!requestedOpen || libraryOpened || menuOpened || document.hidden) {
        if (source.key !== mediaKey && !nativeRequested) { stopVideo(true); surface.replaceChildren(); }
        return true;
      }
      const same = source.key === mediaKey;
      if (nativeRequested && !(same && ["scene-live", "video-native"].includes(surface.dataset.mode))) {
        if (!await closeNative(false) || version !== token) return false;
      }
      if (same && media?.tagName === "VIDEO" && surface.dataset.mode === "video") {
        if (!makeVisible(version)) return false;
        updateAudio(item, "video"); await playVideo(media, item); return true;
      }
      if (same && nativeRequested && ["scene-live", "video-native"].includes(surface.dataset.mode)) {
        makeVisible(version); await syncNativeBounds(); return true;
      }
      if (same && item?.mode === "video" && surface.dataset.mode === "video-preview" && !nativeVideoChoices.has(item.id)) {
        makeVisible(version); updateAudio(item, "video-preview"); return true;
      }
      if (!item) {
        if (source.custom) {
          if (!same) {
            const image = imageElement(source.custom, "自选风景图片"), ready = await waitForMedia(image, version, "image");
            if (version !== token || ready === "cancelled") return false;
            if (ready !== "ready") { notify("风景图片暂时无法加载，请重新选择图片"); return false; }
            commitMedia(image, "image", source.key);
          }
          setLabel("自选风景图片");
        } else { renderDefaults(); setLabel("默认山谷湖景"); }
        updateAudio(null); return makeVisible(version);
      }
      if (!item.available) { notify(item.reason || "原文件不存在，请重新导入或选择其他壁纸"); return false; }
      setLabel(item.title || "本地壁纸");
      if (item.mode === "video" && !nativeVideoChoices.has(item.id)) {
        const video = make("video", "wp-wallpaper-video");
        video.loop = true; video.muted = muted; video.playsInline = true; video.preload = "auto"; video.src = item.mediaUrl || ""; video.setAttribute("playsinline", "");
        let directFailed = false;
        const unsupported = () => {
          if (directFailed || media !== video || !requestedOpen || !opened || libraryOpened || menuOpened) return;
          directFailed = true; videoFallback(item, token);
        };
        video.addEventListener("loadedmetadata", () => { if (!video.videoWidth) unsupported(); });
        video.addEventListener("loadeddata", () => { if (!video.videoWidth) unsupported(); });
        video.addEventListener("error", unsupported);
        const ready = await waitForMedia(video, version, "video");
        if (version !== token || ready === "cancelled") { discardVideo(video); return false; }
        if (ready !== "ready") {
          discardVideo(video); if (!makeVisible(version)) return false;
          videoFallback(item, version); return true;
        }
        commitMedia(video, "video", source.key);
        if (!makeVisible(version)) { stopVideo(); return false; }
        updateAudio(item, "video"); await playVideo(video, item); return true;
      }
      if (!same) {
        const image = imageElement(item.mode === "image" ? item.mediaUrl || item.previewUrl : item.previewUrl, item.title);
        const ready = await waitForMedia(image, version, "image");
        if (version !== token || ready === "cancelled") return false;
        if (item.mode === "image" && ready !== "ready") { notify("壁纸图片暂时无法加载，请重新选择"); return false; }
        commitMedia(ready === "ready" ? image : null, item.mode === "video" ? "video-preview" : item.mode, source.key);
      }
      if (!makeVisible(version)) return false;
      updateAudio(item);
      if (item.mode === "image") return true;
      if (item.mode === "video") {
        try { return await startNativeVideo(item, version); }
        catch (error) { if (version === token) { videoFallback(item, version, "兼容播放未能启动 · " + errorMessage(error)); notify(errorMessage(error)); } return false; }
      }
      if (item.mode !== "scene") { setLabel((item.title || "本地壁纸") + " · 安全预览"); if (!surface.querySelector(".wp-preview-notice")) notice("安全预览，未执行原项目"); return true; }
      if (!state.nativeAvailable || !state.enginePath) { setLabel("Scene · 仅预览"); if (!surface.querySelector(".wp-preview-notice")) notice("原生引擎不可用。请确认已安装 Wallpaper Engine，并从正常入口启动毛毡板。"); return true; }
      const rect = nativeRect(); if (!rect) { notify("风景区域太小，暂时无法显示原生场景"); return false; }
      setLabel((item.title || "Scene") + " · 正在启动原生场景…");
      try {
        nativeRequested = true; await invoke("openScene", item.id, rect);
        if (disposed || version !== token || !requestedOpen || !opened || libraryOpened || menuOpened) return false;
        surface.dataset.mode = "scene-live"; setLabel((item.title || "Scene") + " · 原生动态"); return true;
      } catch (error) {
        if (version !== token) return false;
        nativeRequested = false; setLabel((item.title || "Scene") + " · 仅预览"); notice("原生场景未启动 · " + errorMessage(error)); notify(errorMessage(error)); return false;
      }
    }
    async function setOpen(on) {
      if (disposed) return false;
      const target = !!on && !document.body.classList.contains("map-open");
      menuOpened = false; if (scMenu) scMenu.hidden = true;
      if (target) { requestedOpen = true; return applyCurrent(); }
      requestedOpen = false; const version = nextToken(); stopVideo();
      if (!await closeNative(false)) { if (version === token) requestedOpen = opened; return false; }
      if (disposed || version !== token) return false;
      if ((immersive || immersionPending) && !await setImmersive(false)) { requestedOpen = opened; return false; }
      if (version !== token) return false;
      opened = false; document.body.classList.toggle("scenery-open", false); scBtn.textContent = "看风景";
      notifyViewActive(false);
      return true;
    }

    function setBusy(on) {
      busy = on;
      for (const element of [projectButton, directoryButton, refreshButton, restoreButton]) element.disabled = on || !backend;
      refreshButton.textContent = on ? "读取中…" : "刷新识别";
    }
    function measureGrid() {
      if (disposed || !libraryOpened || !grid.clientWidth || !root.getComputedStyle) return;
      const style = root.getComputedStyle(grid);
      const columns = style.gridTemplateColumns.trim().split(/\s+/).length;
      const gap = parseFloat(style.columnGap) || 13;
      const innerWidth = grid.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      const height = Math.max(76, Math.round((innerWidth - gap * (columns - 1)) / columns * 9 / 16));
      if (height !== measuredRow) { measuredRow = height; grid.style.setProperty("--wp-card-height", height + "px"); }
    }
    function renderGrid() {
      if (disposed) return;
      const items = filterItems(state.items, search.value, favoritesOnly);
      const stats = state.stats || {}, fragment = document.createDocumentFragment();
      for (const item of items) {
        const card = make("article", "wp-library-card" + (state.selectedId === item.id ? " selected" : "") + (!item.available ? " unavailable" : "")); card.dataset.wallpaperId = item.id;
        const choose = button("", "wp-card-select", item.reason || item.title || "选择壁纸"); choose.disabled = !item.available || selectionBusy;
        choose.setAttribute("aria-label", (item.available ? "选择壁纸：" : "文件不可用：") + (item.title || "未命名"));
        if (item.previewUrl) { const image = make("img", "wp-card-image"); image.src = item.previewUrl; image.alt = ""; image.loading = "lazy"; image.draggable = false; choose.append(image); }
        else choose.append(make("span", "wp-card-placeholder", item.mode === "scene" ? "SCENE" : item.mode === "video" ? "VIDEO" : "PREVIEW"));
        const caption = make("div", "wp-card-caption"); caption.append(make("strong", "wp-card-title", item.title || "未命名壁纸"), make("span", "wp-card-kind", item.available ? label(item) : "项目不可用 · 查看提示"));
        choose.append(caption); choose.addEventListener("click", () => { void chooseItem(item); });
        const favorite = button(item.favorite ? "★" : "☆", "wp-card-icon wp-card-favorite" + (item.favorite ? " active" : ""), item.favorite ? "取消收藏" : "收藏"); favorite.setAttribute("aria-label", item.favorite ? "取消收藏" : "收藏"); favorite.setAttribute("aria-pressed", String(!!item.favorite));
        favorite.addEventListener("click", () => { void preference(item, { favorite: !item.favorite }); });
        const hide = button("×", "wp-card-icon wp-card-hide", "从图库隐藏，不删除文件"); hide.setAttribute("aria-label", "从图库隐藏");
        hide.addEventListener("click", () => { void preference(item, { hidden: true }); });
        card.append(choose, favorite, hide); fragment.append(card);
      }
      grid.replaceChildren(fragment); empty.hidden = items.length !== 0;
      empty.textContent = search.value.trim() ? "没有符合搜索条件的壁纸。" : favoritesOnly ? "还没有收藏，点击壁纸左上角的星标即可收藏。" : "没有找到壁纸。可以导入 Wallpaper Engine 项目、场景包或整个目录。";
      summary.textContent = loadError || `已识别 ${stats.total ?? state.items.length} 个项目 · ${stats.video || 0} 个视频 · ${stats.scene || 0} 个 Scene · ${stats.preview || 0} 个安全预览 · 当前显示 ${items.length} 个`;
      restoreButton.textContent = "恢复隐藏" + (state.hiddenCount ? ` (${state.hiddenCount})` : "");
      restoreButton.disabled = busy || !backend || !state.hiddenCount;
      allButton.classList.toggle("active", !favoritesOnly); favoriteButton.classList.toggle("active", favoritesOnly);
      allButton.setAttribute("aria-pressed", String(!favoritesOnly)); favoriteButton.setAttribute("aria-pressed", String(favoritesOnly));
      measureGrid();
      root.requestAnimationFrame?.(measureGrid);
    }
    async function preference(item, patch) {
      try { accept(await invoke("setPreference", item.id, patch)); }
      catch (error) { notify(errorMessage(error)); }
    }
    async function chooseItem(item) {
      if (selectionBusy || !item?.available) return;
      selectionBusy = true; const version = nextToken(); stopVideo(); renderGrid();
      try {
        if (!await closeNative(false) || version !== token) return;
        const selection = await invoke("select", item.id);
        if (disposed || version !== token) return;
        accept(selection);
        writeStorage("sceneryCustom", null);
        await closeLibrary(false);
        if (disposed || version !== token) return;
        await setOpen(true);
      } catch (error) { notify(errorMessage(error)); }
      finally { selectionBusy = false; renderGrid(); }
    }
    async function openLibrary() {
      if (disposed || libraryOpened) return;
      const version = nextToken(); stopVideo();
      if (!await closeNative(false) || disposed || version !== token) return;
      libraryOpened = true; menuOpened = false; overlay.hidden = false; if (scMenu) scMenu.hidden = true;
      lastFocus = document.activeElement;
      felt?.editFocus?.(true);
      root.setTimeout(() => { if (libraryOpened) search.focus(); }, 80);
      renderGrid();
      if (!backend) summary.textContent = "壁纸接口不可用，请从正常入口重启毛毡板。";
    }
    async function closeLibrary(resume = true) {
      if (!libraryOpened) return;
      libraryOpened = false; overlay.hidden = true; clearTimeout(queryTimer);
      try { if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true }); } catch {}
      felt?.editFocus?.(false);
      if (resume && requestedOpen) await applyCurrent();
    }
    async function load(method = "get", ...args) {
      if (busy) return;
      loadError = "";
      setBusy(true);
      try { accept(await invoke(method, ...args)); if (requestedOpen && !libraryOpened) await applyCurrent(); }
      catch (error) { loadError = errorMessage(error); summary.textContent = loadError; notify(loadError); }
      finally { setBusy(false); renderGrid(); }
    }
    function hideMenu(resume = false) {
      menuOpened = false; if (scMenu) scMenu.hidden = true;
      if (resume && requestedOpen && !libraryOpened) void applyCurrent();
    }
    listen(scBtn, "click", () => { void setOpen(!requestedOpen); });
    listen(scBtn, "contextmenu", async event => {
      event.preventDefault(); if (!scMenu) return;
      if (menuOpened) { hideMenu(true); return; }
      const version = nextToken(); stopVideo();
      if (!await closeNative(false) || disposed || version !== token) return;
      menuOpened = true; scMenu.hidden = false;
    });
    listen(document.getElementById("scLibrary"), "click", () => { void openLibrary(); });
    listen(libraryButton, "click", () => { void openLibrary(); });
    listen(backButton, "click", () => { void setOpen(false); });
    listen(immersiveButton, "click", () => { void setImmersive(!immersive); });
    listen(muteButton, "click", () => { muted = !muted; writeStorage("sceneryMuted", String(muted)); if (media?.tagName === "VIDEO") media.muted = muted; updateAudio(current()); });
    listen(closeButton, "click", () => { void closeLibrary(); });
    listen(overlay, "pointerdown", event => { if (event.target === overlay) void closeLibrary(); });
    listen(projectButton, "click", () => { void load("import", "project"); });
    listen(directoryButton, "click", () => { void load("import", "directory"); });
    listen(refreshButton, "click", () => { void load("refresh"); });
    listen(restoreButton, "click", () => { void load("restoreHidden"); });
    listen(allButton, "click", () => { favoritesOnly = false; renderGrid(); });
    listen(favoriteButton, "click", () => { favoritesOnly = true; renderGrid(); });
    listen(search, "input", renderGrid);
    listen(document, "keydown", event => {
      if (event.key === "Escape") {
        if (immersive || immersionPending) { event.preventDefault(); event.stopImmediatePropagation(); void setImmersive(false); }
        else if (libraryOpened) { event.preventDefault(); event.stopImmediatePropagation(); void closeLibrary(); }
        else if (menuOpened) { event.preventDefault(); event.stopImmediatePropagation(); hideMenu(true); }
        else if (requestedOpen || opened) { event.preventDefault(); void setOpen(false); }
        else if (scMenu && !scMenu.hidden) scMenu.hidden = true;
      }
      if (libraryOpened && event.key === "Tab") {
        const focusable = Array.from(dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex="0"]')).filter(element => element.getClientRects().length);
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }, true);
    listen(document, "mousedown", event => { if (scMenu && menuOpened && !scMenu.contains(event.target) && event.target !== scBtn) hideMenu(true); });
    listen(document.getElementById("scCustom"), "click", async () => {
      hideMenu();
      nextToken(); stopVideo(); if (!await closeNative(false)) return;
      try {
        const files = await felt?.pickPhoto?.(); if (!files?.length) { if (requestedOpen) await applyCurrent(); return; }
        if (backend && state.nativeAvailable) accept(await invoke("select", null));
        else state.selectedId = null;
        writeStorage("sceneryCustom", files[0]);
        await applyCurrent();
        notify("风景已换成你的图片");
      } catch (error) { notify(errorMessage(error)); }
    });
    listen(document.getElementById("scDefault"), "click", async () => {
      hideMenu();
      try { if (backend && state.nativeAvailable) accept(await invoke("select", null)); else state.selectedId = null; writeStorage("sceneryCustom", null); await applyCurrent(); notify("已恢复默认风景"); }
      catch (error) { notify(errorMessage(error)); }
    });
    listen(root, "resize", () => {
      measureGrid();
      clearTimeout(resizeTimer);
      resizeTimer = root.setTimeout(() => {
        void syncNativeBounds();
      }, 120);
    });
    listen(document, "visibilitychange", () => { if (!requestedOpen || libraryOpened) return; if (document.hidden) { nextToken(); stopVideo(); void closeNative(); } else void applyCurrent(); });
    listen(surface, "dblclick", () => { if (immersive) void setImmersive(false); });
    listen(document, "mousemove", event => {
      if (!immersive || !opened || libraryOpened) return;
      if (event.clientY <= 8) { void revealControls(); return; }
      if (!controlsVisible) return;
      if (event.clientY <= 48) { clearTimeout(controlsTimer); controlsTimer = null; }
      else scheduleHideControls();
    });
    listen(toolbar, "pointerenter", () => { clearTimeout(controlsTimer); controlsTimer = null; });
    listen(toolbar, "pointermove", () => { clearTimeout(controlsTimer); controlsTimer = null; });
    listen(toolbar, "pointerleave", scheduleHideControls);
    if (typeof backend?.onRevealControls === "function") {
      const unsubscribe = backend.onRevealControls(() => { void revealControls(); });
      if (typeof unsubscribe === "function") cleanups.push(unsubscribe);
    }
    let observer, gridObserver;
    if (root.MutationObserver) {
      observer = new root.MutationObserver(() => { if (opened && document.body.classList.contains("map-open")) void setOpen(false); });
      observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
    if (root.ResizeObserver) { gridObserver = new root.ResizeObserver(measureGrid); gridObserver.observe(grid); }
    function releaseImmersiveFocus() {
      ++immersionSerial; immersionPending = false; immersive = false; controlsVisible = false;
      clearTimeout(controlsTimer); controlsTimer = null; updateImmersiveControls();
      try { void Promise.resolve(backend?.setImmersive?.(false)).catch(() => {}); } catch {}
    }
    listen(root, "beforeunload", () => { notifyViewActive(false); requestedOpen = false; nextToken(); stopVideo(true); void closeNative(); releaseImmersiveFocus(); toolbar.remove(); });
    renderDefaults(); updateAudio(null); setBusy(false);
    const controller = {
      openLibrary, closeLibrary, setOpen, setImmersive, revealControls,
      choose: id => chooseItem(state.items.find(item => item.id === id)),
      getState: () => ({ opened, requestedOpen, libraryOpened, immersive, controlsVisible, selectedId: state.selectedId, mode: surface.dataset.mode, filteredCount: grid.children.length, muted }),
      dispose() {
        notifyViewActive(false);
        disposed = true; requestedOpen = false; nextToken(); stopVideo(true); void closeNative(); releaseImmersiveFocus();
        opened = false; document.body.classList.toggle("scenery-open", false);
        observer?.disconnect(); gridObserver?.disconnect(); clearTimeout(queryTimer); clearTimeout(resizeTimer); cleanups.forEach(clean => clean());
        overlay.remove(); toolbar.remove(); if (libraryOpened) felt?.editFocus?.(false); delete scenery.__wallpaperController;
      },
    };
    scenery.__wallpaperController = controller;
    if (backend) void load("get");
    return controller;
  }
  return { initSceneryWallpapers, filterItems, sceneRect };
});
