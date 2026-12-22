'use strict';
// Reviewers supply observations. Only this module computes admission. No URL
// is fetched here. Evidence is data for the local operator, never a tool call.
const {createHash}=require('node:crypto');

const criteria=['existence','adoption','license','engineering','stability'];
const dimensions={
 engineering:['reuse','selection','delivery'],
 redteam:['logic','failure','boundaries'],
 acceptance:['functionality','tests','dependencies','security','maintainability']
};
const blockers=['security','auth','crypto','sql_concat','complex_parser','timezone','float_money',
 'retry_without_backoff','unsafe_write','irreversible_migration','ignored_reuse','defect'];
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idPattern=/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?@[0-9a-z][0-9a-z._+-]{0,63}$/i;
const text=(s,max=600)=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&!s.includes('\0');
const validId=id=>text(id,160)&&idPattern.test(id)&&!/@(latest|main|master|head)$/i.test(id);
function requireData(ok){
 if(!ok)throw Error('审查材料缺失、超长或格式错误。');
}
function shape(x,keys,optional=[]){
 requireData(x&&typeof x==='object'&&!Array.isArray(x)&&keys.every(k=>Object.hasOwn(x,k))&&
  Object.keys(x).every(k=>keys.includes(k)||optional.includes(k)));
}
function validatePackages(packages){
 requireData(Array.isArray(packages)&&packages.length<=12);
 const seen=new Set();
 for(const item of packages){
  shape(item,['id','checks']);
  requireData(validId(item.id)&&!seen.has(item.id));
  seen.add(item.id);
  shape(item.checks,[],criteria);
  for(const check of Object.values(item.checks)){
   shape(check,['status'],['source','evidence']);
   requireData(['supported','pending','failed'].includes(check.status));
   if(check.evidence!==undefined)requireData(text(check.evidence,500));
   if(check.source!==undefined){
    requireData(text(check.source,500)&&URL.canParse(check.source));
    const url=new URL(check.source);
    requireData(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash);
   }
  }
 }
}
function validatePacket(kind,data){
 if(kind==='draft'){
  shape(data,['plan','repository','packages']);
  requireData(text(data.plan,12000)&&text(data.repository,6000));
 }else if(kind==='evidence'){
  shape(data,['candidateHash','diff','dependencies','tests','packages']);
  shape(data.tests,['status','summary']);
  requireData(text(data.candidateHash,64)&&/^[a-f0-9]{64}$/.test(data.candidateHash));
  requireData(text(data.diff,16000)&&text(data.dependencies,3000)&&
   ['passed','failed'].includes(data.tests.status)&&text(data.tests.summary,3000));
 }else{
  requireData(kind==='sources');
  shape(data,['packages']);
 }
 validatePackages(data.packages);
 requireData(Buffer.byteLength(JSON.stringify(data))<=32000);
 return data;
}
function subject(s){
 // Revisions, findings and author history are deliberately absent. Bind
 // each report to this workflow, round, exact draft and candidate evidence.
 return hash([s.workflowId,s.phase,s.version,s.planHash,s.draftHash,s.zeroDependencies,
  s.phase==='acceptance'?[s.executionRound,s.evidenceHash]:s.reviewRound]);
}
function reviewSpec(s,slot){
 const kind=s.phase==='acceptance'?'acceptance':slot===1?'engineering':'redteam';
 return {kind,subject:subject(s),checks:Object.fromEntries(dimensions[kind].map(k=>[k,'逐项写出可核对的依据'])),
  externals:[],findings:[]};
}
function instruction(s,slot){
 const spec=reviewSpec(s,slot);
 return [
  '独立核查所给材料。输出文件的正文必须是一个 JSON 对象，结构为 '+JSON.stringify(spec)+'。',
  '逐项替换 checks 的占位文字，列出实际证据。externals 列出全部新增外部项目的 name@version。',
  'findings 逐项填写 {rule,location,candidate,covers}，分别为规则、章节或行号、替代方案及额外覆盖的边界。',
  '判定优先复用仓库实现、语言标准库，再考虑成熟项目。红牌规则 '+blockers.join('、')+'。',
  '安全、鉴权、加密、拼接 SQL、复杂格式解析、跨时区计算、浮点金额、无退避重试、非原子写入、不可回滚迁移和忽略已有实现必须列出。缺证或其他缺陷用 defect。',
  '自建模块另用 core、pure 或 general，附 lines 正整数。大于 50 行的非核心通用模块再附 tradeoff 对象，须含 alternative、maintenance、reason。',
  s.zeroDependencies?'项目声明零外部依赖，检查仓库和标准库复用。':'外部选型必须列明实际版本。'
 ].join('\n');
}
function classify(item,zeroDependencies){
 shape(item,['rule','location','candidate','covers'],['lines','tradeoff']);
 for(const key of ['location','candidate','covers'])requireData(text(item[key]));
 if(blockers.includes(item.rule))return 'red';
 requireData(['core','pure','general'].includes(item.rule)&&Number.isSafeInteger(item.lines)&&item.lines>0);
 if(item.rule==='core'||zeroDependencies||item.rule==='pure'&&item.lines<=25)return 'green';
 if(item.lines<=50)return 'ordinary';
 const reason=item.tradeoff;
 if(!reason)return 'yellow_open';
 shape(reason,['alternative','maintenance','reason']);
 return Object.values(reason).every(v=>text(v))?'yellow':'yellow_open';
}
function parseReview(s,slot,body){
 const expected=reviewSpec(s,slot);
 const data=JSON.parse(body);
 shape(data,Object.keys(expected));
 requireData(data.kind===expected.kind&&data.subject===expected.subject);
 shape(data.checks,dimensions[data.kind]);
 requireData(Object.values(data.checks).every(v=>text(v)&&!/^(逐项写出可核对的依据|通过|pass|ok|n\/a|无|已核实)$/i.test(v.trim())));
 requireData(Array.isArray(data.externals)&&data.externals.length<=12&&data.externals.every(validId));
 requireData(Array.isArray(data.findings)&&data.findings.length<=24);
 const findings=data.findings.map(item=>({...item,color:classify(item,s.zeroDependencies)}));
 return {...data,findings};
}
function packageCard(id,item,zeroDependencies){
 const checks=criteria.map(key=>{
  const fact=item?.checks[key];
  const status=fact?.status==='failed'?'failed':
   fact?.status==='supported'&&fact.source&&fact.evidence?'supported':'pending';
  return {key,status,source:fact?.source,evidence:fact?.evidence};
 });
 const status=zeroDependencies||checks.some(x=>x.status==='failed')?'failed':
  checks.some(x=>x.status==='pending')?'pending':'verify';
 return {id,checks,status};
}
function evaluate(s,content){
 requireData(s.state==='awaiting_verdict');
 const current=s.plans.at(-1);
 const entries=s.artifacts.filter(x=>x.planId===current).sort((a,b)=>a.slot-b.slot);
 const design=s.phase==='plan_review';
 requireData(entries.length===(design?2:1));
 const packet=JSON.parse(content(design?s.draftHash:s.evidenceHash));
 validatePacket(design?'draft':'evidence',packet);
 const candidates=new Map(packet.packages.map(x=>[x.id,x]));
 const findings=[],reviews=[];
 for(const file of entries){
  const body=content(file.sha256);
  try{
   const review=parseReview(s,file.slot,body);
   reviews.push({kind:review.kind,checks:review.checks});
   for(const id of review.externals)if(!candidates.has(id))candidates.set(id,null);
   findings.push(...review.findings);
  }catch{
   findings.push({rule:'invalid_report',location:'审查分支 '+file.slot,candidate:'重新提供与本轮材料匹配的结构化报告',
    covers:'防止缺项、错轮及无依据放行',color:'red'});
  }
 }
 if(!design&&packet.tests.status==='failed')findings.push({rule:'failed_tests',location:'测试记录',
  candidate:'修复失败用例后重新验证',covers:'功能回归',color:'red'});
 if(s.sourcesHash){
  const extra=validatePacket('sources',JSON.parse(content(s.sourcesHash)));
  for(const item of extra.packages){
   requireData(candidates.has(item.id));
   const prior=candidates.get(item.id);
   const checks={...prior?.checks};
   for(const [key,value] of Object.entries(item.checks)){
    const prev=checks[key];
    requireData(!prev||prev.status==='pending'||prev.status==='supported'&&(!prev.source||!prev.evidence));
    checks[key]=value;
   }
   candidates.set(item.id,{id:item.id,checks});
  }
 }
 const packages=Array.from(candidates,([id,item])=>packageCard(id,item,s.zeroDependencies));
 for(const card of packages)if(card.status==='failed')findings.push({
  rule:'external_rejected',location:design?'方案依赖':'实际依赖变更',candidate:card.id,
  covers:s.zeroDependencies?'仅允许仓库已有实现和标准库':'五项准入存在失败项',color:'red'
 });
 const rejected=findings.some(x=>['red','yellow_open'].includes(x.color));
 const missing=packages.some(x=>x.status==='pending');
 const verdict=rejected?'reject':missing?'pending':packages.length||!design?'verify':'pass';
 // Keep the five checks in the package table once. Cards reference its
 // versioned keys so even many findings cannot multiply a long source list.
 const cards=findings.filter(x=>['red','yellow_open'].includes(x.color)).map(x=>({
  location:x.location,candidate:x.candidate,
  inspection:packages.length?packages.map(p=>p.id):['repository','standard_library'],
  covers:x.covers,verification:'failed'
 }));
 return {subject:subject(s),planId:current,verdict,reviews,packages,findings,cards};
}
module.exports={criteria,dimensions,reviewSpec,validatePacket,instruction,evaluate,classify,subject};
