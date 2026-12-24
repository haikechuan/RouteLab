'use strict';
// Resolve literal launch targets, never interpret a shell wrapper or forward its arguments.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFileSync,execFile}=require('node:child_process');
const win=process.platform==='win32';
let winPathCache={at:0,dirs:[]};
function refreshPath(){winPathCache={at:0,dirs:[]}}
function winUserPath(){
 if(!win)return [];
 const now=Date.now();
 if(now-winPathCache.at<15000)return winPathCache.dirs;
 const dirs=[];
 try{
  const reg=path.join(process.env.SystemRoot||'C:\\Windows','System32','reg.exe');
  const out=execFileSync(reg,['query','HKCU\\Environment','/v','Path'],{encoding:'utf8',timeout:800,windowsHide:true,env:childEnv()});
  const m=out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
  if(m){
   for(const raw of m[1].trim().split(';')){
    const expanded=raw.trim().replace(/^"|"$/g,'').replace(/%(USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(x86\))?|SystemRoot|SystemDrive)%/gi,(m,k)=>process.env[k]||m);
    if(!/[%\uFFFD]/.test(expanded)&&allowedDir(expanded))dirs.push(expanded);
   }
  }
 }catch{}
 winPathCache={at:now,dirs};
 return dirs;
}
function allowedDir(dir,cwd=process.cwd(),windows=win){
 const p=windows?path.win32:path.posix;
 if(!dir||/^[\\/]{2}|[\0\r\n]/.test(dir)||!p.isAbsolute(dir)||windows&&!/^[a-z]:[\\/]/i.test(dir))return false;
 const key=x=>windows?p.resolve(x).toLowerCase():p.resolve(x);
 return key(dir)!==key(cwd);
}
function regular(file){
 try{
  if(!allowedDir(path.dirname(file))||!fs.statSync(file).isFile())return false;
  const real=fs.realpathSync.native(file);
  return allowedDir(path.dirname(real),fs.realpathSync.native(process.cwd()))&&allowedDir(path.dirname(real));
 }catch{return false}
}
function resolveCli(file){
 if(!file||!path.isAbsolute(file)||!regular(file))return null;
 if(!/\.(?:cmd|bat|ps1)$/i.test(file)){
  if(win&&!/\.exe$/i.test(file))return null;
  try{fs.accessSync(file,fs.constants.X_OK);return {file,args:[]}}catch{return null}
 }
 if(fs.statSync(file).size>32768)return null;
 const dir=path.dirname(file),cli=path.parse(file).name.toLowerCase();
 const body=fs.readFileSync(file,'utf8'),targets=new Set();
 for(const m of body.matchAll(/["']((?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot|[A-Z]:[\\/])[^"'\r\n]*?\.(?:[mc]?js|exe))["']/gi)){
  const raw=m[1].replace(/^(?:%~dp0|%dp0%|\$basedir|\$PSScriptRoot)[\\/]*/i,'').replaceAll('\\','/');
  if(!/^[\p{L}\p{N} .@+_()/:-]+$/u.test(raw)||raw.startsWith('/')||raw.replace(/^[a-z]:\//i,'').includes(':'))continue;
  const entry=path.resolve(dir,raw),leaf=path.basename(entry).toLowerCase();
  if(leaf==='node.exe')continue;
  if(leaf.endsWith('.exe')){
   if(leaf!==cli+'.exe')continue;
  }else if(!leaf.match(/^[\w.-]+\.[mc]?js$/)||(!entry.replaceAll('\\','/').includes('/node_modules/')&&path.parse(leaf).name!==cli))continue;
  if(regular(entry))targets.add(entry);
 }
 if(targets.size!==1)return null;
 const [target]=targets;
 return /\.exe$/i.test(target)?{file:target,args:[]}:{file:process.execPath,args:[target]};
}
function executable(name,dirs){
 if(!/^[a-z0-9_-]+$/i.test(name))return;
 const more=win?winUserPath():['/usr/local/bin','/opt/homebrew/bin'];
 dirs??=[...new Set([...(process.env.PATH||'').split(path.delimiter),...more,path.join(os.homedir(),'.local','bin')])];
 for(let dir of dirs){
  dir=dir.trim().replace(/^"|"$/g,'');
  if(!allowedDir(dir))continue;
  for(const ext of win?['.exe','.cmd','.bat','.ps1']:['']){
   const file=path.join(dir,name+ext);
   try{if(resolveCli(file))return file}catch{}
  }
 }
}
function childEnv(env=process.env){
 const safe={AGY_CLI_DISABLE_AUTO_UPDATE:'true',MCODE_DISABLE_TELEMETRY:'1',ROUTELAB_IN_PROBE:'1'};
 for(const [k,v] of Object.entries(env)){
  if(/^PATH$/i.test(k)){
   safe[k]=v.split(path.delimiter).map(d=>d.trim().replace(/^"|"$/g,'')).filter(d=>allowedDir(d)&&allowedDir(d,os.homedir())).join(path.delimiter);
  }else if(/^(?:HTTPS?|ALL)_PROXY$/i.test(k)&&v.includes('@')){
   continue; // Authenticated proxy URLs also carry credentials.
  }else if(/^(PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|HOMEDRIVE|HOMEPATH|USERNAME|USERPROFILE|HOME|TMP|TEMP|TMPDIR|APPDATA|LOCALAPPDATA|PROGRAMDATA|LANG|LC_ALL|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|CODEX_HOME|DSH_HOME|MINIMAX_DATA_DIR|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|SYSTEMDRIVE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(k))safe[k]=v;
 }
 return safe;
}
function openOperator(url,callback){
 if(!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#[a-f0-9]{64}$/.test(url))throw Error('无效实验台地址。');
 const exe=path.win32.join(process.env.SystemRoot||'C:\\Windows','explorer.exe');
 execFile(exe,[url],{windowsHide:true,env:childEnv()},callback);
}
module.exports={executable,resolveCli,allowedDir,childEnv,refreshPath,openOperator};
