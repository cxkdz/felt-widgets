// 真实 Windows 媒体探针，不 mock 媒体接口，也不控制用户的播放器。
const path = require("node:path");
const { createSystemMedia } = require("../system-media");

(async () => {
  const errors = [];
  const bridge = createSystemMedia({
    lyricsDir: path.join(__dirname, "../renderer/lyrics"),
    onError: error => errors.push(error.message),
  });
  try {
    await bridge.start();
    if (process.argv.includes("--full")) {
      const until = Date.now() + 35000;
      while (bridge.getSnapshot()?.lyricStatus === "loading" && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 200));
    }
    const media = bridge.getSnapshot();
    console.log(JSON.stringify({
      status: media ? "connected" : errors.length ? "error" : "no-session",
      node: process.versions.node,
      electron: process.versions.electron || null,
      appName: media?.appName || null,
      title: media?.title || null,
      artist: media?.artist || null,
      playing: media?.playing ?? null,
      positionMs: media?.positionMs ?? null,
      durationMs: media?.durationMs ?? null,
      hasCover: !!media?.thumbnail,
      hasLyrics: !!media?.lyrics,
      hasLocalLyrics: !!media?.lyrics && media.lyricSource === "local",
      songId: media?.songId || null,
      timelineSource: media?.timelineSource || null,
      metadataSource: media?.metadataSource || null,
      lyricSource: media?.lyricSource || null,
      lyricStatus: media?.lyricStatus || null,
      timedLyricLines: media?.lyrics?.split(/\r?\n/).filter(line => /\[\d+:\d+/.test(line)).length || 0,
      errors,
    }, null, 2));
    if (errors.length) process.exitCode = 1;
  } finally { await bridge.stop(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
