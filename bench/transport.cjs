'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const {session,queue}=require('../mcp.cjs');
const {bundle,marker}=require('../build.cjs');
const preview=require('../preview.cjs');
const {version}=require('../package.json');
const {setTimeout:wait}=require('node:timers/promises');
const call=(id,name,args)=>({id,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
const init={jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}};
const args={tasks:[{role:'通用编码',level:'简单',text:'private task 1+1',after:[]}],question:'Choose a label </script><img src=x>'};
const read=reply=>JSON.parse(reply.result.content[0].text);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'routelab-transport-'));
async function test(){
 const file=path.join(root,'board.html');
 const view=preview.create(file);
 for(const board of [null,view]){
  const dispatch=session({demo:true,preview:board});
  assert.equal(dispatch(init).result.serverInfo.version,version);
  for(const extra of [{apiKey:'no'},{command:'no'},{url:'no'},{path:'no'}])
   assert(dispatch(call(1,'routelab_plan',{...args,...extra})).result.isError);
  const first=read(dispatch(call(2,'routelab_plan',args)));
  assert.equal(first.question,args.question);
  const again=read(dispatch(call(3,'routelab_replan',{planId:first.planId})));
  assert.deepEqual(again,first);
  if(board){
   const html=fs.readFileSync(file,'utf8');
   assert(!html.includes('private task'));assert(!html.includes('</script><img'));
   assert(html.includes(marker));assert(html.includes("connect-src 'none'"));
   assert(!html.includes("script-src 'unsafe-inline'"));
   for(const [,src] of html.matchAll(/<script>([\s\S]*?)<\/script>/g))
    assert(html.includes("'sha256-"+createHash('sha256').update(src).digest('base64')+"'"));
   assert(!html.includes('Choose a label'));
   assert.match(view.restore().data.question,/重新确认/);
   const fresh=session({demo:true,preview:board});fresh(init);
   assert.deepEqual(read(fresh(call(4,'routelab_replan',{planId:first.planId}))),{...first,question:view.restore().data.question});
   // Simulate a failed rename portably by making the destination a directory.
   fs.unlinkSync(file);fs.mkdirSync(file);
   assert.match(read(dispatch(call(5,'routelab_replan',{planId:first.planId}))).board,/失败/);
   assert.deepEqual(fs.readdirSync(root),['board.html']);
   fs.rmdirSync(file);
   assert.equal(read(dispatch(call(6,'routelab_replan',{planId:first.planId}))).board,first.board);
  }
 }
 const sent=[],events=[];
 const enqueue=queue((req,t)=>({id:req.id,t}),async force=>{
  events.push('start');await wait(force?1:15);events.push('end');return force;
 },x=>sent.push(x));
 await Promise.all([false,true].map((refresh,i)=>enqueue(JSON.stringify(call(i,'routelab_status',{refresh})))));
 assert.deepEqual(events,['start','end','start','end']);assert.deepEqual(sent,[{id:0,t:false},{id:1,t:true}]);
 await enqueue('{');assert.equal(sent.at(-1).error.code,-32700);
 assert.equal(bundle(),fs.readFileSync(path.resolve(__dirname,'../模型调度台.html'),'utf8'));
 console.log('MCP 排队、澄清复算、字段白名单、快照冲突恢复和 CSP 通过。');
}
test().finally(()=>{if(fs.existsSync(path.join(root,'board.html'))&&fs.statSync(path.join(root,'board.html')).isFile())fs.unlinkSync(path.join(root,'board.html'));fs.rmdirSync(root)});
