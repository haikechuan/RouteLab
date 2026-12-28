(function(root){
 'use strict';
 const INPUT_LIMITS=Object.freeze({maxBriefChars:1800,maxTaskChars:500,maxTasks:6,maxWhyChars:80,maxQuestionChars:200});
 const aliases={requires_local_executor:'requires_local',privacy_stop:'requires_local'};
 const REASON_CATALOG=Object.create(null);
 function add(category,titles,nextAction){
  for(const [code,title] of Object.entries(titles)){
   REASON_CATALOG[code]=Object.freeze({code,category,title,severity:code==='blocked_by_dependency'?'waiting':'blocked',
    nextAction,supportedEntrypoints:Object.freeze(['live','execute','gateway','board'])});
  }
 }
 add('capability',{missing_vision:'缺少可用的视觉模型',missing_multimodal_av:'缺少音视频处理能力',missing_json_strict:'缺少严格 JSON 输出能力',
  context_window_exceeded:'上下文超过模型上限',output_window_exceeded:'输出超过模型上限',high_usage_1m_blocked:'超长上下文受限',
  canary_low_risk_only:'试运行模型仅接受低风险任务',below_min_pass:'预计通过率未达要求',below_min_ability:'模型能力未达要求',
  PAYLOAD_BUDGET_EXCEEDED:'材料超出大小限制'},'核对模型目录与任务要求后重新规划。');
 add('privacy',{requires_local:'任务限定仅本地处理'},'请接入受控本地执行器，隐私限制保持不变。');
 add('budget',{call_cap_exceeded:'已达调用次数上限',insufficient_budget:'可用预算不足',insufficient_window_quota:'当前窗口额度不足',
  quota_exhausted:'窗口额度已耗尽',insufficient_workflow_budget:'协同预算不足',budget_group_frozen:'共享预算组已冻结'},'核对余量、待核销记录和重置时间。');
 add('pool',{pool_unavailable:'资源池不可用',no_eligible_v2_candidate:'没有符合要求的模型',no_eligible_combination:'没有可用的模型组合',
  pool_not_admitted:'资源池未通过准入',registry_missing:'缺少模型注册表',invalid_routing_snapshot:'资源快照无效'},'核对资源状态并重新探测。');
 add('plan',{blocked_by_dependency:'等待前序任务',admission_revoked:'原准入已失效',stale_plan_missing_constraints:'旧计划缺少约束'},'核对依赖后重新规划。');
 Object.freeze(REASON_CATALOG);
 const layers={workflow:'工作流层',global:'跨计划全局层',wave_policy:'单波上限',budget_group:'共享预算组'};
 function resolveReason(code,context={}){
  if(Object.hasOwn(aliases,code))code=aliases[code];
  const row=REASON_CATALOG[code];
  if(!row)return {code,category:'unknown',severity:'blocked',title:'任务暂未放行',message:'请展开查看诊断码',diagnosticCode:code};
  let message=row.title;
  if(code==='requires_local'&&context.localDetected)message+='，已探测到的本地模型目录尚无受控执行器可接单，绝不自动放宽隐私限制';
  if(context.blockedBy?.length)message+=' · 第 '+context.blockedBy.join('、')+' 项';
  if(context.budgetLayer)message+=' · '+(layers[context.budgetLayer]||'预算');
  for(const [key,label] of [['requiredCalls','需调用'],['remainingCalls','剩余'],['shortfallCalls','缺少'],['shortfallTokens','缺少']]){
   if(Number.isFinite(context[key]))message+=' · '+label+' '+context[key]+(key==='shortfallTokens'?' Token':' 次');
  }
  return {...row,message};
 }
 function dedupeReasons(rows){
  const best=new Map();
  const score=x=>Object.values(x).filter(v=>v!=null&&v!=='').length*1000+(x.message?.length??0);
  for(const row of rows.filter(Boolean)){
   const key=Object.hasOwn(aliases,row.code)?aliases[row.code]:row.code;
   if(!best.has(key)||score(row)>score(best.get(key)))best.set(key,{...row,code:key});
  }
  return [...best.values()];
 }
 function suggestedFormats(text){
  const found=[];
  if(/python|\.py\b/i.test(text))found.push('py');
  if(/node(?:\.js)?|javascript|浏览器脚本/i.test(text))found.push('js');
  if(/json/i.test(text))found.push('json');
  if(/android|安卓/i.test(text))found.push('android');
  if(/网页|网站/i.test(text))found.push('html','web');
  return found;
 }
 function targetNames(formats,bundles){
  return formats.map((ext,i)=>{
   const base='task'+(i+1);
   if(Object.hasOwn(bundles,ext))return bundles[ext].map(file=>base+'-'+ext+'/'+file);
   return [(ext==='html'&&formats.indexOf(ext)===i?'index':base)+'.'+ext];
  });
 }
 const api=Object.freeze({INPUT_LIMITS,suggestedFormats,targetNames,REASON_CATALOG,resolveReason,dedupeReasons});
 if(typeof module!=='undefined'&&module.exports)module.exports=api;
 else root.RouteLabReasonCatalog=api;
})(globalThis);
