'use strict';
// Immutable event index. The only source of truth for calls/tokens is the
// ledger. Bodies are content-addressed separately under the private output root.
const fs=require('node:fs'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {validPlanId}=require('./approve.cjs');
const {ensure}=require('./ledger.cjs');
const {transition}=require('./workflow.cjs');
const quality=require('./quality.cjs');
const A=require('./adapters.cjs');
const hash=value=>createHash('sha256').update(value).digest('hex');
const seq=i=>String(i).padStart(8,'0')+'.json';
const SAFE_SEGMENT=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SAFE_EXT=/^(?:js|cjs|mjs|ts|json|html|css|txt|md|py|kt|xml)$/;
function validSegment(value){
 return typeof value==='string'&&SAFE_SEGMENT.test(value)&&!value.includes('..')&&!A.isForbiddenKey(value);
}
function validCandidateFilename(name){
 if(typeof name!=='string'||!SAFE_SEGMENT.test(name)||name.includes('..')||A.isForbiddenKey(name))return false;
 const dot=name.lastIndexOf('.');
 return dot>0&&SAFE_EXT.test(name.slice(dot+1).toLowerCase());
}
function writeIsolatedCandidate({base,runId,stepId,filename,content}){
 check(path.isAbsolute(base)&&validSegment(runId)&&validSegment(stepId)&&validCandidateFilename(filename));
 check(typeof content==='string'&&content.length>0&&!content.includes('\0')&&Buffer.byteLength(content)<=1048576);
 const root=ensure(base,true);
 const targetDir=ensure(path.join(root,'candidates',runId,stepId),true);
 const sha256=hash(content);
 try{publish(targetDir,filename,content)}catch(e){
  if(e.code!=='EEXIST')throw e;
  const existing=read(path.join(targetDir,filename),1048576);
  check(hash(existing)===sha256);
 }
 return {
  runId,stepId,filename,
  relativePath:path.posix.join('candidates',runId,stepId,filename),
  path:path.join(targetDir,filename),
  sha256,isolated:true,executed:false
 };
}
function check(ok){
 if(!ok)throw Error('工作流索引、产物或版本异常，已停止。');
}
function read(file,max){
 const st=fs.lstatSync(file);
 check(st.isFile()&&st.nlink===1&&st.size<=max);
 const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
 try{
  const current=fs.fstatSync(fd);
  check(st.ino===current.ino&&st.dev===current.dev&&current.size<=max);
  return fs.readFileSync(fd);
 }finally{fs.closeSync(fd)}
}
function publish(dir,name,body){
 const tmp=path.join(dir,'.pending-'+randomUUID());
 fs.writeFileSync(tmp,body,{mode:0o600,flag:'wx',flush:true});
 try{
  check(ensure(dir,false)===dir);
  fs.linkSync(tmp,path.join(dir,name));
 }finally{fs.unlinkSync(tmp)}
 if(process.platform!=='win32'){
  const fd=fs.openSync(dir,'r');
  try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 }
}
function openWorkflowStore({base,workflowId}){
 validPlanId(workflowId);
 check(path.isAbsolute(base));
 const root=ensure(base,true);
 const index=ensure(path.join(root,'workflows',workflowId),true);
 const out=ensure(path.join(root,'outputs',workflowId),true);
 let highest=0;
 function content(ref){
  check(ensure(out,false)===out&&typeof ref.sha256==='string'&&/^[a-f0-9]{64}$/.test(ref.sha256)&&ref.file===ref.sha256+'.txt');
  const bytes=read(path.join(out,ref.file),1048576);
  check(hash(bytes)===ref.sha256);
  return bytes.toString('utf8');
 }
 function save(body){
  check(typeof body==='string'&&body.length>0&&Buffer.byteLength(body)<=1048576&&ensure(out,false)===out);
  const sha256=hash(body),file=sha256+'.txt';
  try{publish(out,file,body)}catch(e){if(e.code!=='EEXIST')throw e}
  const ref={file,sha256};
  check(content(ref)===body);
  return ref;
 }
 const byHash=sha256=>content({sha256,file:sha256+'.txt'});
 function checkedTransition(state,event){
  const next=transition(state,event);
  if(['draft','evidence','sources'].includes(event.type)){
   const packet=quality.validatePacket(event.type,JSON.parse(byHash(event.sha256)));
   if(event.type==='draft')check(hash(packet.plan)===event.planHash);
   if(event.type==='evidence')check(packet.candidateHash===event.candidateHash);
   if(event.type==='sources')check(quality.evaluate(next,byHash).verdict!=='pending');
  }
  if(event.type==='verdict'){
   const report=quality.evaluate(state,byHash);
   check(report.verdict===event.verdict&&byHash(event.reportHash)===JSON.stringify(report));
  }
  return next;
 }
 function grade(revision){
  const s=snapshot();
  check(s.revision===revision);
  const report=quality.evaluate(s,byHash);
  const reportHash=save(JSON.stringify(report)).sha256;
  return append(revision,{type:'verdict',planId:report.planId,verdict:report.verdict,reportHash});
 }
 function material(revision,type,packet){
  const state=snapshot();
  const revisionAllowed=type==='draft'&&state.reviewRound<2&&(state.state==='awaiting_approval'||
   state.state==='ready'&&state.phase==='implementation'&&!state.authors.length);
  check(state.revision===revision&&(revisionAllowed||({draft:'awaiting_draft',evidence:'awaiting_evidence',sources:'awaiting_sources'})[type]===state.state));
  quality.validatePacket(type,packet);
  const event={type,sha256:save(JSON.stringify(packet)).sha256};
  if(type==='draft')event.planHash=hash(packet.plan);
  if(type==='evidence')event.candidateHash=packet.candidateHash;
  const next=append(revision,event);
  return type==='sources'?grade(next.revision):next;
 }
 const snapshot=()=>replay().state;
 function replay(){
  check(ensure(index,false)===index);
  const entries=fs.readdirSync(index).filter(f=>!/^\.pending-[a-f0-9-]{36}$/.test(f));
  const files=entries.filter(f=>/^\d{8}\.json$/.test(f)).sort();
  check(files.length<=256&&files.length>=highest&&entries.every(f=>files.includes(f)||files.includes(f.replace(/\.ok$/,'.json'))));
  let state=null,prev='start';
  for(const [i,file] of files.entries()){
   check(file===seq(i+1));
   const raw=read(path.join(index,file),16384).toString('utf8');
   const {event,digest}=JSON.parse(raw);
   check(raw===JSON.stringify({event,digest})&&hash(JSON.stringify([workflowId,i+1,prev,event]))===digest);
   state=checkedTransition(state,event);
   check(state.workflowId===workflowId);
   prev=digest;
  }
  for(const item of state?.artifacts??[])content(item);
  highest=files.length;
  return {state,prev};
 }
 function append(revision,event){
  const {state,prev}=replay();
  check((state?.revision??0)===revision&&revision<256);
  const clean=structuredClone(event);
  const next=checkedTransition(state,clean);
  check(next.workflowId===workflowId);
  for(const item of next.artifacts)content(item);
  const digest=hash(JSON.stringify([workflowId,next.revision,prev,clean]));
  const file=seq(next.revision);
  publish(index,file,JSON.stringify({event:clean,digest}));
  highest=next.revision;
  fs.writeFileSync(path.join(index,file.replace('.json','.ok')),'',{flag:'wx',mode:0o600,flush:true});
  return next;
 }
 // A restarted process may inspect a running wave but never re-submit it.
 // Recovery is explicit and terminal, after the operator has reconciled the ledger.
 function recover(revision){
  const s=replay().state;
  check(s?.revision===revision&&s.state==='running');
  return append(revision,{type:'stop',planId:s.plans.at(-1),reason:'interrupted',artifacts:[]});
 }
 function saveCandidate({runId,stepId,filename,content}){
  return writeIsolatedCandidate({base:root,runId,stepId,filename,content});
 }
 function saveDiagnostic({runId,stepId,diagnostic}){
  return require('./workers.cjs').writeDiagnosticBundle({base:root,runId,stepId,diagnostic});
 }
 return Object.freeze({snapshot,append,save,saveCandidate,saveDiagnostic,content,byHash,material,grade,recover});
}
module.exports={openWorkflowStore,writeIsolatedCandidate,hash};
