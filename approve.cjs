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
function checkTicket(st,renew=false){
 const age=Date.now()-st.mtimeMs;
 if(!st.isFile()||st.size!==0||st.nlink!==1||age< -1000||(age>300000)!==renew)
  throw Error('本地确认无效、已失效或尚未过期。');
}
function approve(dir,id){
 const root=rootOf(dir),file=permit(root,id);
 const unstarted=()=>{
  if(fs.lstatSync(path.join(root,id),{throwIfNoEntry:false}))throw Error('计划已经启动，不可重复批准。');
 };
 unstarted();
 try{return fs.writeFileSync(file,'',{flag:'wx',mode:0o600})}
 catch(e){if(e.code!=='EEXIST')throw e}
 // Renew only the same expired inode. Never unlink or truncate another file.
 const before=fs.lstatSync(file);
 checkTicket(before,true);
 const fd=fs.openSync(file,fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW||0));
 try{
  const st=fs.fstatSync(fd);
  checkTicket(st,true);
  if(st.dev!==before.dev||st.ino!==before.ino)throw Error('确认文件已更换。');
  unstarted();
  const now=new Date();
  fs.futimesSync(fd,now,now);
 }finally{fs.closeSync(fd)}
}
if(require.main===module){
 const [dir,id,consent]=process.argv.slice(2);
 if(consent!=='--confirm-once')throw Error('请先人工核对任务、额度、模型和发送范围，再指定 --confirm-once。');
 approve(dir,id);
 console.log('已批准该计划一次，有效期 5 分钟。');
}
module.exports={permit,approve,rootOf,checkTicket};
