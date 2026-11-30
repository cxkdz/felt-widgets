// Reproducible Windows x64 offline installer. Only this explicit allowlist ships.
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const crypto = require("node:crypto");
const { rendererFiles } = require("./distribution-launch.cjs");
const root = path.resolve(__dirname,"..");
const work = path.join(root,".build-installer");
const payload = path.join(work,"payload");
const output = path.join(root,"dist");
const version = require("../package.json").version;
function run(exe,args,options={}) { const r=cp.spawnSync(exe,args,{cwd:root,windowsHide:true,stdio:"inherit",...options});if(r.error)throw r.error;if(r.status!==0)throw new Error(path.basename(exe)+" failed: "+r.status); }
function copy(from,to) { fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(from,to); }
function files(dir,prefix="") { const result=[];for(const item of fs.readdirSync(dir,{withFileTypes:true})){const rel=prefix?prefix+"/"+item.name:item.name;if(item.isSymbolicLink())throw new Error("Refusing packaged symlink: "+rel);if(item.isDirectory())result.push(...files(path.join(dir,item.name),rel));else if(item.isFile())result.push(rel);}return result.sort(); }
function copyTree(from,to) { for(const name of files(from))copy(path.join(from,name),path.join(to,name)); }
async function build() {
  if(process.platform!=="win32"||process.arch!=="x64")throw new Error("Build on Windows x64.");
  if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error("Installer needs a three-part numeric version.");
  if(fs.existsSync(work)) { if(!fs.existsSync(path.join(work,".felt-installer-build")))throw new Error("Unknown staging directory; refusing to remove it.");fs.rmSync(work,{recursive:true,force:true}); }
  fs.mkdirSync(payload,{recursive:true});fs.writeFileSync(path.join(work,".felt-installer-build"),"generated\n");fs.mkdirSync(output,{recursive:true});
  const app = path.join(payload,"app");
  const sourceFiles=fs.readdirSync(root).filter(name=>/\.js$/.test(name));
  sourceFiles.push("package.json","README.md","scripts/launch.cjs","scripts/distribution-launch.cjs","scripts/distribution-selftest.cjs","assets/tray.ico","assets/tray-256.png");
  sourceFiles.push(...rendererFiles(path.join(root,"renderer")).map(name=>"renderer/"+name));
  for(const name of sourceFiles)copy(path.join(root,name),path.join(app,name));
  console.log("Copying production dependencies and offline runtimes...");
  for(const dependency of ["koffi","windows-media-sessions"])copyTree(path.join(root,"node_modules",dependency),path.join(app,"node_modules",dependency));
  const electronRoot=path.join(root,"node_modules/electron/dist");
  copyTree(electronRoot,path.join(payload,"runtime/electron"));
  copy(process.execPath,path.join(payload,"runtime/node.exe"));
  const nodeLicenseFile=["LICENSE","LICENSE.txt"].map(name=>path.join(path.dirname(process.execPath),name)).find(name=>fs.existsSync(name));
  let nodeLicense;
  if(nodeLicenseFile)nodeLicense=fs.readFileSync(nodeLicenseFile);
  else { const response=await fetch("https://raw.githubusercontent.com/nodejs/node/"+process.version+"/LICENSE",{signal:AbortSignal.timeout(30000)});if(!response.ok)throw new Error("Cannot fetch matching Node license: "+response.status);nodeLicense=Buffer.from(await response.arrayBuffer()); }
  fs.writeFileSync(path.join(payload,"runtime/node-LICENSE.txt"),nodeLicense);
  console.log("Building self-contained Windows media control helper...");
  run("dotnet",["publish","native/system-media/Felt.MediaBridge.csproj","-c","Release","-r","win-x64","--self-contained","true","-p:PublishSingleFile=true","-p:IncludeNativeLibrariesForSelfExtract=true","-p:EnableCompressionInSingleFile=true","-p:DebugType=None","-p:DebugSymbols=false","-o",path.join(work,"native")]);
  copy(path.join(work,"native/felt-media-bridge.exe"),path.join(app,"native/system-media/control/felt-media-bridge.exe"));
  const csc=path.join(process.env.WINDIR||"C:/Windows","Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  run(csc,["/nologo","/target:winexe","/platform:x64","/optimize+","/codepage:65001","/reference:System.Windows.Forms.dll","/win32icon:"+path.join(root,"assets/tray.ico"),"/out:"+path.join(payload,"FeltBoard.exe"),path.join(root,"installer/Launcher.cs")]);
  copy(path.join(root,"installer/THIRD-PARTY-NOTICES.txt"),path.join(payload,"THIRD-PARTY-NOTICES.txt"));
  copyTree(path.join(root,"installer/licenses"),path.join(payload,"licenses"));
  const all=files(payload);
  const forbidden=/(^|\/)(photos|lyrics|verification|\.userdata|chromium|aiwidgets-fallback)(\/|$)|(^|\/)(ai-remote\.json|settings\.json|layout\.json|photo-map\.json|wallpaper-library\.json|HANDOFF\.md)$|\.(?:log|bak|out)$/i;
  const invalid=all.filter(name=>forbidden.test(name));if(invalid.length)throw new Error("Private/runtime files in package: "+invalid.join(", "));
  const required=["FeltBoard.exe","runtime/node.exe","runtime/electron/electron.exe","app/native/system-media/control/felt-media-bridge.exe","app/node_modules/windows-media-sessions/bin/win-x64/windows-media-sessions-backend.exe"];
  for(const name of required)if(!fs.existsSync(path.join(payload,name)))throw new Error("Missing runtime: "+name);
  for(const name of all){if(!/\.(?:js|cjs|json|html|css|md|txt|nsi|cs)$/i.test(name))continue;const body=fs.readFileSync(path.join(payload,name),"utf8");if(/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(body))throw new Error("Possible secret in package: "+name);}
  const manifest=all.map(name=>({path:name,size:fs.statSync(path.join(payload,name)).size,sha256:crypto.createHash("sha256").update(fs.readFileSync(path.join(payload,name))).digest("hex")}));
  fs.writeFileSync(path.join(output,"package-manifest.json"),JSON.stringify({version,arch:"x64",node:process.version,electron:require("electron/package.json").version,files:manifest},null,2)+"\n");
  const uninstall=all.map(name=>'Delete "$INSTDIR\\'+name.replaceAll("/","\\")+'"');
  const directories=new Set();for(const name of all){let dir=path.posix.dirname(name);while(dir!=="."){directories.add(dir);dir=path.posix.dirname(dir);}}
  for(const dir of [...directories].sort((a,b)=>b.split("/").length-a.split("/").length||b.localeCompare(a)))uninstall.push('RMDir "$INSTDIR\\'+dir.replaceAll("/","\\")+'"');
  const unManifest=path.join(work,"uninstall-files.nsh");fs.writeFileSync(unManifest,uninstall.join("\n")+"\n");
  const {NSIS_PATH,NsisTargetOptions}=require("app-builder-lib/out/targets/nsis/nsisUtil");NsisTargetOptions.resolve({});const nsis=await NSIS_PATH();
  const installer=path.join(output,`FeltBoard-Setup-${version}-x64.exe`);
  console.log("Compressing installer (all runtimes included)...");
  const nsisTemp=path.join(work,"nsis-temp");fs.mkdirSync(nsisTemp,{recursive:true});
  run(path.join(nsis,"Bin/makensis.exe"),["/V2","/INPUTCHARSET","UTF8","/DAPP_VERSION="+version,"/DSOURCE_DIR="+root,"/DPAYLOAD_DIR="+payload,"/DOUTPUT_FILE="+installer,"/DUNINSTALL_MANIFEST="+unManifest,path.join(root,"installer/setup.nsi")],{env:{...process.env,TEMP:nsisTemp,TMP:nsisTemp}});
  const sha=crypto.createHash("sha256").update(fs.readFileSync(installer)).digest("hex");fs.writeFileSync(path.join(output,"SHA256SUMS.txt"),sha+"  "+path.basename(installer)+"\n");
  copy(path.join(root,"installer/安装说明.txt"),path.join(output,"安装说明.txt"));
  console.log(JSON.stringify({installer,bytes:fs.statSync(installer).size,sha256:sha,payloadFiles:all.length,payloadBytes:manifest.reduce((sum,item)=>sum+item.size,0)},null,2));
}
build().catch(error=>{console.error(error.stack);process.exitCode=1;});
