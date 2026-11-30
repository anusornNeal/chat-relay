import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {execFileSync} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {FULL_PACKAGE,FULL_API_VERSION,parseManifest} from "../../packages/full-contracts/index.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../../packages/full-contracts/remote-session.mjs";
import {STORE_SCHEMA_VERSION} from "../../packages/full-runtime/src/session/schema.mjs";
import {digest,portablePath,MAX_ARTIFACT_BYTES} from "../../cli/mod-manifest.mjs";
import {readArchive} from "../../cli/mod-cache.mjs";

const BLOCK=512;
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..");
const entrypoint="packages/full-runtime/src/host/bootstrap.mjs";
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const octal=(value,len)=>{const v=value.toString(8).padStart(len-1,"0");assert(v.length===len-1,"tar_field_overflow");return v+"\0";};
function tarHeader(name,size,executable){
  const h=Buffer.alloc(BLOCK),put=(str,offset,len)=>{assert(Buffer.byteLength(str)<=len,"tar_field_overflow");h.write(str,offset,len,"ascii");};
  let prefix="",leaf=name;
  if(name.length>100){const parts=name.split("/");while(parts.length>1&&parts.join("/").length>100){prefix+=(prefix?"/":"")+parts.shift();}leaf=parts.join("/");}
  put(leaf,0,100);put(octal(executable?0o755:0o644,8),100,8);put(octal(0,8),108,8);put(octal(0,8),116,8);put(octal(size,12),124,12);put(octal(0,12),136,12);h.fill(32,148,156);h[156]=48;put("ustar\0",257,6);put("00",263,2);put(prefix,345,155);
  put(h.reduce((sum,n)=>sum+n,0).toString(8).padStart(6,"0")+"\0 ",148,8);
  return h;
}
export function encodeArchive(entries){
  const chunks=[];let size=2*BLOCK;
  const sorted=[...entries].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  for(const {name,data,executable=false} of sorted){
    portablePath(name);assert(Buffer.isBuffer(data),"tar_data_required");
    const pad=(BLOCK-data.length%BLOCK)%BLOCK;
    size+=BLOCK+data.length+pad;
    assert(size<=MAX_ARTIFACT_BYTES,"full_artifact_too_large");
    chunks.push(tarHeader(name,data.length,executable),data,Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(2*BLOCK));
  const bytes=Buffer.concat(chunks,size);readArchive(bytes);return bytes;
}
const git=(...args)=>execFileSync("git",["-C",repo,...args],{encoding:"utf8",maxBuffer:8*1024*1024});
async function copyRegular(source,target){
  const st=await fs.lstat(source);
  assert(st.isFile()&&!st.isSymbolicLink(),"unsafe_packaging_source");
  await fs.mkdir(path.dirname(target),{recursive:true});
  await fs.copyFile(source,target);
}
async function collect(root,relative="",result=[],budget={bytes:1024}){
  for(const ent of await fs.readdir(path.join(root,relative),{withFileTypes:true})){
    const name=relative?relative+"/"+ent.name:ent.name;
    portablePath(name);
    assert(!ent.isSymbolicLink(),"unsafe_packaging_source");
    if(ent.isDirectory()){await collect(root,name,result,budget);continue;}
    assert(ent.isFile(),"unsafe_packaging_source");
    const stat=await fs.lstat(path.join(root,name));
    assert(stat.isFile()&&!stat.isSymbolicLink(),"unsafe_packaging_source");
    budget.bytes+=BLOCK+Math.ceil(stat.size/BLOCK)*BLOCK;assert(budget.bytes<=MAX_ARTIFACT_BYTES,"full_artifact_too_large");
    result.push({name,data:await fs.readFile(path.join(root,name)),executable:name==="gui/chat-relay-full-desktop"||name==="gui/chat-relay-full-desktop.exe"||name==="native/relay-full-job.exe"});
  }
  return result;
}
export async function checkInstalledClosure(root){
  // Import every production module except the supervised bootstrap/worker entry;
  // verify node:sqlite and the actual installed parser in a disposable process.
  const script=`import {DatabaseSync} from "node:sqlite"; const db=new DatabaseSync(":memory:"); db.exec("CREATE TABLE smoke(x INTEGER)"); db.close();
    const parser=await import("./packages/full-runtime/src/intelligence/graph/parse.mjs");
    if(parser.supportedLanguage("a.ts")!=="js-ts") throw Error("parser unavailable");
    const {readdir}=await import("node:fs/promises");
    const path=await import("node:path");const {pathToFileURL}=await import("node:url");
    for(const name of await readdir("./packages/full-runtime/src",{recursive:true})){
      if(name.endsWith(".mjs")&&!name.split(path.sep).includes("node_modules")&&!["bootstrap.mjs","worker.mjs"].includes(path.basename(name))) await import(pathToFileURL(path.resolve("packages/full-runtime/src",name)).href);
    }`;
  execFileSync(process.execPath,["--input-type=module","-e",script],{cwd:root,timeout:30000,stdio:"pipe",env:{...process.env,NODE_PATH:""}});
}
export function checkNativeHeader(header,platform,arch){
  assert(Buffer.isBuffer(header)&&header.length>=64&&["x64","arm64"].includes(arch),"invalid_native_binary");
  if(platform==="win32"){
    const offset=header.readUInt32LE(60);
    assert(header.toString("ascii",0,2)==="MZ"&&offset<=header.length-24&&header.toString("hex",offset,offset+4)==="50450000","invalid_native_pe");
    assert(header.readUInt16LE(offset+4)===(arch==="x64"?0x8664:0xaa64),"native_arch_mismatch");
  }else if(platform==="linux"){
    assert(header.toString("hex",0,4)==="7f454c46"&&header[4]===2&&header[5]===1,"invalid_native_elf");
    assert(header.readUInt16LE(18)===(arch==="x64"?62:183),"native_arch_mismatch");
  }else if(platform==="darwin"){
    assert(header.readUInt32LE(0)===0xfeedfacf,"invalid_native_macho");
    assert(header.readUInt32LE(4)===(arch==="x64"?0x01000007:0x0100000c),"native_arch_mismatch");
  }else throw Error("invalid_packaging_target");
}
async function verifyNativeBinary(file){
  const handle=await fs.open(file,"r");
  try{
    const buf=Buffer.alloc(1024*1024);const {bytesRead}=await handle.read(buf,0,buf.length,0);
    checkNativeHeader(buf.subarray(0,bytesRead),process.platform,process.arch);
  }finally{await handle.close();}
}
export async function buildCandidate({output,version,mode="headless",binary,offline=false}){
  assert(["headless","gui"].includes(mode),"invalid_packaging_mode");
  assert(typeof version==="string"&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/.test(version),"invalid_packaging_version");
  const artifactVersion=version+(version.includes("-")?".":"-")+mode;
  assert(typeof output==="string"&&output.length>0,"output_required");
  assert(["win32","darwin","linux"].includes(process.platform)&&["x64","arm64"].includes(process.arch),"invalid_packaging_target");
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-full-stage-"));
  let result;
  try{
    const sourceCommit=git("rev-parse","HEAD").trim(),sourceStatus=git("status","--porcelain","--untracked-files=normal");
    const files=git("ls-files","-z","--","packages/full-contracts","packages/full-runtime").split("\0").filter(Boolean);
    const sourceEntries=[],workingEntries=[];
    for(const name of files.sort()){
      portablePath(name);
      const stat=await fs.lstat(path.join(repo,name));assert(stat.isFile()&&!stat.isSymbolicLink(),"unsafe_packaging_source");
      const working=await fs.readFile(path.join(repo,name));workingEntries.push([name,digest(working)]);
      // A clean release stages the immutable Git bytes, independent of checkout
      // CRLF conversion. Dirty candidates intentionally stage current review bytes.
      const bytes=sourceStatus.trim()?working:execFileSync("git",["-C",repo,"show",sourceCommit+":"+name],{maxBuffer:8*1024*1024,windowsHide:true});
      await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});await fs.writeFile(path.join(root,name),bytes,{flag:"wx"});
      sourceEntries.push([name,digest(bytes)]);
    }
    const workingFingerprint=digest(Buffer.from(JSON.stringify(workingEntries)));
    const sourceFingerprint=digest(Buffer.from(JSON.stringify(sourceEntries)));
    const graph=path.join(root,"packages/full-runtime/src/intelligence/graph");
    // Lockfile installs in an isolated stage only. No lifecycle scripts or
    // global dependency installs. Remove npm-generated symlink/shim metadata.
    const npmCli=process.env.npm_execpath;
    const args=["ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund",...(offline?["--offline"]:[])];
    if(npmCli&&npmCli.endsWith(".js"))execFileSync(process.execPath,[npmCli,...args],{cwd:graph,timeout:120000,stdio:"inherit"});
    else if(process.platform==="win32")execFileSync("cmd.exe",["/d","/s","/c","npm",...args],{cwd:graph,timeout:120000,stdio:"inherit"});
    else execFileSync("npm",args,{cwd:graph,timeout:120000,stdio:"inherit"});
    for(const name of [".bin",".package-lock.json"])await fs.rm(path.join(graph,"node_modules",name),{recursive:true,force:true});
    const parser=JSON.parse(await fs.readFile(path.join(graph,"node_modules/typescript/package.json"),"utf8"));
    const lock=JSON.parse(await fs.readFile(path.join(graph,"package-lock.json"),"utf8"));
    assert(parser.version===lock.packages["node_modules/typescript"].version,"parser_lock_mismatch");
    if(mode==="gui"){
      assert(typeof binary==="string"&&binary.length>0,"native_binary_required");
      const native=path.join(root,"gui",process.platform==="win32"?"chat-relay-full-desktop.exe":"chat-relay-full-desktop");
      await copyRegular(path.resolve(binary),native);await verifyNativeBinary(native);
    }else assert(!binary,"headless_must_not_include_gui");
    // Native helper is optional and built only for the actual Windows target.
    // It is covered by the same signed artifact digest as the runtime.
    const nativeJobs=process.platform==="win32"&&["x64","arm64"].includes(process.arch);
    if(nativeJobs){
      const native=path.join(root,"native","relay-full-job.exe");
      await fs.mkdir(path.dirname(native),{recursive:true});
      execFileSync("rustc",["--edition=2021","-C","opt-level=s","-C","panic=abort","-C","strip=symbols",path.join(root,"packages/full-runtime/src/resources/windows-job.rs"),"-o",native],{timeout:120000,stdio:"inherit",windowsHide:true});
      await verifyNativeBinary(native);
    }
    const core=JSON.parse(await fs.readFile(path.join(repo,"package.json"),"utf8"));
    const sourceAfter=[];for(const name of files)sourceAfter.push([name,digest(await fs.readFile(path.join(repo,name)))]);
    assert(sourceCommit===git("rev-parse","HEAD").trim()&&sourceStatus===git("status","--porcelain","--untracked-files=normal")&&workingFingerprint===digest(Buffer.from(JSON.stringify(sourceAfter))),"source_changed_during_packaging");
    const binaries={};
    for(const name of [...(mode==="gui"?["gui/"+(process.platform==="win32"?"chat-relay-full-desktop.exe":"chat-relay-full-desktop")]:[]),...(nativeJobs?["native/relay-full-job.exe"]:[])])binaries[name]=digest(await fs.readFile(path.join(root,name)));
    const metadata={version:artifactVersion,sourceFingerprint,sourceFingerprintScope:"tracked-runtime-and-contracts",sourceCommit,sourceDirty:!!sourceStatus.trim(),binaries,guiSourceProvenance:mode==="gui"?"externally-built-binary-requires-build-evidence":"not-applicable",guiRenderer:mode!=="gui"?"none":process.platform==="win32"?"win32-native-controls":"tauri-webview",platform:process.platform,arch:process.arch,mode,nodeEngine:core.engines.node,buildNode:process.version,storage:"node:sqlite",parser:{name:"typescript",version:parser.version,integrity:lock.packages["node_modules/typescript"].integrity},prerequisites:mode==="headless"?["Compatible Node.js with node:sqlite"]:process.platform==="win32"?["Compatible Node.js with node:sqlite","Windows native controls"]:process.platform==="darwin"?["Compatible Node.js with node:sqlite","System WKWebView"]:["Compatible Node.js with node:sqlite","GTK 3","WebKitGTK 4.1"],nativeSigning:"not-verified",releaseStatus:"unsigned-candidate",desktopAutomation:"not-provided-by-gui"};
    await fs.writeFile(path.join(root,"release-metadata.json"),JSON.stringify(metadata,null,2)+"\n");
    await checkInstalledClosure(root);
    const archive=encodeArchive(await collect(root));
    // Advertise integrated session, workspace and intelligence
    // providers. All other module implementations remain private.
    const raw={packageName:FULL_PACKAGE,apiVersion:FULL_API_VERSION,version:artifactVersion,coreVersions:[core.version],platform:process.platform,arch:process.arch,sha256:digest(archive),sizeBytes:archive.length,capabilities:REMOTE_FULL_CAPABILITIES.filter(cap=>(!cap.startsWith("full.jobs")||nativeJobs)&&(cap!=="full.desktop"||["win32","darwin"].includes(process.platform))),entrypoint,schema:{minReadable:0,maxReadable:STORE_SCHEMA_VERSION,writeVersion:STORE_SCHEMA_VERSION},metadata};
    parseManifest(raw);
    const destination=path.resolve(output,artifactVersion+"-"+process.platform+"-"+process.arch);
    await fs.mkdir(path.resolve(output),{recursive:true});
    const stage=await fs.mkdtemp(path.join(path.resolve(output),".candidate-"));
    try{
      await fs.writeFile(path.join(stage,"artifact.tar"),archive,{flag:"wx"});
      await fs.writeFile(path.join(stage,"manifest.unsigned.json"),JSON.stringify(raw,null,2)+"\n",{flag:"wx"});
      try{await fs.lstat(destination);throw Error("candidate_exists");}catch(error){if(error.code!=="ENOENT")throw error;}
      await fs.rename(stage,destination);
    }finally{await fs.rm(stage,{recursive:true,force:true});}
    result={destination,version:artifactVersion,bytes:archive.length,sha256:raw.sha256,releaseStatus:"unsigned-candidate"};
  }finally{await fs.rm(root,{recursive:true,force:true});}
  return result;
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const {values}=parseArgs({options:{output:{type:"string"},version:{type:"string"},mode:{type:"string",default:"headless"},binary:{type:"string"},offline:{type:"boolean",default:false}}});
  console.log(JSON.stringify(await buildCandidate(values),null,2));
}
