const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const MapAdmin = require("../renderer/map-admin");

const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const data = name => JSON.parse(fs.readFileSync(path.join(__dirname, "../renderer/mapdata", name + ".json"), "utf8"));
const national = data("china");
const cities = data("city-centers");
const geoCache = { china: national, 河北省: data("130000_full"), 湖南省: data("430000_full"), 台湾省: data("710000_full") };

test("承德市和常德市按行政区代码核对父省并保留完整标签", () => {
  const options = { national, cities, geoCache };
  assert.equal(MapAdmin.resolveArea("130800", options).fullName, "河北省 · 承德市");
  assert.equal(MapAdmin.resolveArea("430700", options).fullName, "湖南省 · 常德市");
  assert.equal(MapAdmin.resolveArea("130800", { ...options, expectedProvince: "430000" }), null);
  assert.equal(MapAdmin.resolveArea("430700", { ...options, expectedProvince: "130000" }), null);
  assert.equal(MapAdmin.areaLabel("承德市", false), "承德市");
  assert.equal(MapAdmin.areaLabel("湖南省", true), "湖南");
});

test("城市索引缺失时通过当前省边界恢复，冲突元数据和未知代码被拒绝", () => {
  assert.equal(MapAdmin.resolveArea("130800", { national, geoCache }).name, "承德市");
  assert.equal(MapAdmin.resolveArea("130800", { national, cities: { "130800": { name: "承德市" } } }).prov.adcode, "130000");
  assert.equal(MapAdmin.resolveArea("130800", { national, cities: { "130800": { name: "承德市", prov: { adcode: "430000" } } } }), null);
  assert.equal(MapAdmin.resolveArea("130800", { national, geoCache, cities: { "130800": { name: "常德市" } } }), null);
  assert.equal(MapAdmin.resolveArea("139999", { national, geoCache }), null);
  assert.equal(MapAdmin.resolveArea("710000", { national, geoCache }).fullName, "台湾省");
});

function codeBetween(from, to) {
  const start = html.indexOf(from, html.indexOf("const MAPD ="));
  const end = html.indexOf(to, start);
  assert.ok(start >= 0 && end > start, "Map renderer test boundaries changed");
  return html.slice(start, end);
}

test("真实地图点击函数按代码跳转并拒绝过时的跨省照片点", () => {
  const MAPD = { view: "china", curProv: null, cities, geoCache };
  const opened = [], drilled = [];
  const context = vm.createContext({ MAPD, window: { MapAdmin }, switching: false,
    MUNI: new Set(["110000", "120000", "310000", "500000"]),
    drillToProv: p => drilled.push(p.adcode), openPop: ad => opened.push(ad) });
  vm.runInContext(codeBetween("function mapArea(", "/* —— 地形") + codeBetween("function onMapClick(", "/* —— 惰性引导"), context);
  context.onMapClick({ name: "河北省", data: { adcode: "430700", name: "常德市" } });
  assert.deepEqual(drilled, ["430000"]);
  MAPD.view = "prov"; MAPD.curProv = "130000";
  context.onMapClick({ name: "承德市", data: { adcode: "430700" } });
  context.onMapClick({ name: "常德市" });
  assert.deepEqual(opened, []);
  context.onMapClick({ name: "承德市" });
  assert.deepEqual(opened, ["130800"]);
  MAPD.curProv = "430000"; MAPD.cities = {};
  context.onMapClick({ name: "常德市" });
  assert.deepEqual(opened, ["130800", "430700"]);
});

test("三沙示意图的轮廓、标签位置和照片点共享同一坐标变换", async () => {
  const raw = data("460000_full");
  const MAPD = { view: "prov", curProv: "460000", cities, photos: { "460300": ["fixture"] }, geoCache: { china: national } };
  const context = vm.createContext({ MAPD, window: { MapAdmin },
    echarts: { registerMap() {} }, readDataFile: async () => JSON.stringify(raw),
    terrainH: () => 1, elevAt: () => 0 });
  vm.runInContext(codeBetween("async function getGeo(", "/* —— 地形")
    + codeBetween("function featCenter(", "const ELEV_STOPS")
    + codeBetween("function cityPts(", "const TOOLTIP"), context);
  const original = raw.features.find(feature => feature.properties.adcode === 460300);
  const full = await context.getGeo("海南省", "460000_full.json");
  const mapped = full.features.find(feature => feature.properties.adcode === 460300);
  for (const point of [mapped.properties.center, mapped.properties.centroid, mapped.geometry.coordinates[0][0][0]]) {
    assert.ok(point[0] >= 112.8 && point[0] <= 114.200001);
    assert.ok(point[1] >= 17 && point[1] <= 18.200001);
  }
  assert.notEqual(mapped.properties.center[0], original.properties.center[0]);
  assert.deepEqual(Array.from(context.cityPts(false)[0].value).slice(0, 2), Array.from(mapped.properties.center));
  assert.equal(context.cityPts(true).length, 0);
  assert.equal(context.litProvSet().has("460000"), true);
});

test("实际照片导入与删除处理在弹窗切换时继续使用原始城市", async () => {
  const handlers = {}, changes = [];
  const MAPD = { curProv: "130000", popAd: "130800", photos: { "130800": ["existing"], "430700": ["other"] } };
  let finishPick, finishDelete;
  const context = vm.createContext({ MAPD,
    window: { felt: { pickCityPhoto: ad => { changes.push(["pick", ad]); return new Promise(resolve => { finishPick = resolve; }); },
      deleteMapPhoto: rel => { changes.push(["delete", rel]); return new Promise(resolve => { finishDelete = resolve; }); } } },
    mapArea: () => true, saveMapPhotos: () => changes.push(["save"]), showToast() {}, rerender() {},
    renderPopGrid: () => changes.push(["popup"]),
    mppAdd: { addEventListener: (event, callback) => { handlers.add = callback; } },
    mppTrack: { addEventListener: (event, callback) => { handlers.remove = callback; } } });
  vm.runInContext(codeBetween('mppAdd.addEventListener("click"', "/* —— 点击"), context);
  const add = handlers.add();
  MAPD.curProv = "430000"; MAPD.popAd = "430700";
  finishPick(["new"]); await add;
  assert.deepEqual(Array.from(MAPD.photos["130800"]), ["existing", "new"]);
  assert.deepEqual(Array.from(MAPD.photos["430700"]), ["other"]);
  MAPD.popAd = "130800";
  const remove = handlers.remove({ target: { closest: () => ({ dataset: { del: "existing" } }) } });
  MAPD.popAd = "430700"; finishDelete(true); await remove;
  assert.deepEqual(Array.from(MAPD.photos["130800"]), ["new"]);
  assert.deepEqual(Array.from(MAPD.photos["430700"]), ["other"]);
  assert.deepEqual(changes, [["pick", "130800"], ["save"], ["delete", "existing"], ["save"]]);
});
