'use strict';
const T=require('./telemetry.cjs');
function checkpoint(result,now=Date.now()){
 const w=result?.windows?.find(x=>x.minutes===300);
 if(result?.state!=='ok'||!Number.isFinite(w?.remaining)||w.remaining<0||w.remaining>100||(!(w.reset===null&&w.remaining===100)&&!(Date.parse(w.reset)>now)))return {action:'verify'};
 return {action:w.remaining<=1?'checkpoint':'continue',remaining:w.remaining,reset:w.reset};
}
if(require.main===module){
 T.readCodex(T.inventory().paths.codex).catch(()=>null).then(result=>{
  const x=checkpoint(result);
  console.log(JSON.stringify(x));
  if(x.action==='checkpoint')console.log('停止新增工作，验证并保存小版本，更新 NEXT.md，下个窗口再继续。');
  if(x.action==='verify'){console.error('无法核实有效窗口，请重新检查。');process.exitCode=2}
 });
}
module.exports=checkpoint;
