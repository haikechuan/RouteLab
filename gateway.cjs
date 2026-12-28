'use strict';
// --config --gateway forwards to the running console. Set login flags on the console before launch.
// Minimal host adapter. No shell, model credentials, approval or local execution fallback.
const fs=require('node:fs'),net=require('node:net'),path=require('node:path');
const {createHash}=require('node:crypto');
const {home,ensure}=require('./ledger.cjs');
function address(base=home()){
 const root=ensure(base,false);
 if(!root)throw Error('请先启动本机实验台。');
 if(process.platform!=='win32')return path.join(root,'gateway.sock');
 return '\\\\.\\pipe\\routelab-'+createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,32);
}
// Bound input even if a client never sends its terminating newline.
function frames(stream,line,close){
 stream.setEncoding('utf8');
 let buffer='';
 stream.on('data',chunk=>{
  buffer+=chunk;
  while(buffer.includes('\n')){
   const i=buffer.indexOf('\n'),value=buffer.slice(0,i);buffer=buffer.slice(i+1);
   if(Buffer.byteLength(value)>65536)return close();
   if(value.trim())line(value);
  }
  if(Buffer.byteLength(buffer)>65536)close();
 });
}
async function connect(socket,structuredErrors=false){
 const lines=require('node:readline').createInterface({input:socket,crlfDelay:Infinity})[Symbol.asyncIterator]();
 let seq=0;
 async function rpc(method,params){
  socket.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})+'\n');
  const response=JSON.parse((await lines.next()).value);
  if(response.id!==seq)throw Error('响应不匹配');
  if(structuredErrors&&method==='tools/call'&&(response.error||response.result?.isError))
   return {structuredContent:{error:'request_refused',message:'请核对会话、阶段和材料，使用 status 重新读取进度。'}};
  if(response.error||response.result?.isError)throw Error('请求被拒绝');
  return response.result;
 }
 await rpc('initialize',{protocolVersion:'2025-11-25'});
 const tool=async(name,args)=>(await rpc('tools/call',{name:'routelab_'+name,arguments:args})).structuredContent;
 return tool;
}
// One long-lived session for hosts without MCP. No local execution fallback,
// tickets or arbitrary method names. Each JSON line receives one response.
async function workflow(socket,input=process.stdin,write=line=>console.log(line)){
 const tool=await connect(socket,true);
 let count=0,tail=Promise.resolve();
 socket.once('close',()=>input.destroy());
 await new Promise((resolve,reject)=>{
  frames(input,line=>{
   if(++count>32)return reject(Error('请求太多'));
   tail=tail.then(async()=>{
    const value=await tool('workflow',JSON.parse(line));
    write(JSON.stringify(value));
    count--;
   });
   tail.catch(reject);
  },()=>reject(Error('输入过长')));
  input.once('end',()=>tail.then(resolve,reject));
  input.once('error',reject);
 });
}
async function single(socket,wait){
 const chunks=[];let size=0;
 for await(const chunk of process.stdin){
  if((size+=chunk.length)>48000)throw Error('请求过长');
  chunks.push(chunk);
 }
 const input=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)));
 const tool=await connect(socket);
 const plan=await tool('plan',input);
 console.log(JSON.stringify(plan));
 if(!wait)return;
 if(!['await_confirmation','ask_user_confirmation'].includes(plan.execution.next)){process.exitCode=2;return}
 const ref={planId:plan.planId};
 let job=await tool('execute',ref);
 let shown;
 while(['awaiting_confirmation','confirmation_required','running'].includes(job.state)){
  if(job.decision&&shown!==job.decision.decisionId){shown=job.decision.decisionId;console.error(job.decision.prompt)}
  if(job.state!=='running'){
   await new Promise(resolve=>setTimeout(resolve,1200));
   job=await tool('execute',ref);
  }else job=await tool('progress',{...ref,waitSeconds:10});
 }
 console.log(JSON.stringify(job));
 if(job.state!=='completed')process.exitCode=2;
}
function main(args){
 if(process.env.ROUTELAB_IN_WORKER||!['','--submit','--submit --wait','--workflow'].includes(args.join(' ')))throw Error('仅支持 MCP、--workflow 或 --submit [--wait]');
 const socket=net.createConnection(address());
 const failed=()=>{console.error('RouteLab 通道不可用或请求被拒绝。请检查实验台和任务格式，停止派单。');process.exitCode=1;socket.destroy();process.stdin.destroy()};
 socket.on('error',failed);
 if(args[0]==='--workflow')workflow(socket).then(()=>socket.end(),failed);
 else if(args.length)single(socket,args.length===2).then(()=>socket.end(),failed);
 else{
  socket.on('close',()=>process.stdin.destroy());
  process.stdin.pipe(socket).pipe(process.stdout);
 }
}
if(require.main===module)try{main(process.argv.slice(2))}catch{
 console.error('请先启动 RouteLab 实验台。连接失败时请停止，不要直调 Agent。');process.exitCode=1;
}
module.exports={address,frames,workflow};
