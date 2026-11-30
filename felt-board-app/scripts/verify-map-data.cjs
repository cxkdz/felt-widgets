// Offline read-only audit of the map data and current photo assignments.
const fs = require("node:fs");
const path = require("node:path");

const rendererDir = path.resolve(__dirname, "../renderer");
const mapDir = path.join(rendererDir, "mapdata");
const municipalities = new Set(["110000", "120000", "310000", "500000"]);
const taiwan = "710000";
const sansha = "460300";
const errors = [];
const geographyNotes = [];
const stats = { provinces: 0, regionalFiles: 0, regionalFeatures: 0, cityIndexEntries: 0,
  cityCentersInsideOwnGeometry: 0, photoGroups: 0, photoReferences: 0 };

function issue(check, adcode, details = {}) {
  errors.push({ check, ...(adcode ? { adcode } : {}), ...details });
}

function readJson(name) {
  try { return JSON.parse(fs.readFileSync(path.join(mapDir, name), "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { issue("read-json", null, { dataFile: name, error: error.code || "invalid-json" }); return undefined; }
}

function code(value) {
  const text = String(value ?? "");
  return /^\d{6}$/.test(text) ? text : null;
}

function validPoint(point) {
  return Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)
    && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
}

function samePoint(a, b) {
  return validPoint(a) && validPoint(b) && a[0] === b[0] && a[1] === b[1];
}

function readFeatures(file) {
  const data = readJson(file);
  if (data === undefined) return [];
  if (data?.type !== "FeatureCollection" || !Array.isArray(data.features)) {
    issue("feature-collection", null, { dataFile: file });
    return [];
  }
  return data.features;
}

function validateFeature(feature, adcode, parent, file) {
  const props = feature?.properties;
  const geometry = feature?.geometry;
  if (!adcode || typeof props?.name !== "string" || !props.name.trim() || feature?.type !== "Feature") {
    issue("feature-identity", adcode, { dataFile: file });
    return false;
  }
  if (code(props.parent?.adcode) !== parent) issue("feature-parent", adcode, { expectedParent: parent, dataFile: file });
  if (!validPoint(props.center)) issue("feature-center", adcode, { dataFile: file });
  const polygons = getPolygons(geometry);
  const validRing = ring => Array.isArray(ring) && ring.length >= 4 && ring.every(validPoint) && samePoint(ring[0], ring.at(-1));
  if (!polygons.length || !polygons.every(polygon => Array.isArray(polygon) && polygon.length && polygon.every(validRing))) {
    issue("feature-geometry", adcode, { dataFile: file });
    return false;
  }
  return true;
}

function getPolygons(geometry) {
  if (!Array.isArray(geometry?.coordinates)) return [];
  if (geometry.type === "Polygon") return [geometry.coordinates];
  return geometry.type === "MultiPolygon" ? geometry.coordinates : [];
}

function ringContains([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j], [bx, by] = ring[i];
    const cross = (x - ax) * (by - ay) - (y - ay) * (bx - ax);
    if (Math.abs(cross) < 1e-10 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx)
        && y >= Math.min(ay, by) && y <= Math.max(ay, by)) return true;
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  }
  return inside;
}

function contains(point, geometry) {
  return getPolygons(geometry).some(([outer, ...holes]) => outer && ringContains(point, outer)
    && !holes.some(hole => ringContains(point, hole)));
}

function readProvinces() {
  const regions = new Map();
  for (const feature of readFeatures("china.json")) {
    const id = code(feature?.properties?.adcode);
    if (feature?.properties?.adcode === "100000_JD") continue; // 全国地图附图框。
    if (!validateFeature(feature, id, "100000", "china.json")) continue;
    if (feature.properties.level !== "province") issue("province-level", id);
    if (regions.has(id)) issue("duplicate-province", id);
    regions.set(id, feature);
  }
  stats.provinces = regions.size;
  if (regions.size !== 34) issue("province-count", null, { expected: 34, actual: regions.size });
  return regions;
}

function readRegionalFeatures(provinces) {
  const cities = new Map();
  const files = fs.readdirSync(mapDir).filter(file => /^\d{6}_full\.json$/.test(file));
  const fileCodes = new Set(files.map(file => file.slice(0, 6)));
  stats.regionalFiles = files.length;
  for (const province of provinces.keys()) if (!fileCodes.has(province)) issue("missing-regional-file", province);
  for (const file of files) {
    const province = file.slice(0, 6);
    const provinceFeature = provinces.get(province);
    if (!provinceFeature) issue("unexpected-regional-file", province);
    const features = readFeatures(file);
    stats.regionalFeatures += features.length;
    const wrapped = province === taiwan;
    if (wrapped && features.length !== 1) issue("province-wrapper-count", taiwan, { actual: features.length });
    if (!wrapped && features.length !== provinceFeature?.properties.childrenNum) {
      issue("regional-feature-count", province, { expected: provinceFeature?.properties.childrenNum, actual: features.length });
    }
    const ids = new Set(), names = new Set();
    for (const feature of features) {
      const props = feature?.properties, id = code(props?.adcode);
      if (!validateFeature(feature, id, wrapped ? "100000" : province, file)) continue;
      if (ids.has(id)) issue("duplicate-regional-adcode", id, { province });
      if (names.has(props.name)) issue("duplicate-regional-name", id, { province });
      ids.add(id);
      names.add(props.name);
      if (wrapped) {
        const expected = provinceFeature?.properties;
        if (id !== taiwan || props.level !== "province" || props.name !== expected?.name || !samePoint(props.center, expected?.center)) {
          issue("province-wrapper-identity", taiwan);
        }
      } else if (!municipalities.has(province)) {
        if (cities.has(id)) issue("cross-province-adcode", id, { province });
        cities.set(id, { feature, province });
      }
    }
  }
  // 北京、天津、上海、重庆的照片按全市归档，区界只供地图点击。
  for (const province of municipalities) {
    const feature = provinces.get(province);
    if (feature) cities.set(province, { feature, province });
  }
  return cities;
}

function verifyCityIndex(provinces, expected) {
  const index = readJson("city-centers.json");
  if (index === undefined) return;
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    issue("city-index-shape");
    return;
  }
  stats.cityIndexEntries = Object.keys(index).length;
  if (stats.cityIndexEntries !== 393) issue("city-index-count", null, { expected: 393, actual: stats.cityIndexEntries });
  for (const [id, entry] of expected) {
    const record = index[id];
    if (!record) { issue("missing-city-index", id, { province: entry.province }); continue; }
    const props = entry.feature.properties;
    if (record.name !== props.name || code(record.prov?.adcode) !== entry.province
        || record.prov?.name !== provinces.get(entry.province)?.properties.name || !samePoint(record.center, props.center)) {
      issue("city-index-identity", id, { province: entry.province });
    }
    if (validPoint(record.center)) {
      if (contains(record.center, entry.feature.geometry)) stats.cityCentersInsideOwnGeometry++;
      else if (id === sansha) geographyNotes.push({ adcode: id,
        note: "三沙市的代表点落在原始岛礁边界之外。省级地图使用单独的附图坐标。" });
      else geographyNotes.push({ adcode: id, note: "代表点落在原始辖区边界之外，建议核对边界数据。" });
    }
  }
  for (const id of Object.keys(index)) if (!expected.has(id)) issue("unexpected-city-index", code(id));
}

function verifyPhotoAssignments(validCities) {
  const assignments = readJson("photo-map.json");
  if (assignments === undefined) return;
  if (!assignments || typeof assignments !== "object" || Array.isArray(assignments)) {
    issue("photo-map-shape");
    return;
  }
  const used = new Set();
  for (const [key, photos] of Object.entries(assignments)) {
    const id = code(key);
    stats.photoGroups++;
    if (!id || !validCities.has(id)) issue("unknown-photo-group", id);
    if (!Array.isArray(photos)) { issue("photo-group-shape", id); continue; }
    stats.photoReferences += photos.length;
    const counts = { invalidPath: 0, wrongCityPrefix: 0, duplicateReference: 0, missingFile: 0 };
    for (const photo of photos) {
      const match = typeof photo === "string" && photo.match(/^photos\/map\/(\d{6})_[^/\\\0]+$/);
      if (!match) { counts.invalidPath++; continue; }
      if (match[1] !== id) counts.wrongCityPrefix++;
      const keyForDisk = process.platform === "win32" ? photo.toLowerCase() : photo;
      if (used.has(keyForDisk)) counts.duplicateReference++;
      used.add(keyForDisk);
      try { if (!fs.statSync(path.join(rendererDir, photo)).isFile()) counts.missingFile++; }
      catch { counts.missingFile++; }
    }
    for (const [check, count] of Object.entries(counts)) if (count) issue(check, id, { count });
  }
}

const provinces = readProvinces();
const cities = readRegionalFeatures(provinces);
verifyCityIndex(provinces, cities);
verifyPhotoAssignments(new Set([...cities.keys(), taiwan]));

console.log(JSON.stringify({
  ok: errors.length === 0,
  stats,
  geographyNotes,
  errors,
  dataVReference: [
    { adcode: "130800", name: "承德市", province: "130000", url: "https://geo.datav.aliyun.com/areas_v3/bound/130000_full.json" },
    { adcode: "430700", name: "常德市", province: "430000", url: "https://geo.datav.aliyun.com/areas_v3/bound/430000_full.json" },
  ],
}, null, 2));
process.exitCode = errors.length ? 1 : 0;
