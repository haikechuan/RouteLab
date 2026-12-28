'use strict';
// Read-only startup diagnostics: no telemetry scan, CLI activation, account access or model work.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net');
const {home,ensure}=require('./ledger.cjs'),{address}=require('./gateway.cjs');
const {executable,resolveCli}=require('./probes.cjs');
const engines=require('./package.json').engines;
const ok='已确认',manual='待本人核验',skip='未检查',bad='异常';
function probeGateway(base,timeout=800){
 let endpoint;
 try{endpoint=address(base)}catch{return Promise.resolve('absent')}
 return new Promise(resolve=>{
  const socket=net.connect(endpoint);
  function done(state){socket.destroy();resolve(state)}
  socket.once('connect',()=>done('occupied'));
  socket.once('error',e=>done(['ENOENT','ECONNREFUSED'].includes(e.code)?'absent':'unavailable'));
  socket.setTimeout(timeout,()=>done('timeout'));
 });
}
function checkAbi(target,abi=process.versions.modules){
 // Inspect the ABI tag in common native binding exports without loading the module.
 if(!target||!target.args.length)return null;
 const entry=target.args[0];
 let dir=path.dirname(entry);
 for(let i=0;i<5&&dir!==path.dirname(dir);i++,dir=path.dirname(dir)){
  const binding=path.join(dir,'node_modules','better-sqlite3','build','Release','better_sqlite3.node');
  const st=fs.lstatSync(binding,{throwIfNoEntry:false});
  if(!st?.isFile()||st.size>16*1024*1024)continue;
  const tag=fs.readFileSync(binding).toString('latin1').match(/node_register_module_v(\d+)/);
  if(tag)return tag[1]===String(abi)?'compatible':'native_module_mismatch';
 }
 return null;
}
async function inspect(options={},deps={}){
 const checks=[],add=(name,status,message,details={})=>checks.push({name,status,message,...details});
 const major=Number(process.versions.node.split('.')[0]),minimum=Number(engines.node.match(/\d+/)[0]);
 add('node',major>=minimum?ok:bad,process.execPath+' · '+process.version+' · 需要 '+engines.node+' · ABI '+process.versions.modules,
  {path:process.execPath,major,required:engines.node,abi:process.versions.modules});
 const flags=['ROUTELAB_HOME','ROUTELAB_PROFILE','ROUTELAB_MODEL_PROFILE','ROUTELAB_AGY_PARTNER','ROUTELAB_DSH_LOGIN_CONFIRMED',
  'ROUTELAB_MCODE_LOGIN_CONFIRMED','DEEPSEEK_API_KEY','ROUTELAB_MAX_CALLS','ROUTELAB_SHARED_CALLS','ROUTELAB_SHARED_TOKENS'];
 const switches=Object.fromEntries(flags.map(k=>[k,/_CONFIRMED$|_PARTNER$/.test(k)?process.env[k]==='1':!!process.env[k]]));
 const profile=options.profile||process.env.ROUTELAB_PROFILE;
 add('mode',ok,(profile?'指定资源配置':'默认资源配置')+(options.alma?' · Alma 配置检查':'')+' · '+flags.filter(k=>switches[k]).join('、'),{switches});
 if(profile){
  try{require('./bridge.cjs').resources({profile});add('profile',ok,'资源配置有效')}
  catch{add('profile',bad,'资源配置不可用，请核对文件和格式')}
 }
 try{
  const registry=require('./model-filter.cjs').loadModelRegistry(options.registry);
  if(!registry?.families)throw Error();
  add('registry',ok,'可读取模型注册表');
 }catch{add('registry',bad,'模型注册表无法读取或内容无效')}
 const clis=new Set([...require('./adapters.cjs').all().map(a=>a.cli).filter(Boolean),'ollama','lms']);
 if(options.alma)clis.add('alma');
 for(const cli of clis){
  try{
   const file=(deps.find??executable)(cli);
   if(!file){add(cli,skip,'未找到可解析的 CLI');continue}
   const target=(deps.resolve??resolveCli)(file);
   if(!target){add(cli,bad,'启动包装器无法解析');continue}
   const abi=(deps.abi??checkAbi)(target);
   add(cli,abi==='native_module_mismatch'?bad:manual,file+' → '+target.file+(target.args.length?' '+target.args[0]:'')+
    (abi==='native_module_mismatch'?' · 原生模块 ABI 与当前 Node 不兼容':abi?' · 已检出匹配的原生模块 ABI':' · 原生模块 ABI 未检查')+
    '。仅检查启动路径，即使 --help 成功也不能证明登录或实际执行。',{path:file,launcher:target.file,entry:target.args[0]??null,abi});
  }catch{add(cli,bad,'无法只读核验启动路径')}
 }
 let base=null,exists=false;
 try{
  base=home();exists=!!ensure(base,false);
  const ledger=exists&&!!ensure(path.join(base,'ledger'),false);
  const history=exists&&['outputs','workflows','history'].some(d=>!!ensure(path.join(base,d),false));
  add('dataDir',ok,base+' · '+(exists?'目录存在':'目录尚未创建')+' · 账本'+(ledger?'存在':'无')+' · 历史'+(history?'存在':'无')+
   '。宿主与实验台须使用相同的 ROUTELAB_HOME。',{path:base,exists,ledger,history});
 }catch{base=null;add('dataDir',bad,'请核对 ROUTELAB_HOME 是否为独立本地目录。')}
 const gateway=base&&exists?await probeGateway(base):'absent';
 add('gateway',gateway==='occupied'?ok:gateway==='absent'?skip:bad,
  gateway==='occupied'?'已有实例监听该数据目录，请查看原启动窗口。':gateway==='absent'?'未发现运行中的实验台。':'无法确认管道状态。',{state:gateway});
 return {schemaVersion:2,readOnly:true,checks};
}
const format=report=>report.checks.map(x=>'['+x.status+'] '+x.name+' · '+x.message).join('\n');
module.exports={inspect,format,probeGateway,checkAbi};
