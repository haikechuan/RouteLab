'use strict';
const JOB_LIFECYCLE=Object.freeze({
 RUNNING:'running',AWAITING_GRANT:'awaiting_grant',PAUSED_TERMINAL:'paused_terminal',
 COMPLETED:'completed',CANCELLED:'cancelled'
});
function classifyJobLifecycle(job){
 if(!job)return null;
 if(job.state==='running')return JOB_LIFECYCLE.RUNNING;
 if(['confirmation_required','budget_stop'].includes(job.state)&&job.decision?.grant)return JOB_LIFECYCLE.AWAITING_GRANT;
 if(job.state==='completed')return JOB_LIFECYCLE.COMPLETED;
 if(job.state==='cancelled')return JOB_LIFECYCLE.CANCELLED;
 return JOB_LIFECYCLE.PAUSED_TERMINAL;
}
function isCancellableJob(job){
 const state=classifyJobLifecycle(job);
 return state===JOB_LIFECYCLE.RUNNING||state===JOB_LIFECYCLE.AWAITING_GRANT;
}
function lifecycleView(job){
 return {lifecycleState:classifyJobLifecycle(job),canCancel:isCancellableJob(job),
  writtenCount:job?.completed?.length??0,pauseReasonCode:job?.decision?.reason??job?.errorCode??null};
}
module.exports={JOB_LIFECYCLE,classifyJobLifecycle,isCancellableJob,lifecycleView};
