const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const executable = path.join(__dirname, "../native/system-media/publish/felt-media-bridge.exe");
const child = spawn(executable, ["--once"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
let errors = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", value => output += value);
child.stderr.on("data", value => errors += value);
const timeout = setTimeout(() => child.kill(), 7000);
child.once("error", error => { console.error(error.message); process.exitCode = 1; });
child.once("exit", code => {
  clearTimeout(timeout);
  const messages = output.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const data = messages.find(message => message.type === "sessions");
  const sessions = (data?.sessions || []).map(session => {
    if (process.argv.includes("--capture") && /^data:image\//.test(session.thumbnail || "") && session.sourceAppUserModelId === "cloudmusic.exe") {
      const directory = path.join(__dirname, "../native/system-media/verification");
      fs.mkdirSync(directory, { recursive: true });
      const [, mime, base64] = session.thumbnail.match(/^data:(image\/[^;]+);base64,(.*)$/);
      const ext = mime === "image/jpeg" ? "jpg" : ["png", "webp", "gif", "bmp"].find(ext => mime === "image/" + ext) || "bin";
      fs.writeFileSync(path.join(directory, "current-cover." + ext), Buffer.from(base64, "base64"));
    }
    return { app: session.sourceAppUserModelId, title: session.title, artist: session.artist,
      status: session.playbackStatus, timeline: session.timeline,
      thumbnailLength: session.thumbnail?.length || 0 };
  });
  console.log(JSON.stringify({ code, sessions, errors, diagnostics: messages.filter(message => message.type === "error") }, null, 2));
  if (code !== 0 || !data) process.exitCode = 1;
});
