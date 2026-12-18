'use strict';
// Operator-side only. MCP cannot set the root or create an approval.
const path=require('node:path'),fs=require('node:fs');
function rootOf(dir){
 if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||!fs.lstatSync(dir).isDirectory())throw Error('请选择独立输出目录的绝对路径。');
 const root=fs.realpathSync(dir);
 if(root===path.parse(root).root||/^[\\/]{2}/.test(root))throw Error('无效输出目录。');
 return root;
}
function permit(root,id){
 if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw Error('无效计划编号。');
 return path.join(root,'.approve-'+id);
}
function approve(root,id){
 const file=permit(rootOf(root),id);
 fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
}
if(require.main===module){
 const [dir,id,consent]=process.argv.slice(2);
 if(consent!=='--confirm-once')throw Error('请先人工核对任务、额度、模型和发送范围，再指定 --confirm-once。');
 approve(dir,id);
 console.log('已批准该计划一次，有效期 5 分钟。');
}
module.exports={permit,approve,rootOf};
