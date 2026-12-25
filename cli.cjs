'use strict';
const fs=require('node:fs'),path=require('node:path');
const {parseArgs}=require('node:util');
const {version}=require('./package.json');

const help='RouteLab '+version+'\n'+
  '任务正文仅从 UTF-8 标准输入读取，最多 1800 字。\n'+
  '  echo "1+1" | node cli.cjs --demo\n'+
  '  node cli.cjs [--stdin] [--live | --verified-only] [--profile 文件]\n'+
  '  node cli.cjs --scan | --desktop  [--profile 文件] [--verified-only]\n'+
  '  node cli.cjs --config | --codex | --dsh  [--board] [--demo | --live | --verified-only] [--profile 文件]\n'+
  '  node cli.cjs --config | --codex | --dsh  --gateway  （连接本机实验台）\n'+
  '  node cli.cjs --config --execute 已有输出目录 [--profile 文件]\n'+
  '  node cli.cjs --fact-requests [--registry 文件]\n'+
  '  node cli.cjs --apply-fact-proposal 提案.json [--confirm-diff 摘要] [--ack-anomaly] [--verify] [--registry 文件] [--snapshot-dir 目录]\n'+
  '  node cli.cjs --verify-model <poolId:modelId> [--effort 强度] [--dry-run] [--registry 文件] [--snapshot-dir 目录]\n'+
  '  node cli.cjs --rollback-registry [--snapshot 快照名] [--registry 文件] [--snapshot-dir 目录]\n'+
  '  node cli.cjs --help | --version\n'+
  '--alma 额外读取本机 Alma 模型与月度用量，默认不访问宿主接口。\n'+
  '默认采集本机资源。单独指定 --profile 时只读取快照。--scan 和 --desktop 总会采集。\n'+
  '--demo 使用模拟资源，不能与 --profile 合用。接入配置只打印，不写入宿主。';

function options(args){
 const flag={type:'boolean'};
 let parsed;
 try{
  parsed=parseArgs({args,strict:true,allowPositionals:false,tokens:true,options:{
   help:{...flag,short:'h'},version:{...flag,short:'v'},demo:flag,live:flag,'verified-only':flag,
   profile:{type:'string'},stdin:flag,scan:flag,desktop:flag,config:flag,codex:flag,dsh:flag,
   board:flag,alma:flag,gateway:flag,execute:{type:'string'},autoloop:{type:'string'},
   'fact-requests':flag,'apply-fact-proposal':{type:'string'},'confirm-diff':{type:'string'},
   'ack-anomaly':flag,verify:flag,'verify-model':{type:'string'},model:{type:'string'},effort:{type:'string'},'dry-run':flag,
   'rollback-registry':flag,snapshot:{type:'string'},registry:{type:'string'},'snapshot-dir':{type:'string'}
  }});
 }catch{
  // Parser diagnostics may contain an accidentally supplied task or credential.
  throw Error('参数无效。请运行 node cli.cjs --help，任务正文请通过标准输入传入。');
 }
 const {values:v,tokens}=parsed;
 const names=tokens.filter(t=>t.kind==='option').map(t=>t.name);
 if(new Set(names).size!==names.length)throw Error('不允许重复指定参数。');
 if(v.help||v.version||v.autoloop!==undefined){
  if(names.length!==1)throw Error('帮助、版本与宿主模式必须单独使用。');
  return v;
 }
 const modes=['config','codex','dsh','scan','desktop','stdin','fact-requests','apply-fact-proposal','verify-model','rollback-registry'].filter(name=>v[name]!==undefined&&v[name]!==false);
 if(modes.length>1)throw Error('请只选一个输出或输入模式。');
 if([v.demo,v.live,v['verified-only']].filter(Boolean).length>1)throw Error('资源来源选项互斥。');
 if(v.profile!==undefined){
  if(!v.profile.trim()||/[\x00-\x1f\x7f]/.test(v.profile))throw Error('请提供有效的配置路径。');
  v.profile=path.resolve(v.profile);
 }
 if(v['apply-fact-proposal']!==undefined){
  if(!v['apply-fact-proposal'].trim()||/[\x00-\x1f\x7f]/.test(v['apply-fact-proposal']))throw Error('请提供有效的提案文件路径。');
  v['apply-fact-proposal']=path.resolve(v['apply-fact-proposal']);
 }
 if(v.registry!==undefined){
  if(!v.registry.trim()||/[\x00-\x1f\x7f]/.test(v.registry))throw Error('请提供有效的注册表路径。');
  v.registry=path.resolve(v.registry);
 }
 if(v['snapshot-dir']!==undefined){
  if(!v['snapshot-dir'].trim()||/[\x00-\x1f\x7f]/.test(v['snapshot-dir']))throw Error('请提供有效的快照目录。');
  v['snapshot-dir']=path.resolve(v['snapshot-dir']);
 }
 if(v.demo&&(v.profile||v.scan||v.desktop||v.alma||v['fact-requests']||v['apply-fact-proposal']||v['verify-model']||v['rollback-registry']))throw Error('模拟模式与本机采集、配置文件互斥。');
 if(v.gateway&&(!(v.config||v.codex||v.dsh)||names.length!==2))throw Error('--gateway 仅与一种宿主配置输出选项搭配。');
 if(v.execute!==undefined){
  if(!(v.config||v.codex||v.dsh)||v.demo||!v.execute.trim())throw Error('--execute 仅用于打印本机执行配置。');
  v.execute=require('./approve.cjs').rootOf(path.resolve(v.execute));
 }
 if(v.board&&!(v.config||v.codex||v.dsh))throw Error('--board 仅用于打印 MCP 配置。');
 return v;
}

function config(v){
 const command=process.execPath,args=[path.join(__dirname,v.gateway?'gateway.cjs':'mcp.cjs')];
 if(v.execute)args.push('--execute',v.execute);
 if(v.board)args.push('--board');
 if(v.alma)args.push('--alma');
 if(v.demo)args.push('--demo');
 else if(v['verified-only'])args.push('--verified-only');
 else if(!v.gateway&&(v.live||!v.profile))args.push('--live');
 if(v.profile)args.push('--profile',v.profile);
 if(v.dsh)return '- id: mcp-routelab\n  name: "@deepseek-ai/dsh-mcp-client"\n  config:\n    serverName: routelab\n    transport: stdio\n    command: '+JSON.stringify(command)+'\n    args: '+JSON.stringify(args);
 if(v.codex)return '[mcp_servers.routelab]\ncommand = '+JSON.stringify(command)+'\nargs = '+JSON.stringify(args);
 return JSON.stringify({mcpServers:{routelab:{command,args}}},null,2);
}

function checkedText(text){
 const value=text.trim();
 if(!value||value.length>1800||value.includes('\0'))throw Error('请提供 1 至 1800 字的 UTF-8 任务正文。');
 return value;
}
async function stdin(){
 if(process.stdin.isTTY)throw Error('请通过管道传入任务正文。运行 node cli.cjs --help 查看示例。');
 const chunks=[];let size=0;
 for await(const b of process.stdin){
  if((size+=b.length)>7208)throw Error('任务正文过长。');
  chunks.push(b);
 }
 return checkedText(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}

function eventText(){
 // Set by the worker itself. Do not read entry.json, which contains a hub token.
 const file=process.env.AGENT_AUTOLOOP_CONTEXT;
 if(!file||!path.isAbsolute(file)||/^[\\/]{2}/.test(file)||path.basename(file)!=='context.json')throw Error();
 const stat=fs.lstatSync(file);
 if(!stat.isFile()||stat.size>1048576)throw Error();
 const {events}=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!Array.isArray(events))throw Error();
 return checkedText(events.map(e=>e?.summary||e?.subject).filter(x=>typeof x==='string').join('；'));
}
function autoParts(mode,R){
 if(mode==='event')return R.split(eventText());
 const fields=mode.split(',');
 if(fields.length>R.cap)throw Error();
 return fields.map(f=>{
  const match=/^(\d+)-(easy|normal|hard)-(tiny|auto)$/.exec(f);
  if(!match||+match[1]>=R.roles.length||(match[3]==='tiny'&&match[2]!=='easy'))throw Error();
  return {role:+match[1],level:match[2],tokens:match[3]==='tiny'?500:null,text:''};
 });
}

async function plan(v){
 const R=require('./router.js'),B=require('./bridge.cjs');
 const scan=()=>require('./telemetry.cjs').scan(undefined,{includeAlma:v.alma===true});
 if(v.autoloop!==undefined){
  const parts=autoParts(v.autoloop,R);
  const profile=process.env.ROUTELAB_PROFILE;
  const telemetry=(!profile||process.env.ROUTELAB_LIVE==='1')?await scan():null;
  const p=B.advise({parts},{profile,telemetry});
  // Never echo task text or produce a host receipt block.
  const assignments=p.items.map(t=>'#'+t.task+' '+t.assigned).join(' / ');
  const summary='RouteLab 预演 · '+assignments+' · 暂停 '+p.paused+' 项，需复核 '+p.review+' 项。未执行任务。'+p.source;
  const text=[summary,...p.items.map(t=>
   '#'+t.task+' '+t.role+' ('+t.level+') '+t.initial+' → '+t.assigned+' · '+t.reason)]
   .map(line=>line.replace(/[\r\n\x60]/g,' ')).join('\n');
  return JSON.stringify({text});
 }
 const {profile,demo,'verified-only':strict}=v;
 if(v.scan||v.desktop){
  const telemetry=await scan();
  const {s}=B.resources({telemetry,profile,strict});
  if(v.scan)return JSON.stringify({...telemetry,notes:s.resourceNotes},null,2);
  R.setProject(s,R.examples.mixed[1]);
  require('./build.cjs')(undefined,{state:s,time:new Date(telemetry.at).toLocaleString('zh-CN'),local:true});
  return;
 }
 const parts=R.split(await stdin());
 const telemetry=!demo&&(v.alma||v.live||strict||!profile)?await scan():null;
 return JSON.stringify(B.advise({parts},{profile,demo,strict,telemetry}),null,2);
}
async function main(args){
 const v=options(args);
 if(v.help)return help;
 if(v.version)return version;
 if(v['fact-requests']){
  const MF=require('./model-filter.cjs');
  const reg=v.registry?MF.loadModelRegistry(v.registry):MF.loadModelRegistry();
  const telemetry=v.registry?null:await require('./telemetry.cjs').scan(undefined,{includeAlma:false});
  return JSON.stringify(MF.buildFactRequests({telemetry,registry:reg}),null,2);
 }
 if(v['apply-fact-proposal']){
  const ops=require('./registry-ops.cjs');
  const proposal=JSON.parse(fs.readFileSync(v['apply-fact-proposal'],'utf8'));
  const res=ops.applyFactProposal({
   proposal,
   ...(v.registry?{registryPath:v.registry}:{}),
   ...(v['snapshot-dir']?{snapshotDir:v['snapshot-dir']}:{}),
   confirmDiff:v['confirm-diff']||null,
   ackAnomaly:v['ack-anomaly']===true
  });
  if(v.verify&&res.applied){
   const verifications=[];
   for(const m of proposal.models||[]){
    const poolId=m.pool||proposal.cli;
    const eff=v.effort||m.defaultEffort||null;
    const vRes=await ops.verifyModelLive({
     poolId,modelId:m.familyId,effort:eff,
     ...(v.registry?{registryPath:v.registry}:{}),
     ...(v['snapshot-dir']?{snapshotDir:v['snapshot-dir']}:{}),
     dryRun:v['dry-run']===true
    });
    verifications.push(vRes);
   }
   return JSON.stringify({apply:res,verifications},null,2);
  }
  return JSON.stringify(res,null,2);
 }
 if(v['verify-model']){
  const ops=require('./registry-ops.cjs');
  const spec=v['verify-model'].trim();
  let poolId=spec,modelId=v.model||null;
  if(!modelId&&spec.includes(':')){
   const idx=spec.indexOf(':');
   poolId=spec.slice(0,idx).trim();
   modelId=spec.slice(idx+1).trim();
  }
  if(!poolId||!modelId)throw Error('用法：--verify-model <poolId:modelId> 或 --verify-model <poolId> --model <modelId>');
  const res=await ops.verifyModelLive({
   poolId,modelId,effort:v.effort||null,
   ...(v.registry?{registryPath:v.registry}:{}),
   ...(v['snapshot-dir']?{snapshotDir:v['snapshot-dir']}:{}),
   dryRun:v['dry-run']===true
  });
  if(!res.ok)process.exitCode=1;
  return JSON.stringify(res,null,2);
 }
 if(v['rollback-registry']){
  const ops=require('./registry-ops.cjs');
  const res=ops.rollbackModelRegistry({
   ...(v.registry?{registryPath:v.registry}:{}),
   ...(v['snapshot-dir']?{snapshotDir:v['snapshot-dir']}:{}),
   ...(v.snapshot?{snapshotFile:v.snapshot}:{})
  });
  return JSON.stringify(res,null,2);
 }
 if(v.config||v.codex||v.dsh)return config(v);
 return plan(v);
}
if(require.main===module){
 const args=process.argv.slice(2);
 main(args).then(out=>{if(out!==undefined)console.log(out)}).catch(err=>{
  if(args.some(a=>a==='--autoloop'||a.startsWith('--autoloop='))){
   console.log(JSON.stringify({error:'RouteLab 未生成建议。请检查规则、上下文与本地配置。未执行任务。'}));
  }else{console.error(err.message);process.exitCode=1}
 });
}
