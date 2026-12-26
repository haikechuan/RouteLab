'use strict';
// Test-only Node preload. No production flags, installed CLIs, account keys or network.
const assert=require('node:assert/strict');
require('../probes.cjs').executable=()=>undefined;
const T=require('../telemetry.cjs');
const requested=process.argv.includes('--alma');
let hostReads=0;
global.fetch=async url=>{
 const {port,pathname}=new URL(url);
 if(port==='23001'){
  hostReads++;
  if(pathname==='/api/health')return Response.json({status:'ok'});
  if(pathname==='/api/models')return Response.json({data:[{id:'deepseek-chat'}]});
  return Response.json({byModel:[{providerId:'deepseek',modelId:'deepseek-chat',totalTokens:42}]});
 }
 if(port==='11434')return Response.json({models:[]});
 if(port==='1234')return Response.json({data:[]});
 throw Error('unexpected provider');
};
process.on('exit',()=>assert.equal(hostReads,requested?3:0));
if(process.argv.includes('--execute')){
 require('./offline-catalog.cjs');
 let calls=0;
 const frame=remaining=>({state:'ok',windows:[300,10080].map(minutes=>({minutes,remaining,reset:null}))});
 T.scan=async signal=>{
  signal?.throwIfAborted();
  return {at:new Date().toISOString(),agents:[],codex:{...frame(calls?0:80),models:['gpt-sol']},
   agy:{...frame(80),models:['gemini-medium'],capabilities:{model:true,structured:true}},
   ds:{state:'noKey',models:[]}};
 };
 require('../workers.cjs').work=async({task,signal,onSubmission})=>{
  calls++;onSubmission(false);
  if(task.request==='Launch failed'&&calls===1)return {error:'launch',submitted:false};
  onSubmission(true);
  if(task.request==='Rate limited')return {error:'provider_limit'};
  if(task.request==='Missing usage')return {content:'fixture'};
  if(task.request==='Wait for cancellation'){
   await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
   return {error:'cancelled'};
  }
  if(task.dependencies.length)assert.equal(task.dependencies[0].content,'fixture');
  return {content:'fixture',usage:{input:40,output:20,total:60,cached:0,reasoning:4}};
 };
}
