'use strict';
// Local operator tool. This command is deliberately absent from MCP and HTTP.
const {openLedger}=require('./ledger.cjs');
function reconcile(args,ledger=openLedger()){
 if(!args.length)return ledger.view();
 if(args.length===1&&args[0]==='--recover'){ledger.recover();return ledger.view()}
 const [action,id,tokens,cents,proof,flag]=args;
 if(action!=='--resolve'||![5,6].includes(args.length)||proof!=='--checked-receipt'||
    (flag!==undefined&&flag!=='--verified-bill')||
    ![tokens,cents].every(x=>/^(0|[1-9]\d{0,11})$/.test(x))||(+tokens===0&&+cents!==0))
  throw Error('核实提供方凭据后使用 --resolve 调用编号 实际Token 费用分 --checked-receipt [--verified-bill]。仅在确认未提交时同时填零。');
 ledger.recover();
 const usageSource=flag==='--verified-bill'?'verified_bill':'manual_estimate';
 ledger.settle(id,+tokens?'confirmed':'not_submitted',+tokens,+cents,true,{usageSource});
 return ledger.view();
}
if(require.main===module)try{
 console.log(JSON.stringify(reconcile(process.argv.slice(2)),null,2));
}catch(e){console.error(e.code?'账本不可用，请检查本地目录。':e.message);process.exitCode=1}
module.exports={reconcile};
