'use strict';
// Pluggable Coding Agent adapter registry. Zero external dependencies.
// Each adapter defines how RouteLab probes, invokes, sandboxes and decodes one CLI agent.
// Legacy metered HTTP API (`ds`) remains available for backward compatibility with v0.6/v0.7 profiles.
const path=require('node:path');
const {createHash}=require('node:crypto');
const {defaultRoles,roleScores}=require('./router.js');
const schema={type:'object',properties:{content:{type:'string'}},required:['content'],additionalProperties:false};
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<1e10?n:null;
const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype']);
const isForbiddenKey=k=>typeof k==='string'&&FORBIDDEN_KEYS.has(k.toLowerCase());
const validSlug=id=>typeof id==='string'&&/^[a-z][a-z0-9_-]{1,23}$/.test(id)&&!isForbiddenKey(id);
const PARTNER_POOL_IDS=new Set(['agyPartner']);
const validPoolId=id=>validSlug(id)||PARTNER_POOL_IDS.has(id);
const validGroupId=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(id)&&!isForbiddenKey(id);

// Reasoning and cached tokens are breakdowns, never additional charges.
function normalizeUsage({input,output,cached,total,reasoning}={}){
 if([input,output,cached,total].some(n=>n!=null&&count(n)===null))return null;
 input??=null;output??=null;cached??=null;
 if(total==null&&input!==null&&output!==null)total=input+output;
 if(!count(total)||total<(input??0)+(output??0)||cached>(input??total))return null;
 return {input,output,cached,total,reasoning:count(reasoning)};
}
function tokens(u){
 if(!u||typeof u!=='object')return null;
 return normalizeUsage({
  input:u.input_tokens??u.prompt_tokens??u.inputTokens??u.input,
  output:u.output_tokens??u.completion_tokens??u.outputTokens??u.output,
  cached:u.cached_input_tokens??u.cache_read_tokens??u.prompt_cache_hit_tokens??u.cacheReadTokens??u.cache?.read,
  total:u.total_tokens??u.totalTokens??u.total,
  reasoning:u.reasoning_output_tokens??u.output_tokens_details?.reasoning_tokens??
    u.completion_tokens_details?.reasoning_tokens??u.reasoning_tokens??u.reasoningTokens??u.reasoning
 });
}
function dshTokens(u){
 if(!u||typeof u!=='object')return null;
 const rawInput=count(u.inputTokens??u.input_tokens??u.input);
 const rawOutput=count(u.outputTokens??u.output_tokens??u.output);
 const cacheRead=count(u.cacheReadTokens??u.cache_read_input_tokens??u.cache_read_tokens);
 const cacheWrite=count(u.cacheWriteTokens??u.cache_creation_input_tokens);
 const rawTotal=count(u.totalTokens??u.total_tokens??u.total);
 const reasoning=u.reasoningTokens??u.reasoning_tokens??u.reasoning;
 if(rawInput!==null&&rawOutput!==null&&((cacheRead??0)>0||(cacheWrite??0)>0)){
  const splitTotal=rawInput+rawOutput+(cacheRead??0)+(cacheWrite??0);
  if(rawTotal===splitTotal||rawTotal===null){
   return normalizeUsage({
    input:rawInput+(cacheRead??0)+(cacheWrite??0),
    output:rawOutput,
    cached:cacheRead,
    total:splitTotal,
    reasoning
   });
  }
 }
 return tokens(u);
}
function agyTokens(u){
 if(!u||typeof u!=='object')return null;
 const base=tokens(u);
 if(base){
  if(base.reasoning===null&&count(u.thinking_tokens)!==null)return {...base,reasoning:count(u.thinking_tokens)};
  return base;
 }
 const rawInput=count(u.input_tokens??u.prompt_tokens??u.inputTokens??u.input);
 const rawOutput=count(u.output_tokens??u.completion_tokens??u.outputTokens??u.output);
 const cacheRead=count(u.cached_input_tokens??u.cache_read_tokens??u.cache_read_input_tokens??u.cacheReadTokens??u.cache?.read);
 const cacheWrite=count(u.cache_write_tokens??u.cache_creation_input_tokens??u.cacheWriteTokens);
 const rawTotal=count(u.total_tokens??u.totalTokens??u.total);
 const reasoning=u.reasoning_output_tokens??u.output_tokens_details?.reasoning_tokens??
  u.completion_tokens_details?.reasoning_tokens??u.reasoning_tokens??u.thinking_tokens??u.reasoningTokens??u.reasoning;
 if(rawInput!==null&&rawOutput!==null&&((cacheRead??0)>0||(cacheWrite??0)>0)){
  const uncachedTotal=rawInput+rawOutput;
  const combinedInput=rawInput+(cacheRead??0)+(cacheWrite??0);
  const combinedTotal=combinedInput+rawOutput;
  if(rawTotal===uncachedTotal||rawTotal===combinedTotal||rawTotal===null){
   return normalizeUsage({
    input:combinedInput,
    output:rawOutput,
    cached:cacheRead,
    total:combinedTotal,
    reasoning
   });
  }
 }
 return null;
}
function mcodeTokens(u){
 if(!u||typeof u!=='object')return null;
 const rawInput=count(u.inputTokens??u.input_tokens??u.input);
 const rawOutput=count(u.outputTokens??u.output_tokens??u.output);
 const cacheRead=count(u.cacheReadTokens??u.cache_read_input_tokens??u.cache_read_tokens);
 const cacheWrite=count(u.cacheWriteTokens??u.cache_creation_input_tokens);
 const rawTotal=count(u.totalTokens??u.total_tokens??u.total);
 const reasoning=u.reasoningTokens??u.reasoning_tokens??u.reasoning;
 if(rawInput!==null&&rawOutput!==null&&((cacheRead??0)>0||(cacheWrite??0)>0)){
  const splitTotal=rawInput+rawOutput+(cacheRead??0)+(cacheWrite??0);
  if(rawTotal===splitTotal||rawTotal===null){
   return normalizeUsage({
    input:rawInput+(cacheRead??0)+(cacheWrite??0),
    output:rawOutput,
    cached:cacheRead,
    total:splitTotal,
    reasoning
   });
  }
 }
 return tokens(u);
}
function sumUsages(list){
 if(!list.length||list.some(u=>!u))return null;
 const add=(k)=>list.every(u=>u[k]!==null)?list.reduce((a,u)=>a+u[k],0):null;
 const input=add('input'),output=add('output'),cached=add('cached'),reasoning=add('reasoning');
 const total=list.reduce((a,u)=>a+u.total,0);
 return normalizeUsage({input,output,cached,total,reasoning});
}
function parseContent(x){
 if(typeof x==='string')try{x=JSON.parse(x.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''))}catch{return null}
 return x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===1&&typeof x.content==='string'?x.content:null;
}
function finishDecode({content,usage,ok,tool,stream,diagnostic}){
 if(tool)return {error:'worker_tool',usage,...(diagnostic?{diagnostic}:{})};
 if(!ok)return {error:'worker_failed',usage,...(diagnostic?{diagnostic}:{})};
 if(!content?.trim()||content.includes('\0')||Buffer.byteLength(content)>65536)return {error:'invalid_output',usage,...(diagnostic?{diagnostic}:{})};
 return {content,usage,...(stream?{stream}:{}),...(diagnostic?{diagnostic}:{})};
}

// Sandboxed DeepSeek Harness headless patch:
// - enables local dsh credentials store (no raw API key forwarding required)
// - isolates session persistence inside the ephemeral worker temp directory
// - disables all shell, filesystem, web, MCP, subagent, goal and extra title-LLM plugins
const DSH_DISABLED_PLUGINS=[
 'session-title-llm','session-log-deepseek','llm-retry','tool-bash','tool-pwsh','tool-jobs',
 'tool-fs','tool-fs-search','tool-skill','tool-agent-team','tool-subagent-control',
 'tool-subagent','tool-subagent-fork','tool-workflow','tool-todo','tool-goal',
 'tool-web','user-questions','mcp-resources','plan-mode','goal','goal-round-driver','command-goal'
];
function dshPatch({model,effort,cwd,provider=process.env.ROUTELAB_DSH_PROVIDER||'deepseek-official'}={}){
 if(!/^[a-z0-9][a-z0-9_.-]{0,60}$/i.test(provider))throw Error('invalid dsh provider');
 if(model&&!/^[a-z0-9][a-z0-9_.-]{0,90}$/i.test(model))throw Error('invalid dsh model');
 if(effort!=null&&!['off','low','high','max'].includes(effort))throw Error('invalid effort');
 const lines=['- id: credentials','  disabled: false'];
 if(model){
  lines.push('- id: agent-default-model','  config:','    provider: '+JSON.stringify(provider),'    model: '+JSON.stringify(model));
  if(effort!=null)lines.push('    reasoningEffort: '+JSON.stringify(effort));
 }
 if(cwd){
  const root=path.join(cwd,'dsh-sessions').replaceAll('\\','/');
  lines.push('- id: session-persistence-jsonl','  config:','    root: '+JSON.stringify(root));
 }
 for(const id of DSH_DISABLED_PLUGINS)lines.push('- id: '+id,'  disabled: true');
 return lines.join('\n')+'\n';
}

const registry=new Map();

const PARAM_DELIVERY_MODES=Object.freeze(['native_param','prompt_guard']);
function normalizeParamCapabilities(spec){
 const raw=spec.paramCapabilities;
 const defaultEffort=spec.efforts?'native_param':'prompt_guard';
 if(raw===undefined)return Object.freeze({reasoningEffort:defaultEffort,maxOutputTokens:'prompt_guard'});
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('无效参数承载能力声明。');
 const reasoningEffort=raw.reasoningEffort??defaultEffort;
 const maxOutputTokens=raw.maxOutputTokens??'prompt_guard';
 if(!PARAM_DELIVERY_MODES.includes(reasoningEffort)||!PARAM_DELIVERY_MODES.includes(maxOutputTokens))
  throw Error('无效参数承载能力声明。');
 return Object.freeze({reasoningEffort,maxOutputTokens});
}
function register(spec){
 if(!spec||typeof spec!=='object'||!validPoolId(spec.id))throw Error('无效 Agent 适配器编号。');
 if(spec.poolId!==undefined&&(spec.poolId!==spec.id||!validPoolId(spec.poolId)))throw Error('无效逻辑池编号。');
 if(spec.adapterId!==undefined&&!validSlug(spec.adapterId))throw Error('无效底层适配器编号。');
 if(spec.budgetGroupId!==undefined&&!validGroupId(spec.budgetGroupId))throw Error('无效共享预算组编号。');
 if(typeof spec.name!=='string'||!spec.name.trim()||spec.name.length>32)throw Error('无效 Agent 名称。');
 if(!['subscription','api'].includes(spec.kind))throw Error('无效计费类型。');
 if(!['live','ledger'].includes(spec.quotaMode))throw Error('无效额度模式。');
 if(!Array.isArray(spec.abilities)||![3,defaultRoles.length].includes(spec.abilities.length)||[...spec.abilities].some(n=>!Number.isSafeInteger(n)||n<0||n>100))
  throw Error('无效默认能力分。');
 if(spec.cli!==null&&(typeof spec.cli!=='string'||!/^[a-z0-9_-]+$/i.test(spec.cli)))throw Error('无效 CLI 名称。');
 if(typeof spec.decode!=='function')throw Error('适配器必须提供 decode。');
 if(spec.cli!==null&&typeof spec.invocation!=='function')throw Error('CLI 适配器必须提供 invocation。');
 // Unmeasured CLI adapters share a conservative fallback. Legacy raw API has
 // no CLI startup. A host can supply a measured non-negative prior on registration.
 const startupTokens=spec.startupTokens??(spec.cli===null?0:2400);
 if(!Number.isSafeInteger(startupTokens)||startupTokens<0||startupTokens>1000000)throw Error('无效启动输入先验。');
 const poolId=spec.id;
 const adapterId=spec.adapterId??(spec.cli&&registry.has(spec.cli)?spec.cli:spec.id);
 const budgetGroupId=spec.budgetGroupId??spec.id;
 const paramCapabilities=normalizeParamCapabilities(spec);
 const entry=Object.freeze({
  // Fresh one-shot input is required for blind branches. Same-author review
  // also requires explicit isolation of session/config state.
  freshContext:false,isolatedReview:false,models:[],efforts:null,legacy:false,contractSpec:null,
  ...spec,poolId,adapterId,budgetGroupId,paramCapabilities,startupTokens,
  contractSpec:spec.contractSpec?Object.freeze({...spec.contractSpec,
   ...(Array.isArray(spec.contractSpec.requiredFlags)?{requiredFlags:Object.freeze([...spec.contractSpec.requiredFlags])}:{}),
   ...(Array.isArray(spec.contractSpec.forbiddenDefaultPrefixes)?{forbiddenDefaultPrefixes:Object.freeze([...spec.contractSpec.forbiddenDefaultPrefixes])}:{})
  }):null,
  abilities:Object.freeze(roleScores(spec.id,spec.abilities)),
  models:Object.freeze([...(spec.models||[])])
 });
 registry.set(entry.id,entry);
 return entry;
}

register({
 id:'codex',name:'Codex',freshContext:true,isolatedReview:true,startupTokens:13200,cli:'codex',kind:'subscription',quotaMode:'live',abilities:roleScores('codex'),
 efforts:['low','medium','high','xhigh'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^[a-z0-9][a-z0-9_.-]{0,90}$',
  requiredFlags:['exec','--ephemeral','--sandbox','--json','--model','--output-schema'],
  outputFormat:'ndjson'
 },
 invocation(model,message,effort='low'){
  if(effort!==null){
   const okBasic=['low','medium','high'].includes(effort);
   const okXhigh=(effort==='xhigh'||effort==='max')&&/^gpt-6/i.test(String(model||''));
   const okUltra=effort==='ultra'&&/^gpt-(?:6\.[1-9]|[7-9])/i.test(String(model||''));
   if(!okBasic&&!okXhigh&&!okUltra)throw Error('invalid effort');
  }
  return {
   args:['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only',
    '--disable','shell_tool','--disable','apps','--disable','plugins','-c','web_search="disabled"',
    '-c','model_reasoning_effort='+JSON.stringify(effort),'--json','--model',model,'--output-schema','answer.json','-'],
   stdin:message,
   files:{'answer.json':JSON.stringify(schema)}
  };
 },
 decode(raw){
  const events=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  const terminals=events.filter(e=>e.type==='turn.completed'||e.type==='turn.failed');
  if(terminals.length!==1||events.at(-1)!==terminals[0])return {error:'worker_failed',usage:null};
  let reply,usage=null,ok=false,tool=false;
  for(const e of events){
   if(e.type==='item.completed'&&e.item?.type==='agent_message')reply=e.item.text;
   if(['command_execution','file_change','mcp_tool_call','web_search','collab_tool_call'].includes(e.item?.type))tool=true;
   if(e.type==='turn.completed'){usage=tokens(e.usage);ok=true}
   if(e.type==='turn.failed')ok=false;
  }
  return finishDecode({content:parseContent(reply),usage,ok,tool});
 }
});

register({
 id:'agy',name:'Antigravity',freshContext:true,cli:'agy',kind:'subscription',quotaMode:'live',abilities:roleScores('agy'),
 efforts:['low','medium','high'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^(?:gemini|claude|gpt)[- .][a-z0-9_.-]{1,80}$',
  requiredFlags:['--input-format','--output-format','--sandbox','--model','--json-schema'],
  outputFormat:'stream-json'
 },
 invocation(model,message,effort=null){
  if(/orchestrator/i.test(String(model||'')))throw Error('invalid non-atomic model');
  if(effort!==null&&!['low','medium','high'].includes(effort)&&!(effort==='xhigh'&&/-xhigh$/i.test(model)))throw Error('invalid effort');
  const settings={permissions:{deny:['command(*)','read_file(*)','write_file(*)','mcp(*)','read_url(*)','execute_url(*)']},toolPermission:'request-review'};
  return {
   args:['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
    '--sandbox','--settings',JSON.stringify(settings),'--model',model,...(effort?['--effort',effort]:[]),'--json-schema','answer.json'],
   stdin:JSON.stringify({event:'user',message:{content:message}})+'\n',
   files:{'answer.json':JSON.stringify(schema)}
  };
 },
 decode(raw){
  if(typeof raw!=='string'||!raw.trim())return {error:'empty_output',usage:null,diagnostic:{reason:'empty_stdout',results:0}};
  const events=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  const finals=events.filter(e=>e.event==='result');
  if(finals.length!==1||events.at(-1)!==finals[0])return {error:'worker_failed',usage:null,diagnostic:{reason:'invalid_result_frame',results:finals.length,eventCount:events.length,lastEvent:events.at(-1)?.event??null}};
  const result=finals[0].result;
  const tool=events.some(e=>e.step_update?.step_type==='tool');
  const usage=agyTokens(result?.usage);
  // invocation() sends exactly one JSON line and closes stdin. With a schema
  // agy can emit a second user_input before finish for the same result.
  const inputs=events.map(e=>e.step_update).filter(s=>s?.step_type==='user_input');
  const indices=new Set(inputs.map((s,i)=>s.step_index??('missing-'+i)));
  const turns=count(result?.num_turns);
  const stream={userSteps:indices.size,results:finals.length,providerTurns:turns};
  const content=parseContent(result?.structured_output??result?.response);
  const completed=inputs.filter(s=>s.state==='DONE');
  const single=turns===1&&(!inputs.length||indices.size===1&&completed.length===1);
  const schemaTurn=turns===2&&indices.size===2&&completed.length===2&&
     completed.every(s=>Number.isSafeInteger(s.step_index))&&completed[0].step_index<completed[1].step_index&&
     events.filter(e=>e.event==='init').length===1&&events.some(e=>e.event==='finish'||e.step_update?.step_type==='finish')&&
     !!usage&&!!parseContent(result?.structured_output);
  const ok=result?.status==='SUCCESS'&&(single||schemaTurn);
  const diagnostic=(!ok||!usage)?{
   reason:!ok?(result?.status!=='SUCCESS'?('status_'+String(result?.status??'missing')):('unexpected_turns_'+String(turns))):'missing_usage',
   status:result?.status??null,providerTurns:turns,userSteps:indices.size,results:finals.length,
   hasUsage:Boolean(usage),hasStructured:Boolean(parseContent(result?.structured_output)),hasResponse:Boolean(parseContent(result?.response))
  }:undefined;
  return finishDecode({content,usage,ok,tool,stream,diagnostic});
 },
 artifact(response,target){
  // agy can pass the entire first JSON answer to the schema formatter as
  // literal content. Unwrap once only for code files, never user JSON/text.
  const s=response.stream;
  if(s?.providerTurns!==2||s.userSteps!==2||s.results!==1||!/^.+\.(?:js|html)$/.test(target))return response;
  let inner;
  try{inner=JSON.parse(response.content)}catch{return response}
  if(!inner||typeof inner!=='object'||Array.isArray(inner)||Object.keys(inner).length!==1||typeof inner.content!=='string')return response;
  return {...response,content:inner.content,stream:{...s,unwrapped:true}};
 }
});

register({
 id:'agyPartner',name:'Antigravity · Partner',adapterId:'agy',budgetGroupId:'agy_partner',
 optInEnv:'ROUTELAB_AGY_PARTNER',
 freshContext:true,startupTokens:2400,cli:'agy',kind:'subscription',quotaMode:'live',
 abilities:roleScores('agyPartner',[94,93,94,94,93,93,91]),
 efforts:['low','medium','high'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^(?:gemini|claude|gpt)[- .][a-z0-9_.-]{1,80}$',
  requiredFlags:['--input-format','--output-format','--sandbox','--model','--json-schema'],
  outputFormat:'stream-json'
 },
 invocation(model,message,effort=null){
  return registry.get('agy').invocation(model,message,effort);
 },
 decode(raw){
  return registry.get('agy').decode(raw);
 },
 artifact(response,target){
  return registry.get('agy').artifact(response,target);
 }
});

register({
 id:'dsh',name:'DeepSeek Harness',freshContext:true,isolatedReview:true,startupTokens:2400,cli:'dsh',kind:'subscription',quotaMode:'ledger',abilities:roleScores('dsh'),
 models:['deepseek-flash','deepseek-v4-pro'],
 efforts:['off','low','high'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^deepseek-[a-z0-9_.-]{1,60}$',
  requiredFlags:['--profile','headless','--patch','--json'],
  outputFormat:'ndjson'
 },
 invocation(model,message,effort=null,cwd){
  if(effort!==null&&!['off','low','high','max'].includes(effort))throw Error('invalid effort');
  return {
   args:['--profile','headless','--patch','worker.patch.yml','--json','-'],
   stdin:message,
   files:{'worker.patch.yml':dshPatch({model,effort,cwd})}
  };
 },
 decode(raw){
  if(typeof raw!=='string'||!raw.trim()){
   return {error:'empty_output',usage:null,diagnostic:{reason:'empty_stdout',steps:0,results:0}};
  }
  const events=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  const finals=events.filter(e=>e.type==='final');
  if(finals.length!==1||events.at(-1)!==finals[0])return {error:'worker_failed',usage:null,diagnostic:{reason:'invalid_final_frame',steps:0,results:finals.length}};
  const final=finals[0];
  const tool=events.some(e=>e.type==='tool_call'||e.type==='tool_result');
  const failed=events.some(e=>e.type==='error');
  const steps=events.filter(e=>e.type==='status'&&e.phase==='step_end');
  const parsedUsages=steps.map(s=>dshTokens(s.usage));
  const missingUsageSteps=steps.filter(s=>s.usage==null).length;
  const invalidUsageSteps=steps.filter((s,i)=>s.usage!=null&&!parsedUsages[i]).length;
  const usage=sumUsages(parsedUsages);
  const ok=!failed&&final.reason?.kind==='completed';
  const stream={steps:steps.length,results:finals.length};
  const diagnostic=(steps.length>0&&usage===null)?{
   reason:invalidUsageSteps>0&&missingUsageSteps===0?'invalid_step_usage':'missing_step_usage',
   steps:steps.length,missingUsageSteps,invalidUsageSteps,results:finals.length
  }:(steps.length===0&&usage===null)?{reason:'no_step_end_frames',steps:0,missingUsageSteps:0,invalidUsageSteps:0,results:finals.length}:undefined;
  return finishDecode({content:parseContent(final.text),usage,ok,tool,stream,diagnostic});
 }
});

register({
 id:'mcode',name:'MiniMax Code',freshContext:true,isolatedReview:true,startupTokens:2400,cli:'mcode',kind:'subscription',quotaMode:'ledger',abilities:roleScores('mcode'),
 models:['MiniMax-M3.1-Flash','MiniMax-M4'],
 efforts:['low','medium','high','xhigh'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^[a-z0-9_.:-]+/[a-z0-9_.:-]+$',
  defaultProvider:'minimax',
  forbiddenDefaultPrefixes:['minimax_api/'],
  requiredFlags:['exec','--input','--mode','lightweight','--no-ptc','--max-steps','--output-format','--output-schema','--model'],
  outputFormat:'stream-json'
 },
 invocation(model,message,effort=null,cwd){
  const rawModel=String(model||'').trim();
  if(!rawModel||rawModel.includes('#')||rawModel.includes('..')||!/^[a-z0-9][a-z0-9_.:/-]{0,120}$/i.test(rawModel))
   throw Error('invalid mcode model');
  const provider=String(process.env.ROUTELAB_MCODE_PROVIDER||'minimax').trim();
  if(!/^[a-z0-9][a-z0-9_.:-]{0,60}$/i.test(provider))throw Error('invalid mcode provider');
  const qualified=rawModel.includes('/')?rawModel:(provider+'/'+rawModel);
  const modelLeaf=rawModel.includes('/')?rawModel.slice(rawModel.lastIndexOf('/')+1):rawModel;
  if(effort!==null){
   if(!['low','medium','high','xhigh','max'].includes(effort))throw Error('invalid effort');
   if(/^MiniMax-M(?:3|2\.7(?:-highspeed)?)$/i.test(modelLeaf))throw Error('effort not supported for model');
  }
  return {
   args:['exec','--input','-','--mode','lightweight','--no-ptc','--max-steps','1',
    '--output-format','stream-json','--output-schema','answer.json','--model',qualified,
    ...(effort?['--effort',effort]:[]),...(cwd?['--cwd',cwd]:[])],
   stdin:message,
   files:{'answer.json':JSON.stringify(schema)}
  };
 },
 decode(raw){
  if(typeof raw!=='string'||!raw.trim()){
   return {error:'empty_output',usage:null,diagnostic:{reason:'empty_stdout',results:0}};
  }
  const events=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  let finalsCount=0,finalResult=null,tool=false;
  if(events.length===1&&events[0]?.type==='exec.result'){
   finalsCount=1;
   finalResult=events[0];
  }else{
   const finals=events.filter(e=>e?.type==='exec.completed'&&e?.result?.type==='exec.result');
   finalsCount=finals.length;
   if(finals.length!==1||events.at(-1)!==finals[0]){
    return {error:'worker_failed',usage:null,diagnostic:{reason:'invalid_exec_completed_frame',results:finals.length,eventCount:events.length,lastType:events.at(-1)?.type??null}};
   }
   finalResult=finals[0].result;
   tool=events.some(e=>['item.started','item.updated','item.completed'].includes(e?.type)&&e?.item?.type==='tool_call');
  }
  const incomplete=finalResult.usageIncomplete===true||finalResult.usageSource==='unavailable';
  const usage=incomplete?null:mcodeTokens(finalResult.usage);
  const ok=finalResult.status==='succeeded'&&!finalResult.error;
  const content=parseContent(finalResult.output);
  const stream={
   results:finalsCount,
   usageSource:finalResult.usageSource??null,
   ...(finalResult.modelReplacement?{modelReplaced:true}:{})
  };
  const diagnostic=(!ok||!usage)?{
   reason:!ok?('status_'+String(finalResult.status??'missing')):(incomplete?'usage_incomplete':'missing_usage'),
   status:finalResult.status??null,
   usageSource:finalResult.usageSource??null,
   usageIncomplete:Boolean(finalResult.usageIncomplete),
   results:finalsCount,
   hasUsage:Boolean(usage),
   hasOutput:Boolean(content?.trim())
  }:undefined;
  return finishDecode({content,usage,ok,tool,stream,diagnostic});
 }
});

register({
 id:'qoder',name:'Qoder CLI',cli:'qoder',kind:'subscription',quotaMode:'ledger',abilities:roleScores('qoder'),
 models:['qoder-default'],
 paramCapabilities:{reasoningEffort:'prompt_guard',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^[a-z0-9][a-z0-9_.-]{0,90}$',
  requiredFlags:['-p','--output-format'],
  outputFormat:'stream-json'
 },
 invocation(model,message){
  if(model&&!/^[a-z0-9][a-z0-9_.-]{0,90}$/i.test(model))throw Error('invalid model');
  return {
   args:['-p','--output-format','stream-json',...(model&&model!=='qoder-default'?['--model',model]:[])],
   stdin:message
  };
 },
 decode(raw){
  const lines=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  const tool=lines.some(e=>e.type==='tool_use'||e.type==='tool_call'||e.type==='tool_result'||e.item?.type==='tool_use');
  const finals=lines.filter(e=>e.type==='result'||e.type==='final');
  if(finals.length!==1||lines.at(-1)!==finals[0])return {error:'worker_failed',usage:null};
  const final=finals[0];
  const usage=tokens(final.usage??final.result?.usage);
  const ok=!final.is_error&&final.status!=='error'&&final.status!=='ERROR';
  const text=final.result?.text??final.result?.response??(typeof final.result==='string'?final.result:final.text??final.content);
  return finishDecode({content:parseContent(text),usage,ok,tool});
 }
});

register({
 id:'opencode',name:'OpenCode',cli:'opencode',kind:'subscription',quotaMode:'ledger',abilities:roleScores('opencode'),
 models:['opencode-default'],
 paramCapabilities:{reasoningEffort:'prompt_guard',maxOutputTokens:'prompt_guard'},
 contractSpec:{
  modelPrefixPattern:'^[a-z0-9][a-z0-9_./:-]{0,90}$',
  requiredFlags:['run','--format'],
  outputFormat:'json'
 },
 invocation(model,message){
  if(model&&!/^[a-z0-9][a-z0-9_.\/:-]{0,90}$/i.test(model))throw Error('invalid model');
  return {
   args:['run','--format','json',...(model&&model!=='opencode-default'?['--model',model]:[])],
   stdin:message
  };
 },
 decode(raw){
  const events=raw.split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
  const tool=events.some(e=>e.type==='tool_use'||e.type==='tool_call'||e.part?.type==='tool');
  const failed=events.some(e=>e.type==='error');
  const finishes=events.filter(e=>e.type==='step_finish');
  if(!finishes.length)return {error:'worker_failed',usage:null};
  const usage=sumUsages(finishes.map(e=>tokens(e.part?.tokens??e.usage)));
  const reply=events.filter(e=>e.type==='text').map(e=>e.part?.text??e.text??'').join('');
  return finishDecode({content:parseContent(reply),usage,ok:!failed,tool});
 }
});

// Legacy metered HTTP API adapter (kept for v0.6/v0.7 backward compatibility; disabled by default).
register({
 id:'ds',name:'DeepSeek',cli:null,kind:'api',quotaMode:'live',legacy:true,abilities:roleScores('ds'),
 models:['deepseek-flash','deepseek-v4-pro','deepseek-chat','deepseek-reasoner'],
 paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'native_param'},
 decode(raw){
  const c=raw?.choices?.[0];
  const usage=tokens(raw?.usage);
  const ok=c?.finish_reason==='stop'&&!c.message?.tool_calls?.length;
  return finishDecode({content:parseContent(c?.message?.content),usage,ok,tool:!!c?.message?.tool_calls?.length});
 }
});

function quotaCap(id,sharedLimits,env=process.env){
 const key='ROUTELAB_'+id.toUpperCase().replace(/[^A-Z0-9]/g,'_')+'_TOKENS';
 const raw=env[key]??env.ROUTELAB_AGENT_WINDOW_TOKENS;
 const parsed=raw!==undefined?Number(raw):sharedLimits.tokens;
 if(!Number.isSafeInteger(parsed)||parsed<1)return sharedLimits.tokens;
 return Math.min(parsed,sharedLimits.tokens);
}

function identityOf(poolId,poolGroups){
 if(typeof poolId!=='string'||isForbiddenKey(poolId)||!validPoolId(poolId))throw Error('无效逻辑池编号。');
 const entry=registry.get(poolId)||null;
 let override;
 if(poolGroups instanceof Map)override=poolGroups.get(poolId);
 else if(poolGroups&&typeof poolGroups==='object'&&Object.hasOwn(poolGroups,poolId))override=poolGroups[poolId];
 const budgetGroupId=override??entry?.budgetGroupId??poolId;
 if(!validGroupId(budgetGroupId))throw Error('无效共享预算组编号。');
 const adapterId=entry?.adapterId??(entry?.cli&&registry.has(entry.cli)?entry.cli:poolId);
 return {adapterId,poolId,budgetGroupId};
}
function collaborationKind(poolIds,poolGroups){
 if(!Array.isArray(poolIds)||poolIds.length<=1)return 'single_pool';
 const groups=poolIds.map(id=>identityOf(id,poolGroups).budgetGroupId);
 return new Set(groups).size<groups.length?'same_group_multi_window':'heterogeneous_multi_group';
}
function paramCapabilitiesOf(poolId){
 if(typeof poolId!=='string'||isForbiddenKey(poolId)||!validPoolId(poolId))throw Error('无效逻辑池编号。');
 const entry=registry.get(poolId)||null;
 const caps=entry?.paramCapabilities??{reasoningEffort:'prompt_guard',maxOutputTokens:'prompt_guard'};
 return {
  mode:caps.reasoningEffort==='native_param'?'native_param':'prompt_guard',
  reasoningEffort:caps.reasoningEffort,
  maxOutputTokens:caps.maxOutputTokens
 };
}
const all=()=>[...registry.values()];
const ids=()=>[...registry.keys()];
const get=id=>registry.get(id)||null;
const has=id=>registry.has(id);
const cliIds=()=>all().filter(a=>a.cli).map(a=>a.id);
const ledgerIds=()=>all().filter(a=>a.quotaMode==='ledger').map(a=>a.id);
const liveIds=()=>all().filter(a=>a.quotaMode==='live').map(a=>a.id);
const names=()=>Object.fromEntries(all().map(a=>[a.id,a.name]));

function computeAdapterFingerprint(id){
 if(typeof id!=='string'||isForbiddenKey(id)||!validPoolId(id))return null;
 const entry=registry.get(id);
 if(!entry||!entry.cli)return null;
 const base=registry.get(entry.adapterId||entry.id)||entry;
 if(!base||!base.cli)return null;
 const payload=JSON.stringify({
  id:base.id,
  cli:base.cli,
  efforts:base.efforts||null,
  paramCapabilities:base.paramCapabilities||null,
  contractSpec:base.contractSpec||null,
  invocation:typeof base.invocation==='function'?base.invocation.toString():null,
  decode:typeof base.decode==='function'?base.decode.toString():null
 });
 return createHash('sha256').update(payload).digest('hex');
}
function allAdapterFingerprints(){
 const out=new Map();
 for(const entry of registry.values()){
  if(!entry.cli)continue;
  const fp=computeAdapterFingerprint(entry.id);
  if(fp)out.set(entry.id,fp);
 }
 return Object.fromEntries(out);
}
function validateAdapterContract(poolId,modelId,effort=null){
 const errors=[];
 if(typeof poolId!=='string'||isForbiddenKey(poolId)||!validPoolId(poolId)){
  return {ok:false,poolId,adapterId:null,modelId,qualifiedModel:null,adapterFingerprint:null,errors:['无效逻辑池编号']};
 }
 const entry=registry.get(poolId);
 if(!entry||!entry.cli||typeof entry.invocation!=='function'){
  return {ok:false,poolId,adapterId:null,modelId,qualifiedModel:null,adapterFingerprint:null,errors:['适配器不存在或不支持 CLI 调用']};
 }
 const adapterId=entry.adapterId||entry.id;
 const base=registry.get(adapterId)||entry;
 const spec=entry.contractSpec||base.contractSpec||null;
 const fp=computeAdapterFingerprint(poolId);
 if(typeof modelId!=='string'||!modelId.trim()||isForbiddenKey(modelId)){
  return {ok:false,poolId,adapterId,modelId,qualifiedModel:null,adapterFingerprint:fp,errors:['无效模型编号']};
 }
 let req=null;
 try{
  req=entry.invocation(modelId,'ROUTELAB_CONTRACT_PROBE',effort,'/tmp/routelab-probe');
 }catch(err){
  return {ok:false,poolId,adapterId,modelId,qualifiedModel:null,adapterFingerprint:fp,errors:['invocation dry-run 失败: '+err.message]};
 }
 const args=Array.isArray(req?.args)?req.args:[];
 if(spec?.requiredFlags){
  for(const flag of spec.requiredFlags){
   if(!args.includes(flag))errors.push('缺少必需参数: '+flag);
  }
 }
 let qualifiedModel=modelId;
 const modelIdx=args.indexOf('--model');
 if(modelIdx>=0&&typeof args[modelIdx+1]==='string')qualifiedModel=args[modelIdx+1];
 if(spec?.modelPrefixPattern){
  const re=new RegExp(spec.modelPrefixPattern,'i');
  if(!re.test(qualifiedModel))errors.push('模型标识不符合契约正则 '+spec.modelPrefixPattern+': '+qualifiedModel);
 }
 if(Array.isArray(spec?.forbiddenDefaultPrefixes)&&!modelId.includes('/')&&!process.env.ROUTELAB_MCODE_PROVIDER){
  for(const bad of spec.forbiddenDefaultPrefixes){
   if(qualifiedModel.toLowerCase().startsWith(String(bad).toLowerCase())){
    errors.push('检测到禁止的默认模型前缀 '+bad+': '+qualifiedModel);
   }
  }
 }
 return {ok:errors.length===0,poolId,adapterId,modelId,qualifiedModel,adapterFingerprint:fp,errors};
}
const isEnabled=entry=>!entry?.optInEnv||process.env[entry.optInEnv]==='1';
module.exports={
 register,all,ids,get,has,cliIds,ledgerIds,liveIds,names,identityOf,collaborationKind,paramCapabilitiesOf,isEnabled,
 computeAdapterFingerprint,allAdapterFingerprints,validateAdapterContract,
 FORBIDDEN_KEYS,isForbiddenKey,validGroupId,validPoolId,PARAM_DELIVERY_MODES,
 normalizeUsage,tokens,dshTokens,agyTokens,mcodeTokens,sumUsages,parseContent,dshPatch,quotaCap,validSlug,schema
};
