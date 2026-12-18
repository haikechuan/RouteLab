'use strict';
const path=require('node:path');
const fs=require('node:fs');
const R=require('./router.js');
const B=require('./bridge.cjs');
const args=process.argv.slice(2);
async function main(){
 const cmd=args[0];
 if(cmd==='--scan'||cmd==='--desktop'){
  const telemetry=await require('./telemetry.cjs').scan();
  const {s}=B.resources({telemetry,profile:args[1]});
  if(cmd==='--scan')console.log(JSON.stringify({...telemetry,notes:s.resourceNotes},null,2));
  else{
   R.setProject(s,R.examples.mixed[1]);
   require('./build.cjs')(undefined,{state:s,time:new Date(telemetry.at).toLocaleString('zh-CN'),local:true});
  }
  return;
 }
 if(cmd==='--config'||cmd==='--dsh'||cmd==='--codex'){
  const command=process.execPath,params=[path.join(__dirname,'mcp.cjs'),...(args.length>1?args.slice(1):['--live'])];
  if(cmd==='--dsh'){
   console.log('- id: mcp-routelab\n  name: "@deepseek-ai/dsh-mcp-client"\n  config:\n    serverName: routelab\n    transport: stdio\n    command: '+JSON.stringify(command)+'\n    args: '+JSON.stringify(params));return;
  }
  if(cmd==='--codex'){
   console.log('[mcp_servers.routelab]\ncommand = '+JSON.stringify(command)+'\nargs = '+JSON.stringify(params));return;
  }
  const config={mcpServers:{routelab:{command,args:params}}};
  console.log(JSON.stringify(config,null,2));return;
 }
 if(cmd==='--autoloop'){
  let text=Buffer.from(args[1],'base64url').toString('utf8');
  if(text==='@event'){
   const file=args[2];
   if(!file||path.basename(file)!=='context.json'||fs.statSync(file).size>1048576)throw Error('事件资料无效。');
   const events=JSON.parse(fs.readFileSync(file,'utf8')).events;
   if(!Array.isArray(events))throw Error('没有事件列表。');
   text=events.map(e=>e.summary||e.subject).filter(x=>typeof x==='string').join('；');
  }
  if(!text||text.length>1800)throw Error('请在规则中提供 1 至 1800 字的 ROUTELAB 需求。');
  const profile=process.env.ROUTELAB_PROFILE;
  const telemetry=(!profile||process.env.ROUTELAB_LIVE==='1')?await require('./telemetry.cjs').scan():null;
  const p=B.advise({parts:R.split(text)},{profile,telemetry});
  // Never echo event text, receipts or user-controlled code fences to the host.
  const assignments=p.items.map(t=>'#'+t.task+' '+t.assigned).join(' / ');
  const summary='RouteLab 预演 · '+assignments+' · 暂停 '+p.paused+' 项，需复核 '+p.review+' 项。未执行任务。'+p.source;
  console.log(JSON.stringify({text:[summary,...p.items.map(t=>
   '#'+t.task+' '+t.role+' ('+t.level+') '+t.initial+' → '+t.assigned+' · '+t.reason)].join('\n')}));
  return;
 }
 const live=cmd==='--live'||cmd==='--verified-only';
 if(live)args.shift();
 const profile=args[0]==='--profile'?args[1]:undefined;
 if(args[0]==='--profile'&&!profile)throw Error('缺少配置文件路径。');
 const text=args.slice(profile?2:cmd==='--demo'?1:0).join(' ');
 if(!text||text.length>1800)throw Error('用法 node cli.cjs [--demo | --profile 文件] "修改文案；设计库存并发控制"');
 console.log(JSON.stringify(B.advise({parts:R.split(text)},{profile,demo:cmd==='--demo',strict:cmd==='--verified-only',telemetry:live||(!profile&&cmd!=='--demo')?await require('./telemetry.cjs').scan():null}),null,2));
}
main().catch(e=>{
 if(args[0]==='--autoloop')console.log(JSON.stringify({text:'RouteLab 未生成建议。请检查任务数量、规则输入和资源配置。未执行任务。'}));
 else {console.error(e.message);process.exitCode=1}
});
