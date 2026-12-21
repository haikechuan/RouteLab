'use strict';
// Operator-side only. MCP cannot set the root or create an approval.
const path=require('node:path'),fs=require('node:fs');
const CONSENT_KEYS=['allowBorderline','allowExhaustSubscription','allowLedgerFallback','allowLowBalanceContinue'];
const emptyConsent=()=>({allowBorderline:false,allowExhaustSubscription:false,allowLedgerFallback:false,allowLowBalanceContinue:false});
function normalizeConsent(input){
 const out=emptyConsent();
 if(input==null)return out;
 if(typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!CONSENT_KEYS.includes(k)||typeof input[k]!=='boolean'))
  throw Error('无效确认选项。');
 return {...out,...input};
}
function hasConsent(c){return CONSENT_KEYS.some(k=>c?.[k]===true)}
function rootOf(dir){
 if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||!fs.lstatSync(dir).isDirectory())throw Error('请选择独立输出目录的绝对路径。');
 const root=fs.realpathSync(dir);
 if(root===path.parse(root).root||/^[\\/]{2}/.test(root))throw Error('无效输出目录。');
 return root;
}
function validPlanId(id){
 if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw Error('无效计划编号。');
}
function permit(root,id){validPlanId(id);return path.join(root,'.approve-'+id)}
function consentFile(root,id,kind='consent'){validPlanId(id);return path.join(root,'.'+kind+'-'+id)}
function checkTicket(st,renew=false){
 const age=Date.now()-st.mtimeMs;
 if(!st.isFile()||st.size!==0||st.nlink!==1||age< -1000||(age>300000)!==renew)
  throw Error('本地确认无效、已失效或尚未过期。');
}
function writeConsentFile(file,consent){
 const body=JSON.stringify(normalizeConsent(consent));
 try{fs.writeFileSync(file,body,{flag:'wx',mode:0o600})}
 catch(e){
  if(e.code!=='EEXIST')throw e;
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>512)throw Error('确认选项文件异常。');
  fs.unlinkSync(file);
  fs.writeFileSync(file,body,{flag:'wx',mode:0o600});
 }
}
function readConsent(root,id,{kind='consent',consume=true}={}){
 const file=consentFile(root,id,kind);
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!st)return null;
 const age=Date.now()-st.mtimeMs;
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>512||age< -1000||age>300000)
  throw Error('确认选项无效或已过期。');
 const parsed=normalizeConsent(JSON.parse(fs.readFileSync(file,'utf8')));
 if(consume)fs.unlinkSync(file);
 return parsed;
}
function approve(dir,id,consent){
 const root=rootOf(dir),file=permit(root,id);
 const clean=normalizeConsent(consent);
 const unstarted=()=>{
  if(fs.lstatSync(path.join(root,id),{throwIfNoEntry:false}))throw Error('计划已经启动，不可重复批准。');
 };
 unstarted();
 try{
  fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  if(hasConsent(clean))writeConsentFile(consentFile(root,id,'consent'),clean);
  return;
 }catch(e){if(e.code!=='EEXIST')throw e}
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
 if(hasConsent(clean))writeConsentFile(consentFile(root,id,'consent'),clean);
}
function approveContinue(dir,id,consent){
 const root=rootOf(dir);
 validPlanId(id);
 if(!fs.lstatSync(path.join(root,id),{throwIfNoEntry:false})?.isDirectory())throw Error('计划尚未启动，请先批准执行。');
 const clean=normalizeConsent(consent);
 if(!hasConsent(clean))throw Error('续跑授权至少需要一项明确的放行确认。');
 writeConsentFile(consentFile(root,id,'continue'),clean);
}
if(require.main===module){
 const [dir,id,...flags]=process.argv.slice(2);
 const flagMap={'--allow-borderline':'allowBorderline','--allow-exhaust-subscription':'allowExhaustSubscription',
  '--allow-ledger-fallback':'allowLedgerFallback','--allow-low-balance':'allowLowBalanceContinue'};
 const isContinue=flags.includes('--continue');
 const hasOnce=flags.includes('--confirm-once');
 const consent={};
 for(const f of flags){
  if(f==='--confirm-once'||f==='--continue')continue;
  if(!Object.hasOwn(flagMap,f))throw Error('未知确认参数：'+f);
  consent[flagMap[f]]=true;
 }
 if(isContinue){
  approveContinue(dir,id,consent);
  console.log('已授权继续执行该计划（带放行确认），有效期 5 分钟。');
 }else{
  if(!hasOnce)throw Error('请先人工核对任务、额度、模型和发送范围，再指定 --confirm-once。');
  approve(dir,id,consent);
  console.log('已批准该计划一次，有效期 5 分钟。');
 }
}
module.exports={permit,approve,approveContinue,readConsent,normalizeConsent,hasConsent,CONSENT_KEYS,rootOf,checkTicket};