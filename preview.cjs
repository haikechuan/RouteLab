'use strict';
// An explicitly requested view, never an execution authority.
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const R=require('./router.js');
const {bundle,marker}=require('./build.cjs');
const selected=(obj,keys)=>Object.fromEntries(keys.filter(k=>obj[k]!==undefined).map(k=>[k,obj[k]]));
const keys='irVersion taskId role roleKey roleGroup declaredLevel effectiveLevel privacy requiredSpecialties allowCascade minPassProb minAbility contextTokens blockHighUsage1M riskReasons dependencies estimatedTokens tinyTokens tieRank targetFormat'.split(' ');
const reasons=new Set(['security_or_migration','concurrency_or_distributed','complex_scope','multi_file_gt5','blocking','high_risk','vision_required','long_context','block_high_usage_1m']);
function checkedIR(ir,i,state){
 const part=state.parts[i],level=ir?.effectiveLevel;
 if(!ir||ir.irVersion!==1||ir.taskId!==i+1||!Number.isInteger(ir.role)||ir.role!==part.role||
    (state.roleIds||R.defaultRoles)[ir.role]!==ir.roleKey||!Object.hasOwn(R.levels,ir.declaredLevel)||
    ir.declaredLevel!==part.level||!Object.hasOwn(R.levels,level)||!['arch_review','coding_exec','docs_light'].includes(ir.roleGroup)||
    !['any','local_only'].includes(ir.privacy)||ir.privacy!==(part.privacy??'any')||
    !['allowCascade','tinyTokens','blockHighUsage1M'].every(k=>typeof ir[k]==='boolean')||
    !['estimatedTokens','tieRank','contextTokens'].every(k=>Number.isSafeInteger(ir[k])&&ir[k]>=0)||
    ir.tieRank>=state.parts.length||!Number.isFinite(ir.minPassProb)||ir.minPassProb<0||ir.minPassProb>1||
    !Number.isFinite(ir.minAbility)||ir.minAbility<0||ir.minAbility>100||
    !Array.isArray(ir.requiredSpecialties)||!ir.requiredSpecialties.every(x=>['vision','multimodal_av','local_only','json_strict'].includes(x))||
    (ir.privacy==='local_only'&&!ir.requiredSpecialties.includes('local_only'))||
    !Array.isArray(ir.riskReasons)||!ir.riskReasons.every(x=>reasons.has(x))||
    !Array.isArray(ir.dependencies)||JSON.stringify(ir.dependencies)!==JSON.stringify(part.after)||
    (ir.targetFormat!==undefined&&!require('./execution.cjs').formats.includes(ir.targetFormat)))throw Error('invalid constraints');
 return selected(ir,keys);
}
function create(output){
 function preview(s,source,planId,time,plan){
  const ranks=R.tieRanks(s.parts);
  const parts=R.describe(s).map(t=>({tieRank:ranks[t.index],role:t.role,level:t.level,privacy:s.parts[t.index].privacy??'any',
   after:s.parts[t.index].after||[],tokens:t.n,text:'任务 '+(t.index+1)}));
  // Only static simulator settings and ordinal labels cross the disk boundary.
  const pools=Object.fromEntries(R.all(s).map(id=>[id,selected(s.pools[id],
   'kind name adapterId enabled left week month monthly minutes weekMinutes monthMinutes rate budget cash pricing used fast tiers'.split(' '))]));
  const state={...R.init(),...selected(s,['mode','auto','prefer','locked','tokens','abilities','roleIds','roleLabels','rules']),
   pools,title:'RouteLab · 项目分工',origin:'宿主会话模型',preset:'custom',parts,brief:parts.map(p=>p.text).join('；')};
  const constraintsIR=s.parts.map((p,i)=>checkedIR(p.constraintIR??R.extractTaskConstraintIR(p,{taskId:i+1,tieRank:ranks[i],estimatedTokens:parts[i].tokens}),i,state));
  const finalPlan=plan&&{schemaVersion:2,summary:plan.summary,paused:plan.paused,items:plan.items.map(item=>({
   ...selected(item,['task','role','level','initialPool','assigned','tokens']),
   final:selected(item.final,['decision','assignedPool','assignedModel','effort','reasonCode','blockedBy','shortfall'])
  }))};
  const view={state,constraintsIR,finalPlan,needsClarification:Boolean(s.question),time:time||new Date().toLocaleString('zh-CN',{hour12:false}),source,planId};
  const tmp=output+'.'+randomUUID()+'.tmp';
  let created=false;
  try{
   const html=bundle({ROUTELAB_ALMA:view});
   const fd=fs.openSync(tmp,'wx',0o600);created=true;
   try{fs.writeFileSync(fd,html)}finally{fs.closeSync(fd)}
   fs.renameSync(tmp,output);created=false;
   return '已更新 Alma分工台.local.html，按编号显示。';
  }catch{return '本地分工快照更新失败，请以本轮工具返回值为准。'}
  finally{if(created)try{fs.unlinkSync(tmp)}catch{}}
 }
 preview.restore=function(){
  try{
   if(fs.statSync(output).size>1500000)return;
   const html=fs.readFileSync(output,'utf8'),i=html.indexOf(marker);
   if(i<0)return;
   const j=html.indexOf('</script>',i+marker.length);
   if(j<0)return;
   const {state,planId,constraintsIR,needsClarification}=JSON.parse(html.slice(i+marker.length,j)).ROUTELAB_ALMA;
   if(typeof planId!=='string'||!/^[0-9a-f-]{36}$/.test(planId))return;
   const stale={planId,data:{parts:[],code:'stale_plan_missing_constraints'}};
   if(!Array.isArray(constraintsIR)||!constraintsIR.length||constraintsIR.length>R.cap||constraintsIR.length!==state?.parts?.length)return stale;
   try{
    const parts=constraintsIR.map((x,i)=>{
     const ir=checkedIR(x,i,state);
     return {constraintIR:ir,roleKey:ir.roleKey,role:ir.role,level:ir.declaredLevel,privacy:ir.privacy,after:ir.dependencies,
      tieRank:ir.tieRank,tokens:ir.tinyTokens?500:null,text:'',...(ir.targetFormat?{format:ir.targetFormat}:{})};
    });
    if(new Set(parts.map(p=>p.tieRank)).size!==parts.length||parts.some(p=>p.after.some(n=>!Number.isInteger(n)||n<1||n>parts.length)))return stale;
    R.topology(parts);
    return {planId,data:{parts,question:needsClarification?'请在原会话重新确认待澄清问题。':''}};
   }catch{return stale}
  }catch{return}
 };
 return preview;
}
module.exports=Object.assign(create(path.join(__dirname,'Alma分工台.local.html')),{create});
