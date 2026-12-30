'use strict';
const path=require('node:path');
const JOB_LIFECYCLE=Object.freeze({
 RUNNING:'running',AWAITING_GRANT:'awaiting_grant',PAUSED_TERMINAL:'paused_terminal',
 AWAITING_NEXT_ROUND:'awaiting_next_round',RECONCILIATION_REQUIRED:'reconciliation_required',
 COMPLETED:'completed',CANCELLED:'cancelled'
});
const NEXT_STEP=Object.freeze({
 AWAIT_USER_CONFIRM:'await_user_confirm',
 POLL_PROGRESS:'poll_progress',
 RELAY_DECISION:'relay_decision',
 RECONCILE_REQUIRED:'reconcile_required',
 PROMPT_NEXT_ROUND:'prompt_next_round',
 REVIEW_OUTPUTS:'review_outputs',
 REPORT_BLOCKED:'report_blocked',
 CLOSED:'closed'
});
function classifyJobLifecycle(job){
 if(!job)return null;
 if(job.state==='running')return JOB_LIFECYCLE.RUNNING;
 if(['confirmation_required','budget_stop'].includes(job.state)&&job.decision?.grant)return JOB_LIFECYCLE.AWAITING_GRANT;
 if(job.roundState==='reconciliation_required')return JOB_LIFECYCLE.RECONCILIATION_REQUIRED;
 if(job.roundState==='round_done'&&job.pendingNextRound?.length)return JOB_LIFECYCLE.AWAITING_NEXT_ROUND;
 if(job.state==='completed')return JOB_LIFECYCLE.COMPLETED;
 if(job.state==='cancelled')return JOB_LIFECYCLE.CANCELLED;
 return JOB_LIFECYCLE.PAUSED_TERMINAL;
}
function isCancellableJob(job){
 const state=classifyJobLifecycle(job);
 return state===JOB_LIFECYCLE.RUNNING||state===JOB_LIFECYCLE.AWAITING_GRANT;
}
function computeFailStreak(job){
 if(!Array.isArray(job?.rounds)||!job.rounds.length)return 0;
 let streak=0;
 for(let i=job.rounds.length-1;i>=0;i--){
  const r=job.rounds[i];
  if(Array.isArray(r?.done)&&r.done.length===0)streak++;
  else break;
 }
 return streak;
}
function computeTaskFailStreak(job){
 if(!Array.isArray(job?.rounds)||!job.rounds.length||!job?.taskStates)return {};
 const out={};
 for(const [n,s] of Object.entries(job.taskStates)){
  if(s?.status==='done')continue;
  const num=Number(n);
  let count=0;
  for(let i=job.rounds.length-1;i>=0;i--){
   const r=job.rounds[i];
   const deferred=Array.isArray(r?.deferred)&&r.deferred.some(d=>Number(d?.task)===num);
   const done=Array.isArray(r?.done)&&r.done.some(d=>Number(d)===num);
   if(deferred&&!done)count++;
   else break;
  }
  if(count>0)out[n]=count;
 }
 return out;
}
function collectArtifacts(job,outputDir=null){
 const items=[];
 if(job?.taskStates&&typeof job.taskStates==='object'){
  const keys=Object.keys(job.taskStates).sort((a,b)=>Number(a)-Number(b));
  for(const n of keys){
   const s=job.taskStates[n];
   if(s?.status!=='done'||!Array.isArray(s.artifacts))continue;
   for(const art of s.artifacts){
    if(!art?.file)continue;
    items.push({
     task:Number(n),
     file:art.file,
     path:outputDir?path.join(outputDir,art.file):null,
     sha256:art.sha256??null,
     tokens:s.tokens??null,
     model:s.model??null,
     pool:s.pool??null
    });
   }
  }
  return items;
 }
 if(Array.isArray(job?.receipts)){
  const written=job.receipts.filter(r=>r?.state==='written'&&Array.isArray(r.artifacts))
   .slice().sort((a,b)=>Number(a.task)-Number(b.task));
  for(const rec of written){
   for(const art of rec.artifacts){
    if(!art?.file)continue;
    items.push({
     task:Number(rec.task),
     file:art.file,
     path:outputDir?path.join(outputDir,art.file):null,
     sha256:art.sha256??null,
     tokens:rec.usage?.total??null,
     model:rec.model??null,
     pool:rec.pool??null
    });
   }
  }
 }
 return items;
}
function classifyNextStep(job,lifecycleState,canStartNextRound,failStreak,opts={}){
 if(!job){
  if(opts.plan?.question){
   return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'计划存在待澄清问题，请先向用户确认后再重新规划。'};
  }
  const next=opts.plan?.execution?.next;
  if(opts.plan?.exhausted||(next&&!['await_confirmation','ask_user_confirmation','recovered'].includes(next))){
   return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'当前计划因额度或策略原因暂不可执行，请向用户说明原因并给出选项。'};
  }
  return {nextStep:NEXT_STEP.AWAIT_USER_CONFIRM,nextStepText:'请将 userAction 原样转告用户，等待用户在实验台核对并点击「确认」。'};
 }
 if(lifecycleState===JOB_LIFECYCLE.RUNNING||job.autoContinuing===true){
  return {
   nextStep:NEXT_STEP.POLL_PROGRESS,
   nextStepText:job.autoContinuing
    ?'本轮已结束，自动续轮正在刷新额度并启动下一轮，请继续轮询 routelab_progress。'
    :'任务正在执行中，请调用 routelab_progress(planId, waitSeconds<=15) 继续轮询。'
  };
 }
 if(lifecycleState===JOB_LIFECYCLE.AWAITING_GRANT){
  return {nextStep:NEXT_STEP.RELAY_DECISION,nextStepText:'需要用户授权决策，请将 decision.prompt 原样转告用户，等待用户在实验台确认（不得代点）。'};
 }
 if(lifecycleState===JOB_LIFECYCLE.RECONCILIATION_REQUIRED){
  return {nextStep:NEXT_STEP.RECONCILE_REQUIRED,nextStepText:'存在未知用量待人工核对，请告知用户待核对的 callId 尾号与预留 Token，引导其到实验台「核对并结清」（不得自动结清）。'};
 }
 if(lifecycleState===JOB_LIFECYCLE.AWAITING_NEXT_ROUND){
  const nextRound=(job.round||1)+1;
  const pendingCount=job.pendingNextRound?.length||0;
  if(canStartNextRound){
   if(failStreak>=2){
    return {
     nextStep:NEXT_STEP.PROMPT_NEXT_ROUND,
     nextStepText:'已连续 '+failStreak+' 轮无新增完成（还有 '+pendingCount+' 项待处理）。请向用户给出二选一：A. 主脑直接接手完成；B. 继续按 RouteLab 跑（可在实验台勾选自动续轮）。'
    };
   }
   return {
    nextStep:NEXT_STEP.PROMPT_NEXT_ROUND,
    nextStepText:'第 '+job.round+' 轮已结束，还有 '+pendingCount+' 项待处理。请向用户说明待处理原因，提示到实验台点击「开始第 '+nextRound+' 轮」。'
   };
  }
  if(job.round>=job.maxRounds){
   return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'已达到最大轮次上限（'+job.round+'/'+job.maxRounds+'），仍有 '+pendingCount+' 项待处理。请向用户说明并建议调整上限或由主脑接手。'};
  }
  if(job.nextRoundBlock){
   return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'当前暂无法开始第 '+nextRound+' 轮：'+job.nextRoundBlock};
  }
  return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'当前暂无法开始第 '+nextRound+' 轮，请向用户说明阻塞原因并给出选项。'};
 }
 if(lifecycleState===JOB_LIFECYCLE.COMPLETED){
  return {nextStep:NEXT_STEP.REVIEW_OUTPUTS,nextStepText:'所有任务已生成产物。请读取 artifacts 中的文件逐项审查（语法、行为与需求对照），并向用户输出最终审查结论。'};
 }
 if(lifecycleState===JOB_LIFECYCLE.CANCELLED){
  return {nextStep:NEXT_STEP.CLOSED,nextStepText:'计划已取消，本次执行流程结束，请告知用户。'};
 }
 if(job.exhausted){
  return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'额度已耗尽，请向用户说明受影响池、剩余量与重置时间，并给出等待/换池/调池量/主脑接手等选项。'};
 }
 if(failStreak>=2){
  return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'已连续 '+failStreak+' 轮无新增完成且当前已暂停。请向用户说明原因并给出二选一：A. 主脑直接接手完成；B. 调整后继续按 RouteLab 跑。'};
 }
 return {nextStep:NEXT_STEP.REPORT_BLOCKED,nextStepText:'执行已停止（'+(job.decision?.reason??job.errorCode??job.state??'paused')+'），请结合 notices 与 pendingNextRound 向用户说明原因并给出选项。'};
}
function lifecycleView(job,opts={}){
 const lifecycleState=classifyJobLifecycle(job);
 const canStartNextRound=lifecycleState===JOB_LIFECYCLE.AWAITING_NEXT_ROUND&&job.round<job.maxRounds&&!job.reconcile?.length&&!job.nextRoundBlock;
 const failStreak=computeFailStreak(job);
 const taskFailStreak=computeTaskFailStreak(job);
 const {nextStep,nextStepText}=classifyNextStep(job,lifecycleState,canStartNextRound,failStreak,opts);
 const outputDir=opts.outputDir??job?.outputDir??null;
 const artifacts=job?collectArtifacts(job,outputDir):[];
 const view={lifecycleState,canCancel:isCancellableJob(job),canStartNextRound,
  writtenCount:job?.completed?.length??0,pauseReasonCode:job?.decision?.reason??job?.errorCode??null,
  nextStep,nextStepText,failStreak,taskFailStreak};
 if(nextStep===NEXT_STEP.REVIEW_OUTPUTS||artifacts.length>0)view.artifacts=artifacts;
 return view;
}
module.exports={JOB_LIFECYCLE,NEXT_STEP,classifyJobLifecycle,isCancellableJob,computeFailStreak,computeTaskFailStreak,collectArtifacts,lifecycleView};
