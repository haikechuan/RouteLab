'use strict';
const JOB_LIFECYCLE=Object.freeze({
 RUNNING:'running',AWAITING_GRANT:'awaiting_grant',PAUSED_TERMINAL:'paused_terminal',
 AWAITING_NEXT_ROUND:'awaiting_next_round',RECONCILIATION_REQUIRED:'reconciliation_required',
 COMPLETED:'completed',CANCELLED:'cancelled'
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
function lifecycleView(job){
 const lifecycleState=classifyJobLifecycle(job);
 return {lifecycleState,canCancel:isCancellableJob(job),
  canStartNextRound:lifecycleState===JOB_LIFECYCLE.AWAITING_NEXT_ROUND&&job.round<job.maxRounds&&!job.reconcile?.length&&!job.nextRoundBlock,
  writtenCount:job?.completed?.length??0,pauseReasonCode:job?.decision?.reason??job?.errorCode??null};
}
module.exports={JOB_LIFECYCLE,classifyJobLifecycle,isCancellableJob,lifecycleView};
