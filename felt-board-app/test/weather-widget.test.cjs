const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

// Exercise the actual weather definition without Electron, network or user data.
const html = fs.readFileSync(path.join(__dirname, "../renderer/index.html"), "utf8");
const start = html.indexOf("  weather: {"), end = html.indexOf("  battery: {", start);
assert.ok(start >= 0 && end > start);
const definitionSource = "({" + html.slice(start, end) + "}).weather";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(saved = null) {
  const timers = new Map(), requests = [], storage = new Map();
  if (saved) storage.set("weather-city", saved);
  let timerId = 0, picker, pickerCount = 0;
  const temperature = { textContent: "--" }, description = { textContent: "获取中…" };
  const place = { textContent: "选择城市", events: new Map(), addEventListener(name, listener) { this.events.set(name, listener); } };
  const box = { querySelector: selector => selector === ".wg-weather-temp" ? temperature : description };
  const element = { isConnected: true, querySelector: selector => selector === ".wg-weather" ? box : place };
  const cities = [{ n: "杭州", lat: 30.3, lon: 120.2 }, { n: "成都", lat: 30.7, lon: 104.1 }, { n: "上海", lat: 31.2, lon: 121.5 }];
  const context = vm.createContext({
    AbortController,
    WEATHER_CITIES: cities,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    fetch: (url, options) => { const response = deferred(); requests.push({ url, options, response }); return response.promise; },
    setTimeout: (callback, ms) => { const id = ++timerId; timers.set(id, { callback, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    showCityPicker: callback => { picker = callback; ++pickerCount; },
  });
  const definition = vm.runInContext(definitionSource, context);
  definition.init(element);
  const respond = (index, value) => requests[index].response.resolve({ ok: true, json: async () => value });
  return {
    definition, requests, timers, temperature, description, place, storage,
    pickerCount: () => pickerCount,
    respond,
    choose(name) { place.events.get("click")(); picker(cities.find(city => city.n === name)); },
    key(key) { const event = { key, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }; place.events.get("keydown")(event); return event; },
    async timeout(ms) { const entry = [...timers].find(([, timer]) => timer.ms === ms); assert.ok(entry, "Missing expected hard deadline"); timers.delete(entry[0]); entry[1].callback(); await settle(); },
  };
}

test("天气入口：初始可见选择城市并支持Enter/Space，不必等待定位", async () => {
  const h = harness();
  assert.match(h.definition.html(), /role="button" tabindex="0"[^>]*>选择城市/);
  assert.equal(h.place.textContent, "选择城市");
  for (const key of ["Enter", " "]) { const event = h.key(key); assert.ok(event.prevented && event.stopped); }
  h.key("x"); assert.equal(h.pickerCount(), 2);
  await settle();
  assert.equal(h.requests[0].url, "https://ipapi.co/json/");
});

test("天气定位：每源4.5秒包含JSON硬截止，失败不静默冒充杭州且仍能选城", async () => {
  const h = harness(); await settle();
  const body = deferred(); h.requests[0].response.resolve({ ok: true, json: () => body.promise }); await settle();
  await h.timeout(4500);
  assert.equal(h.requests[0].options.signal.aborted, true);
  assert.equal(h.requests[1].url, "https://freeipapi.com/api/json");
  await h.timeout(4500);
  assert.equal(h.temperature.textContent, "--");
  assert.equal(h.description.textContent, "暂时无法定位，请选择城市");
  assert.equal(h.place.textContent, "选择城市"); assert.equal(h.requests.length, 2);
  body.resolve({ latitude: 30.3, longitude: 120.2, city: "杭州" }); await settle();
  assert.equal(h.requests.length, 2, "Late JSON must not start a fallback weather request");
  h.choose("成都"); await settle(); h.respond(2, { current_weather: { temperature: 20, weathercode: 0 } }); await settle();
  assert.equal(h.temperature.textContent, "20°C"); assert.equal(h.description.textContent, "晴");
  assert.equal(h.place.textContent, "成都 · open-meteo");
});

test("天气请求：6秒截止覆盖不响应abort的JSON，迟到正文不能把失败改回成功", async () => {
  const h = harness("杭州"); await settle();
  const body = deferred(); h.requests[0].response.resolve({ ok: true, json: () => body.promise }); await settle();
  await h.timeout(6000);
  assert.equal(h.requests[0].options.signal.aborted, true);
  assert.equal(h.description.textContent, "暂时无法获取，请选择城市"); assert.equal(h.temperature.textContent, "--");
  body.resolve({ current_weather: { temperature: 22, weathercode: 0 } }); await settle();
  assert.equal(h.temperature.textContent, "--"); assert.equal(h.timers.size, 0);
});

test("天气数据：缺失/非数值/非有限或越界温度不显示NaN和虚假天气", async () => {
  for (const value of [undefined, null, "22", NaN, Infinity, -101, 71]) {
    const h = harness("杭州"); await settle();
    h.respond(0, { current_weather: { temperature: value, weathercode: 0 } }); await settle();
    assert.equal(h.temperature.textContent, "--"); assert.equal(h.description.textContent, "暂时无法获取，请选择城市");
  }
});

test("天气代次：用户手选后迟到定位成功或失败都不能覆盖城市或触发后备定位", async () => {
  for (const lateFailure of [false, true]) {
    const h = harness(); await settle(); h.choose("成都"); await settle();
    h.respond(1, { current_weather: { temperature: 20, weathercode: 0 } }); await settle();
    if (lateFailure) h.requests[0].response.reject(new Error("late-network"));
    else h.respond(0, { latitude: 31.2, longitude: 121.5, city: "上海" });
    await settle();
    assert.equal(h.requests.length, 2); assert.equal(h.requests[0].options.signal.aborted, true);
    assert.equal(h.place.textContent, "成都 · open-meteo"); assert.equal(h.temperature.textContent, "20°C");
    assert.equal(h.description.textContent, "晴"); assert.equal(h.storage.get("weather-city"), "成都");
  }
});

test("天气代次：前城市迟到成功或失败都不能覆盖用户新选城市的天气", async () => {
  for (const lateFailure of [false, true]) {
    const h = harness("杭州"); await settle(); h.choose("成都"); await settle();
    h.respond(1, { current_weather: { temperature: 20, weathercode: 0 } }); await settle();
    if (lateFailure) h.requests[0].response.reject(new Error("old-city-network"));
    else h.respond(0, { current_weather: { temperature: 3, weathercode: 71 } });
    await settle();
    assert.equal(h.place.textContent, "成都 · open-meteo"); assert.equal(h.temperature.textContent, "20°C");
    assert.equal(h.description.textContent, "晴"); assert.equal(h.requests.length, 2); assert.equal(h.timers.size, 0);
  }
});
