// Administrative identity is keyed by adcode; display names never determine a
// city's parent. The bundled boundaries are a snapshot, not live survey data.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MapAdmin = api;
})(typeof window === "object" ? window : globalThis, function () {
  const code = value => /^\d{6}$/.test(String(value || "")) ? String(value) : null;
  const coordinate = value => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
    && value[0] >= -180 && value[0] <= 180 && value[1] >= -90 && value[1] <= 90;
  function provinces(national) {
    return (national?.features || []).filter(feature => code(feature.properties?.adcode)
      && feature.properties?.level === "province" && feature.properties?.name).map(feature => ({
      adcode: String(feature.properties.adcode), name: feature.properties.name, feature,
    }));
  }
  function provinceByCode(adcode, national) {
    const ad = code(adcode);
    return ad ? provinces(national).find(province => province.adcode === ad.slice(0, 2) + "0000") || null : null;
  }
  function resolveArea(adcode, { cities = {}, national, geoCache = {}, expectedProvince = null } = {}) {
    const ad = code(adcode), province = provinceByCode(ad, national);
    if (!ad || !province || (expectedProvince && province.adcode !== String(expectedProvince))) return null;
    const indexed = cities?.[ad];
    if (indexed?.prov?.adcode != null && String(indexed.prov.adcode) !== province.adcode) return null;
    if (indexed?.prov?.name && indexed.prov.name !== province.name) return null;
    const features = geoCache[province.name]?.features || [];
    const feature = features.find(item => String(item.properties?.adcode) === ad)
      || (ad === province.adcode ? province.feature : null);
    const properties = feature?.properties;
    if (properties?.parent?.adcode != null && String(properties.parent.adcode) !== province.adcode
      && !(ad === province.adcode && String(properties.parent.adcode) === "100000")) return null;
    if (properties?.name && indexed?.name && properties.name !== indexed.name) return null;
    const name = properties?.name || indexed?.name;
    if (!name || (!feature && !indexed)) return null;
    const center = coordinate(indexed?.center) ? indexed.center : coordinate(properties?.center) ? properties.center : null;
    return { adcode: ad, name, center, prov: { adcode: province.adcode, name: province.name },
      fullName: province.name === name ? name : province.name + " · " + name, feature: feature || null };
  }
  function provinceLabel(name) {
    return String(name || "").replace(/(维吾尔|壮族|回族)?自治区$|特别行政区$|省$|市$/, "");
  }
  function areaLabel(name, national) { return national ? provinceLabel(name) : String(name || ""); }
  return { code, coordinate, provinces, provinceByCode, resolveArea, provinceLabel, areaLabel };
});
