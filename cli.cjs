'use strict';
const path=require('node:path');
const fs=require('node:fs');
const R=require('./router.js');
const B=require('./bridge.cjs');
const args=process.argv.slice(2);
function main(){
 const cmd=args[0];
 if(cmd==='--scan'||cmd==='--desktop'){
  const found=B.discover();
  console.log('发现命令 · '+(found.map(k=>R.catalog[k].name).join('、')||'无'));
  if(cmd==='--desktop')require('./build.cjs')(found);
  return;
 }
 if(cmd==='--config'){
  const config={mcpServers:{routelab:{command:process.execPath,args:[path.join(__dirname,'mcp.cjs'),...args.slice(1)]}}};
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
  const p=B.advise({parts:R.split(text)},{profile:process.env.ROUTELAB_PROFILE});
  // Never echo event text, receipts or user-controlled code fences to the host.
  const assignments=p.items.map(t=>'#'+t.task+' '+t.assigned).join(' / ');
  const summary='RouteLab 预演 · '+assignments+' · 暂停 '+p.paused+' 项，需复核 '+p.review+' 项。未执行任务。'+p.source;
  console.log(JSON.stringify({text:[summary,...p.items.map(t=>
   '#'+t.task+' '+t.role+' ('+t.level+') '+t.initial+' → '+t.assigned+' · '+t.reason)].join('\n')}));
  return;
 }
 const profile=cmd==='--profile'?args[1]:undefined;
 if(cmd==='--profile'&&!profile)throw Error('缺少配置文件路径。');
 const text=args.slice(profile?2:cmd==='--demo'?1:0).join(' ');
 if(!text||text.length>1800)throw Error('用法 node cli.cjs [--demo | --profile 文件] "修改文案；设计库存并发控制"');
 console.log(JSON.stringify(B.advise({parts:R.split(text)},{profile,demo:cmd==='--demo'}),null,2));
}
try{main()}catch(e){
 if(args[0]==='--autoloop')console.log(JSON.stringify({text:'RouteLab 未生成建议。请检查任务数量、规则输入和资源配置。未执行任务。'}));
 else {console.error(e.message);process.exitCode=1}
}
