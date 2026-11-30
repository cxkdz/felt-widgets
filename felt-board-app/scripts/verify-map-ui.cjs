// Opens the real map through the app and exercises the province/city click path.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const output = path.join(__dirname, "../verification");
app.setPath("userData", path.join(output, "media-test-profile"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let passed = false;
const deadline = setTimeout(() => { console.error("MAP_UI_FAIL timeout"); app.exit(1); }, 30000);

app.on("web-contents-created", (event, contents) => {
  contents.once("did-finish-load", async () => {
    try {
      BrowserWindow.fromWebContents(contents)?.showInactive();
      contents.setBackgroundThrottling(false);
      const run = code => contents.executeJavaScript(code);
      async function waitFor(code) {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (await run(code)) return;
          await delay(100);
        }
        throw new Error("Map did not reach: " + code);
      }
      await run("openMap(); void 0;");
      await waitFor("Boolean(MAPD.chart && MAPD.geoCache.china && MAPD.chart.getOption()?.geo?.length)");
      const checked = [];
      for (const [province, provinceCode, city, cityCode] of [
        ["河北省", "130000", "承德市", "130800"],
        ["湖南省", "430000", "常德市", "430700"],
      ]) {
        await run(`onMapClick({name:${JSON.stringify(province)}}); void 0;`);
        await waitFor(`!switching && MAPD.curProv === ${JSON.stringify(provinceCode)}`);
        const state = await run(`(() => {
          const city = ${JSON.stringify(city)};
          const candidates = MAPD.chart.getOption().geo[0].regions;
          const label = candidates.find(region => region.name === city).label.formatter({name: city});
          onMapClick({name: city});
          return {label, heading: document.getElementById("mppName").textContent, popupCode: MAPD.popAd};
        })()`);
        assert.deepEqual(state, { label: city, heading: province + " · " + city, popupCode: cityCode });
        checked.push(state);
        await run("backToChina(); void 0;");
        await waitFor("!switching && MAPD.view === 'china'");
      }
      fs.writeFileSync(path.join(output, "map-ui.json"), JSON.stringify({ ok: true, checked }, null, 2));
      console.log("MAP_UI_OK " + JSON.stringify(checked));
      passed = true;
    } catch (error) { console.error("MAP_UI_FAIL " + error.stack); }
    finally { clearTimeout(deadline); app.quit(); }
  });
});
app.on("quit", () => { if (!passed) process.exitCode = 1; });
require("../main.js");
