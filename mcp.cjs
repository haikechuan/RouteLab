'use strict';
// Local stdio transport. Only the CLI operator can choose the resource file.
const readline=require('node:readline');
const {randomUUID}=require('node:crypto');
const R=require('./router.js');
const B=require('./bridge.cjs');
const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string=(maxLength,minLength=1)=>({type:'string',minLength,maxLength});
const task=object({
 text:string(500),role:{type:'string',enum:R.roles},level:{type:'string',enum:Object.values(R.levels)},
 why:string(80,0),after:{type:'array',items:{type:'integer',minimum:1,maximum:5},maxItems:5,uniqueItems:true,description:'仅填写前置任务编号，从 1 开始'}
},['text','role','level']);
const tools=[
 {name:'routelab_plan',description:'当用户要求规划项目分工时，请用当前会话模型判断难度并拆为 1–6 项，小问题只给一项。提供子任务、角色、难度及前序依赖。插件只按本地资源返回分配建议，不调用模型或执行工作。请按编号解释建议与复核项。',
  inputSchema:object({tasks:{type:'array',minItems:1,maxItems:R.cap,items:task},question:string(200,0)},['tasks'])},
 {name:'routelab_replan',description:'复用本进程已分析的子任务，重新读取本地资源配置并计算分配。无需再次分析；这不会修改额度。',
  inputSchema:object({planId:string(36,36)},['planId'])}
];
for(const t of tools)t.annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fields=(obj,names)=>record(obj)&&Object.keys(obj).every(k=>names.includes(k));
const result=(id,value)=>({jsonrpc:'2.0',id,result:value});
const error=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
function session(opts={}){
 const saved=new Map();
 let initialized=false;
 function call(name,args){
  let data,planId;
  if(name==='routelab_plan'){
   if(!fields(args,['tasks','question'])||!Array.isArray(args.tasks)||
      args.tasks.some(t=>!fields(t,['text','role','level','why','after'])||
        (t.why!==undefined&&(typeof t.why!=='string'||t.why.length>80))||
        (t.after!==undefined&&(!Array.isArray(t.after)||new Set(t.after).size!==t.after.length)))||
      (args.question!==undefined&&(typeof args.question!=='string'||args.question.length>200)))throw Error('只接受任务、角色、难度、依据、依赖和待确认问题。');
   data=R.parseAdvice(JSON.stringify(args));
   planId=randomUUID();
  }else{
   planId=args?.planId;
   if(!fields(args,['planId'])||!saved.has(planId))throw Error('没有此计划。请使用本进程返回的 planId。');
   data=saved.get(planId);
  }
  const answer=B.advise(data,opts);
  if(!saved.has(planId)){
   // Replanning only needs role, level, dependency and the token estimate derived from text.
   data.parts=R.describe({...R.init(),parts:data.parts}).map((t,i)=>({
    role:t.role,level:t.level,after:data.parts[i].after,text:'',tokens:t.n===500?500:null
   }));
   data.question='';
   saved.set(planId,data);
   if(saved.size>16)saved.delete(saved.keys().next().value);
  }
  return {content:[{type:'text',text:JSON.stringify({planId,...answer})}]};
 }
 return message=>{
  if(!record(message)||message.jsonrpc!=='2.0'||typeof message.method!=='string')return error(null,-32600,'Invalid Request');
  const {id,method,params}=message;
  if(id===undefined)return;
  if(typeof id!=='string'&&!Number.isSafeInteger(id))return error(null,-32600,'Invalid id');
  if(method==='ping')return result(id,{});
  if(method==='initialize'){
   if(typeof params?.protocolVersion!=='string')return error(id,-32602,'Missing protocolVersion');
   if(initialized)return error(id,-32600,'Already initialized');
   initialized=true;
   return result(id,{protocolVersion:versions.includes(params.protocolVersion)?params.protocolVersion:versions[0],
    capabilities:{tools:{}},serverInfo:{name:'routelab',version:'0.2.0'},
    instructions:'用户要求分工时，由你分析难度并调用 routelab_plan。资源变化用 routelab_replan。只返回计划，禁止声称已调用或完成任务。'});
  }
  if(!initialized)return error(id,-32002,'Initialize first');
  if(method==='tools/list')return result(id,{tools});
  if(method!=='tools/call')return error(id,-32601,'Method not found');
  if(!tools.some(t=>t.name===params?.name))return error(id,-32602,'Unknown tool');
  try{return result(id,call(params.name,params.arguments))}
  catch(e){return result(id,{isError:true,content:[{type:'text',text:e.message}]})}
 };
}
function main(args){
 const options={};
 if(args[0]==='--profile'&&args.length===2&&args[1])options.profile=args[1];
 else if(args[0]==='--demo'&&args.length===1)options.demo=true;
 else if(args.length){console.error('Usage: node mcp.cjs [--demo | --profile path]');process.exitCode=1;return}
 const dispatch=session(options);
 const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
 input.on('line',line=>{
   let reply;
   try{reply=line.length>65536?error(null,-32600,'Request too large'):dispatch(JSON.parse(line))}
   catch{reply=error(null,-32700,'Parse error')}
   if(reply)process.stdout.write(JSON.stringify(reply)+'\n');
 });
}
if(require.main===module)main(process.argv.slice(2));
module.exports={session};
