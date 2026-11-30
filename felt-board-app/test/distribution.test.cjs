const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { rendererFiles, prepareDistribution } = require("../scripts/distribution-launch.cjs");
test("安装静态文件白名单排除个人数据，升级保留照片、布局、城市索引和本机令牌", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "felt-dist-"));
  try {
    const appRoot = path.join(root,"install","app"), dataRoot=path.join(root,"data");
    for(const [name,body] of Object.entries({"index.html":"new","theme.css":"css","lib/echarts.min.js":"js","mapdata/china.json":"{}","photos/private.jpg":"personal","layout.json":"private","mapdata/photo-map.json":"private","aiwidgets-fallback/api-news.json":"private"})) { const file=path.join(appRoot,"renderer",name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body); }
    const electron=path.join(root,"install/runtime/electron/electron.exe");fs.mkdirSync(path.dirname(electron),{recursive:true});fs.writeFileSync(electron,"");
    const protectedFiles={"renderer/photos/own.jpg":"photo","renderer/layout.json":"layout","renderer/mapdata/photo-map.json":"map","ai-remote.json":"secret"};
    for(const [name,body] of Object.entries(protectedFiles)){const file=path.join(dataRoot,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);}
    assert.deepEqual(rendererFiles(path.join(appRoot,"renderer")),["index.html","lib/echarts.min.js","mapdata/china.json","theme.css"]);
    const env={FELT_DATA_DIR:dataRoot,ELECTRON_RUN_AS_NODE:"1"};
    const result=prepareDistribution({appRoot,env});
    assert.equal(result.staticFiles,4);assert.equal(env.ELECTRON_RUN_AS_NODE,undefined);assert.equal(env.FELT_ELECTRON_EXE,electron);
    assert.equal(fs.readFileSync(path.join(dataRoot,"renderer/index.html"),"utf8"),"new");
    for(const [name,body] of Object.entries(protectedFiles))assert.equal(fs.readFileSync(path.join(dataRoot,name),"utf8"),body);
    assert.equal(fs.existsSync(path.join(dataRoot,"renderer/photos/private.jpg")),false);
    assert.equal(fs.existsSync(env.DOTNET_BUNDLE_EXTRACT_BASE_DIR),true);
    assert.throws(()=>prepareDistribution({appRoot,env:{FELT_DATA_DIR:appRoot}}),/outside/);
    assert.throws(()=>prepareDistribution({appRoot,env:{}}),/absolute/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
