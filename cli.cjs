'use strict';
const fs=require('node:fs'),path=require('node:path');
const {parseArgs}=require('node:util');
const {version}=require('./package.json');

const help='RouteLab '+version+'\n'+
  '  node cli.cjs --doctor [--json] [--profile 文件] [--registry 文件] [--alma]\n'+
  '  看建议 --config --live | 网页审批 --config --gateway | 受控写文件 --config --execute 已有目录 | 只读分工快照 --config --board --live\n'+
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
  '  node cli.cjs --export-feedback [--local-details] [--format both|json|md] [--out 独立输出目录] [--window all|30d|7d] [--baseline-model 旗舰模型族] [--ledger-dir 目录]\n'+
  '  默认仅输出区间摘要。--local-details 含精确用量，请勿上传本机详报。\n'+
  '  node cli.cjs --feedback-plan-stats <status|on|off|reset>\n'+
  '  node cli.cjs --help | --version\n'+
  '--alma 额外读取本机 Alma 模型与月度用量，默认不访问宿主接口。\n'+
  '默认采集本机资源。单独指定 --profile 时只读取快照。--scan 和 --desktop 总会采集。\n'+
  '--demo 使用模拟资源，不能与 --profile 合用。接入配置只打印，不写入宿主。';

function options(args){
 const flag={type:'boolean'};
 let parsed;
 try{
  parsed=parseArgs({args,strict:true,allowPositionals:false,tokens:true,options:{
   doctor:flag,json:flag,help:{...flag,short:'h'},version:{...flag,short:'v'},demo:flag,live:flag,'verified-only':flag,
   profile:{type:'string'},stdin:flag,scan:flag,desktop:flag,config:flag,codex:flag,dsh:flag,
   board:flag,alma:flag,gateway:flag,execute:{type:'string'},autoloop:{type:'string'},
   'fact-requests':flag,'apply-fact-proposal':{type:'string'},'confirm-diff':{type:'string'},
   'ack-anomaly':flag,verify:flag,'verify-model':{type:'string'},model:{type:'string'},effort:{type:'string'},'dry-run':flag,
   'rollback-registry':flag,snapshot:{type:'string'},registry:{type:'string'},'snapshot-dir':{type:'string'},
   'export-feedback':flag,'local-details':flag,format:{type:'string'},out:{type:'string'},window:{type:'string'},
   'baseline-model':{type:'string'},'ledger-dir':{type:'string'},'feedback-plan-stats':{type:'string'}
  }});
 }catch{
  // Parser diagnostics may contain an accidentally supplied task or credential.
  throw Error('参数无效。请运行 node cli.cjs --help，任务正文请通过标准输入传入。');
 }
 const {values:v,tokens}=parsed;
 const names=tokens.filter(t=>t.kind==='option').map(t=>t.name);
 if(new Set(names).size!==names.length)throw Error('不允许重复指定参数。');
 if(v.json&&!v.doctor)throw Error('--json 仅与 --doctor 合用。');
 if(v.doctor&&names.some(n=>!['doctor','json','profile','registry','alma'].includes(n)))throw Error('--doctor 只允许配合 --json、--profile、--registry 或 --alma。');
 if(v.help||v.version||v.autoloop!==undefined||v['feedback-plan-stats']!==undefined){
  if(names.length!==1)throw Error('帮助、版本、宿主模式与纯规划统计开关必须单独使用。');
  if(v['feedback-plan-stats']!==undefined&&!['status','on','off','reset'].includes(v['feedback-plan-stats']))
   throw Error('无效 --feedback-plan-stats 参数，可选值：status、on、off、reset。');
  return v;
 }
 const modes=['config','codex','dsh','scan','desktop','stdin','fact-requests','apply-fact-proposal','verify-model','rollback-registry','export-feedback'].filter(name=>v[name]!==undefined&&v[name]!==false);
 const exportOpts=['local-details','format','out','window','baseline-model','ledger-dir'];
 if(!v['export-feedback']&&exportOpts.some(k=>v[k]!==undefined))throw Error('--local-details、--format、--out、--window、--baseline-model、--ledger-dir 仅用于 --export-feedback。');
 if(v['export-feedback']){
  const forbidden=['demo','live','verified-only','profile','alma','board','gateway','execute','dry-run','confirm-diff','ack-anomaly','verify','snapshot','registry','snapshot-dir','effort','model'];
  if(forbidden.some(k=>v[k]!==undefined&&v[k]!==false))throw Error('--export-feedback 与采集、模拟、执行或注册表写参数互斥。');
  if(v.format!==undefined&&!['both','json','md'].includes(v.format))throw Error('无效 --format 参数，可选值：both、json、md。');
  if(v.window!==undefined&&!['all','30d','7d'].includes(v.window))throw Error('无效 --window 参数，可选值：all、30d、7d。');
 }
 if(v['dry-run']){
  require('./registry-ops.cjs').checkDryRun({dryRun:true,confirmDiff:v['confirm-diff'],snapshotDir:v['snapshot-dir'],
   snapshotFile:v.snapshot,verify:v.verify,rollback:v['rollback-registry'],write:v.execute!==undefined,ackAnomaly:v['ack-anomaly']});
  if(!v['apply-fact-proposal']&&!v['verify-model'])throw Error('--dry-run 仅用于提案预览或模型契约检查。');
 }
 if(v.verify&&(!v['apply-fact-proposal']||!v['confirm-diff']))throw Error('--verify 需要已确认的提案。');
 if(v['confirm-diff']!==undefined&&(!v['apply-fact-proposal']||!v['confirm-diff']))throw Error('需要有效的提案和摘要。');
 if(modes.length>1)throw Error('请只选一个输出或输入模式。');
 if([v.demo,v.live,v['verified-only']].filter(Boolean).length>1)throw Error('资源来源选项互斥。');
 for(const [key,label] of [
  ['profile','配置路径'],['apply-fact-proposal','提案文件路径'],['registry','注册表路径'],['snapshot-dir','快照目录'],
  ['out','输出目录'],['ledger-dir','账本目录']
 ]){
  if(v[key]!==undefined){
   if(!v[key].trim()||/[\x00-\x1f\x7f]/.test(v[key]))throw Error('请提供有效的'+label+'。');
   v[key]=path.resolve(v[key]);
  }
 }
 if(v.demo&&(v.profile||v.scan||v.desktop||v.alma||v['fact-requests']||v['apply-fact-proposal']||v['verify-model']||v['rollback-registry']||v['export-feedback']))throw Error('模拟模式与本机采集、配置文件互斥。');
 if(v.gateway&&v.board)throw Error('--board 与 --gateway 不能同时使用。网页审批用 node cli.cjs --config --gateway，分工快照用 node cli.cjs --config --board --live。');
 if(v.gateway&&(!(v.config||v.codex||v.dsh)||names.length!==2))throw Error('--gateway 仅与 --config、--codex、--dsh 中的一项搭配。输出配置用 node cli.cjs --config --gateway，提交任务用 node gateway.cjs --submit。');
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
 const {INPUT_LIMITS}=require('./reason-catalog.js');
 const value=text.trim();
 if(!value||value.length>INPUT_LIMITS.maxBriefChars||value.includes('\0'))throw Error('请提供 1 至 1800 字的 UTF-8 任务正文。');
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
const regOpts=v=>({...(v.registry?{registryPath:v.registry}:{}),...(v['snapshot-dir']?{snapshotDir:v['snapshot-dir']}:{})});
async function main(args){
 const v=options(args);
 if(v.doctor){
  const doctor=require('./doctor.cjs');
  const report=await doctor.inspect(v);
  return v.json?JSON.stringify(report,null,2):doctor.format(report);
 }
 if(v.help)return help;
 if(v.version)return version;
 if(v['feedback-plan-stats']!==undefined){
  return JSON.stringify(require('./feedback-export.cjs').managePlanOnlyOptIn({op:v['feedback-plan-stats']}),null,2);
 }
 if(v['fact-requests']){
  const MF=require('./model-filter.cjs');
  const reg=v.registry?MF.loadModelRegistry(v.registry):MF.loadModelRegistry();
  const telemetry=v.registry?null:await require('./telemetry.cjs').scan(undefined,{includeAlma:false});
  return JSON.stringify(MF.buildFactRequests({telemetry,registry:reg}),null,2);
 }
 if(v['apply-fact-proposal']){
  const ops=require('./registry-ops.cjs');
  const proposal=JSON.parse(fs.readFileSync(v['apply-fact-proposal'],'utf8'));
  const opts=regOpts(v);
  const res=ops.applyFactProposal({proposal,...opts,dryRun:v['dry-run']===true,confirmDiff:v['confirm-diff']||null,ackAnomaly:v['ack-anomaly']===true});
  if(!res.ok)process.exitCode=1;
  if(v.verify&&res.applied){
   const verifications=[];
   for(const m of proposal.models||[]){
    verifications.push(await ops.verifyModelLive({
     poolId:m.pool||proposal.cli,modelId:m.familyId,effort:v.effort||m.defaultEffort||null,...opts,dryRun:v['dry-run']===true
    }));
   }
   if(verifications.some(r=>!r.ok||!r.verified))process.exitCode=1;
   return JSON.stringify({apply:res,verifications},null,2);
  }
  return JSON.stringify(res,null,2);
 }
 if(v['verify-model']){
  const ops=require('./registry-ops.cjs');
  const spec=v['verify-model'].trim();
  const idx=spec.indexOf(':');
  const poolId=!v.model&&idx>=0?spec.slice(0,idx).trim():spec;
  const modelId=v.model||(idx>=0?spec.slice(idx+1).trim():null);
  if(!poolId||!modelId)throw Error('用法：--verify-model <poolId:modelId> 或 --verify-model <poolId> --model <modelId>');
  const res=await ops.verifyModelLive({poolId,modelId,effort:v.effort||null,...regOpts(v),dryRun:v['dry-run']===true});
  if(!res.ok)process.exitCode=1;
  return JSON.stringify(res,null,2);
 }
 if(v['rollback-registry']){
  const ops=require('./registry-ops.cjs');
  return JSON.stringify(ops.rollbackModelRegistry({...regOpts(v),...(v.snapshot?{snapshotFile:v.snapshot}:{})}),null,2);
 }
 if(v['export-feedback']){
  const FE=require('./feedback-export.cjs');
  const format=v.format||'both';
  const res=FE.exportFeedbackToDir({
   ...(v['ledger-dir']?{ledgerDir:v['ledger-dir']}:{}),
   ...(v.out?{outDir:v.out}:{}),
   format,
   localDetails:v['local-details']===true,
   window:v.window||'all',
   ...(v['baseline-model']?{baselineModel:v['baseline-model']}:{})
  });
  if(v.out){
   return JSON.stringify({
    ok:true,
    written:res.written,
    jsonSha256:res.jsonSha256,
    mdSha256:res.mdSha256,
    schemaVersion:res.report.schemaVersion,
    localOnly:v['local-details']===true
   },null,2);
  }
  if(format==='md')return res.mdText.trimEnd();
  if(format==='json')return res.jsonText.trimEnd();
  return JSON.stringify({ok:true,schemaVersion:res.report.schemaVersion,report:res.report},null,2);
 }
 if(v.config||v.codex||v.dsh)return config(v);
 return plan(v);
}
if(require.main===module){
 const args=process.argv.slice(2);
 main(args).then(out=>{if(out!==undefined)console.log(out)}).catch(err=>{
  if(args.some(a=>a==='--autoloop'||a.startsWith('--autoloop='))){
   console.log(JSON.stringify({error:'RouteLab 未生成建议。请检查规则、上下文与本地配置。未执行任务。'}));
  }else{const exporting=args.some(a=>/^--(?:export-feedback|feedback-plan-stats|local-details)(?:=|$)/.test(a));
   const safe=exporting&&err?.syscall?'本机反馈文件读写失败，请检查目录权限。':err.message;
   console.error(safe);process.exitCode=Number.isInteger(err?.exitCode)?err.exitCode:1}
 });
}
