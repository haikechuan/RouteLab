'use strict';
// Local stdio transport. Only the CLI operator can choose the resource file.
const readline=require('node:readline');
const {randomUUID}=require('node:crypto');
const R=require('./router.js');
const B=require('./bridge.cjs');
const {version}=require('./package.json');
const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string=(maxLength,minLength=1)=>({type:'string',minLength,maxLength});
const task=object({
 text:string(500),role:{type:'string',enum:R.roles},level:{type:'string',enum:Object.values(R.levels)},
 privacy:{type:'string',enum:['local_only','any']},why:string(80,0),after:{type:'array',items:{type:'integer',minimum:1,maximum:R.cap},maxItems:5,uniqueItems:true,description:'填写无环依赖编号，从 1 开始'}
},['text','role','level','after']);
const tools=[
 {name:'routelab_plan',description:'用户提出项目或分工需求时，先用当前会话模型判断难度。请为每项显式填写 after 数组，无前序依赖填 []。一次性提交全部 1–6 个子任务，覆盖所有实际工作。仅在单一需求时提交一项。每项给出角色、难度和前序依赖。插件只按本地资源返回分配建议，不调用模型或执行工作。请按编号解释建议与复核项。',
  inputSchema:object({tasks:{type:'array',minItems:1,maxItems:R.cap,items:task},question:{...string(200,0),description:'仅填必须由用户澄清的一个疑问，不能填项目原文。没有问题请省略。'}},['tasks'])},
 {name:'routelab_replan',description:'复用本进程已分析的子任务，重新读取本地资源配置并计算分配。无需再次分析；这不会修改额度。',
  inputSchema:object({planId:string(36,36)},['planId'])}
];
for(const t of tools){
 t.annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false};
 t._meta={'alma/outputSafetyMode':'exact'};
}
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fields=(obj,names)=>record(obj)&&Object.keys(obj).every(k=>names.includes(k));
const result=(id,value)=>({jsonrpc:'2.0',id,result:value});
const error=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
function session(opts={}){
 const saved=new Map();
 const labels=opts.profile?R.roleNames(B.resources({profile:opts.profile}).s):R.roles;
 const last=opts.preview?.restore?.();
 if(last)saved.set(last.planId,last.data);
 const advertised=opts.live?[...tools,{
   name:'routelab_status',description:'查看检测到的 Agent、模型清单、额度和用量来源。只有用户询问用量时才需要调用，规划工具自己会取数。refresh 为 true 时刷新。',
   annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},_meta:{'alma/outputSafetyMode':'exact'},
   inputSchema:object({refresh:{type:'boolean'}})
 }]:tools;
 let initialized=false;
 function call(name,args,telemetry){
  const current={...opts,telemetry};
  if(name==='routelab_status'){
   if(!fields(args??{},['refresh'])||(args?.refresh!==undefined&&typeof args.refresh!=='boolean'))throw Error('只能设置 refresh 布尔值。');
   const {s}=B.resources(current);
   return {content:[{type:'text',text:JSON.stringify({...telemetry,notes:s.resourceNotes})}]};
  }
  let data,planId;
  if(name==='routelab_plan'){
   if(!fields(args,['tasks','question'])||!Array.isArray(args.tasks)||
      args.tasks.some(t=>!fields(t,['text','role','level','why','after','privacy'])||
        (t.why!==undefined&&(typeof t.why!=='string'||t.why.length>80))||
        (t.after!==undefined&&(!Array.isArray(t.after)||new Set(t.after).size!==t.after.length)))||
      (args.question!==undefined&&(typeof args.question!=='string'||args.question.length>200)))throw Error('只接受任务、角色、难度、依据、依赖和待确认问题。');
   data=R.parseAdvice(JSON.stringify(args),labels);
   if([data.question,...data.parts.flatMap(t=>[t.text,t.advice])].some(x=>/(?:\b(?:sk-|ghp_|github_pat_)[a-z0-9_-]{12,}|[a-z]+:\/\/|[a-z]:[\\/]|\\\\|(?:^|\s)\.{0,2}\/\S|\b(?:powershell|cmd\.exe|bash|sh)\s+-?\/??[ce]\b)/i.test(x)))throw Error('请移除密钥、路径、URL 和命令，仅描述工作目标。');
   planId=randomUUID();
  }else{
   planId=args?.planId;
   if(!fields(args,['planId'])||!saved.has(planId))throw Error('没有此计划。请使用本进程返回的 planId。');
   data=saved.get(planId);
  }
  const answer=B.advise(data,{...current,planId});
  if(!saved.has(planId)){
   if(!opts.preview){
   // Replanning only needs role, level, dependency and the token estimate derived from text.
   data.parts=R.describe({...R.init(),parts:data.parts}).map((t,i)=>({
    role:t.role,level:t.level,privacy:data.parts[i].privacy,after:data.parts[i].after,text:'',tokens:t.n===500?500:null
   }));

   }
   saved.set(planId,data);
   if(saved.size>16)saved.delete(saved.keys().next().value);
  }
  return {content:[{type:'text',text:JSON.stringify({planId,...answer})}]};
 }
 return (message,telemetry=opts.telemetry)=>{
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
    capabilities:{tools:{}},serverInfo:{name:'routelab',version},
    instructions:'用户要求分工时，由你分析难度并调用 routelab_plan。资源变化用 routelab_replan。只返回计划，禁止声称已调用或完成任务。'});
  }
  if(!initialized)return error(id,-32002,'Initialize first');
  if(method==='tools/list')return result(id,{tools:advertised.map(t=>{
    if(t.name==='routelab_status')return t;
    if(t.name==='routelab_plan'){
     t=structuredClone(t);t.inputSchema.properties.tasks.items.properties.role.enum=labels;
    }
    return {...t,description:t.description+(opts.preview?' 自动更新本机分工快照。':''),
     annotations:{...t.annotations,openWorldHint:!!opts.live,readOnlyHint:!opts.preview}};
  })});
  if(method!=='tools/call')return error(id,-32601,'Method not found');
  if(!advertised.some(t=>t.name===params?.name))return error(id,-32602,'Unknown tool');
  try{return result(id,call(params.name,params.arguments,telemetry))}
  catch(e){return result(id,{isError:true,content:[{type:'text',text:e.message}]})}
 };
}
function main(args){
 const options={};
 while(['--board','--live','--verified-only'].includes(args[0])){
   const key=args.shift();
   if(key==='--board')options.preview=require('./preview.cjs');
   else if(key==='--live')options.live=true;
   else {options.live=true;options.strict=true}
 }
 if(!args.length&&options.live===undefined)options.live=true;
 if(args[0]==='--profile'&&args.length===2&&args[1])options.profile=args[1];
 else if(!options.live&&args[0]==='--demo'&&args.length===1)options.demo=true;
 else if(args.length){console.error('Usage: node mcp.cjs [--board] [--live | --verified-only] [--demo | --profile path]');process.exitCode=1;return}
 const dispatch=session(options);
 const collect=options.live?require('./telemetry.cjs').collector():null;
 if(collect)collect().catch(()=>{}); // Warm in background without delaying the MCP handshake.
 const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
 input.on('line',queue(dispatch,collect,reply=>process.stdout.write(JSON.stringify(reply)+'\n')));
}
function queue(dispatch,collect,send){
 let tail=Promise.resolve();
 async function handle(line){
  let request;
  if(Buffer.byteLength(line)>65536)return send(error(null,-32600,'Request too large'));
  try{request=JSON.parse(line)}catch{return send(error(null,-32700,'Parse error'))}
  try{
   const tool=request?.method==='tools/call'?request.params:null;
   const fresh=tool?.name==='routelab_status'&&tool.arguments?.refresh===true;
   const telemetry=collect&&tool?await collect(fresh):undefined;
   const reply=await dispatch(request,telemetry);
   if(reply)send(reply);
  }catch{send(error(request?.id??null,-32603,'Local request failed'))}
 }
 return line=>tail=tail.then(()=>handle(line)).catch(()=>console.error('RouteLab transport error'));
}
if(require.main===module)main(process.argv.slice(2));
module.exports={session,queue};
