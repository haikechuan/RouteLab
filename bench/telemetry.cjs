'use strict';
const assert=require('node:assert/strict'),R=require('../router.js'),T=require('../telemetry.cjs');
const frame=(mins,left)=>({usedPercent:100-left,windowDurationMins:mins,resetsAt:Math.floor(Date.now()/1000)+500});
const rateLimits={primary:frame(300,50),secondary:frame(10080,40)};
const agyData='Gemini Models\tWeekly Limit Remaining\t96%\t\nGemini Models\tFive Hour Limit Remaining\t100%\t\nClaude and GPT models\tWeekly Limit Remaining\t0%\t\nClaude and GPT models\tFive Hour Limit Remaining\t0%\t';
const snapshot=()=>({at:new Date().toISOString(),codex:T.codexResult({rateLimits}),agy:T.parseAgy(agyData),
 ds:{state:'noKey',models:[]},alma:{models:['deepseek-flash'],usage:[{model:'deepseek-flash',tokens:47}]}});
const use=(t,strict=false)=>{let s=R.init();R.applyPreset(s,'apiTiny');return T.apply(s,t,{profile:true,strict}).s};
{
 const now=Date.UTC(2030,6,12,10);
 const five={window:'5h',remaining_fraction:0.29},week={window:'weekly',remainingFraction:0.8699};
 const main={name:'Gemini Models',buckets:[five,week]};
 const other={name:'Claude and GPT models',buckets:[{...five,remaining_fraction:0},{...week,remainingFraction:1}]};
 const read=(groups,group='',extra={})=>T.parseAgyJson(JSON.stringify({groups,...extra}),group,now);
 const live=agy=>use({...snapshot(),agy:{...agy,models:['gemini-fast','claude-pro']}},true);
 const pair=read([other,main]);
 assert.equal(pair.state,'ok');assert.equal(pair.selectedGroup,main.name);
 assert.equal(pair.windows[0].reset,null);
 const pools=live(pair).pools;
 assert.equal(pools.agy.left,29);assert.equal(pools.agy.week,86);
 assert.equal(pools.agyPartner.left,0);assert.equal(pools.agyPartner.week,100);
 assert.deepEqual(pools.agy.models,['gemini-fast']);assert.deepEqual(pools.agyPartner.models,['claude-pro']);
 assert.equal(read([main,other],['absent',other.name]).windows[0].remaining,0);
 assert.equal(read([other]).selectedGroup,null);
 assert.equal(read([main],'missing').state,'partial');
 assert.equal(read([{...main,buckets:[five]},{...other,buckets:[week]}]).state,'partial');
 assert.equal(read([main,{...main,name:'Gemini Other'}]).selectedGroup,main.name);
 const dated=read([{...main,buckets:[{...five,resetTime:'2030-07-12T19:00:00+08:00'},
  {...week,reset_time:'2030-07-13T10:00:00.123456789Z'}]}]);
 assert.equal(dated.windows[0].reset,'2030-07-12T11:00:00.000Z');
 assert.equal(dated.windows[1].reset,'2030-07-13T10:00:00.123Z');
 for(const extra of [{tier:'Team'},{plan_type:'PAYG'},{response:'Workspace Team'}]){
  const limited=live(read([main,other],'',extra));
  assert.equal(limited.pools.agy.enabled,false);assert(!limited.pools.agyPartner);
 }
 const reject=agy=>{
  assert.equal(agy.state,'invalid');assert.deepEqual(agy.groupWindows,[]);
  const s=live(agy);assert.equal(s.pools.agy.enabled,false);assert(!s.pools.agyPartner);
 };
 for(const groups of [[],null,[null],[{...main,name:' '}],[{...main,name:'user@example.com'}],
  [main,{...main,name:'gemini  models'}],[main,{...other,disabled:true}],[{...main,buckets:[]}],
  [{...main,buckets:[five,five]}],[{...main,buckets:[five,week,week]}]])reject(read(groups));
 for(const fields of [{remaining_count:32},{remainingFraction:0.5,remaining_fraction:0.6},{...five,isDisabled:true},
  {...five,enabled:false},{...five,window:'monthly'},{...five,resetTime:'2030-07-12T12:00:00Z',reset_time:null},
  ...[-0.1,1.01,29,null,'0.29',false].map(remaining_fraction=>({remaining_fraction})),
  ...[0,null,'tomorrow','2030-02-30T10:00:00Z','2031-02-29T10:00:00Z','2030-07-12T09:00:00Z',
   '2030-07-12T10:00:00Z','2030-07-12T12:00:00'].map(reset_time=>({...five,reset_time}))]){
  reject(read([{...main,buckets:[{window:'5h',...fields},week]},other]));
 }
 reject(read([main],'',{enabled:false}));
 reject(read([main],'',{command:{name:'usage',data:{groups:[other]}},status:'SUCCESS',numTurns:0}));
}
const t=snapshot();assert.equal(t.agy.windows.length,2);
assert.equal(t.agy.windows[0].remaining,96);
assert.equal(T.parseAgy(agyData,'Claude and GPT models').windows[0].remaining,0);
assert.equal(T.parseAgy(agyData.replace('96%','96 calls')).state,'partial');
assert.equal(T.parseAgy(agyData.replace('96%','110%')).state,'partial');
assert.equal(T.codexResult({rateLimits,rateLimitsByLimitId:{foo:rateLimits}}).state,'unknown');
assert.equal(T.codexResult({rateLimits,ordinaryUsageAllowed:false}).state,'blocked');
assert.equal(T.codexResult({rateLimits:{primary:frame(60,97)}}).state,'partial');
assert.equal(T.balance({is_available:false}).state,'blocked');
assert.equal(T.balance({is_available:true,balance_infos:[{currency:'CNY',total_balance:'0.05999',granted_balance:'10'}]}).cents,5);
assert.equal(T.balance({is_available:true,balance_infos:[{currency:'USD',total_balance:'14'}]}).state,'currency');
assert.equal(T.balance({is_available:true,balance_infos:[{currency:'CNY',total_balance:'invalid'}]}).state,'unknown');
assert.equal(use(t).pools.ds.used,47);
assert.equal(use(t,true).pools.ds.enabled,false);
assert.equal(use(t).pools.ds.cash,5);
assert.equal(use({...t,ds:{state:'ok',cents:3,models:[]}}).pools.ds.cash,3);
assert.equal(use({...t,ds:{state:'ok',cents:83,models:[]}}).pools.ds.cash,5);
assert.equal(use({...t,ds:{state:'blocked',models:[]}}).pools.ds.enabled,false);
assert.equal(use({...t,at:new Date(0).toISOString()}).pools.agy.enabled,false);
const expired=snapshot(); expired.codex.windows[1].reset=new Date(0).toISOString();
assert.equal(use(expired).pools.codex.enabled,false);
const s=use(t),easy={role:'前端开发',level:'简单',text:'改字'};
const deps=R.parseAdvice(JSON.stringify({tasks:[easy,easy,easy,{...easy,why:'依赖前三项完成'}]}));
assert.deepEqual(deps.parts[3].after,[1,2,3]);
s.parts=deps.parts;s.pools.codex.enabled=false;s.pools.agy.enabled=false;s.pools.ds.cash=4;
const q=R.plan(s);assert.equal(q.paused,2);assert.match(q.rows[3].reason,/等待前序/);
assert.equal(R.run(s).cash,4);assert.equal(s.pools.ds.cash,0);
(async()=>{
 let calls=0,clock=Date.now();const get=T.collector(async()=>{calls++;return t},()=>clock);
 await Promise.all([get(),get(),get(true)]);assert.equal(calls,2);await get();assert.equal(calls,2);
 clock+=60001;await get();assert.equal(calls,3);await get(true);assert.equal(calls,4);
 console.log('归一化、额度组隔离、过期、未知、预算、前置依赖及并发缓存检查均通过。');
})().catch(err=>{console.error(err);process.exitCode=1});
{
 const ds=T.balance({is_available:true,balance_infos:[{currency:'CNY',total_balance:'1.10'},{currency:'USD',total_balance:'2.34'}]});
 assert.equal(ds.cents,110);assert.equal(ds.balances[1].cents,234);
 const agy={...T.parseAgy(agyData),models:['gemini-fast','claude-pro']};
 const host={...snapshot(),agy,ollama:{models:['offline']},lmstudio:{models:['studio']}};
 const live=use(host);
 assert.deepEqual(live.pools.agy.models,['gemini-fast']);
 assert.deepEqual(live.pools.agyPartner.models,['claude-pro']);
 assert.equal(live.pools.agyPartner.week,0);
 assert(live.verified.agyPartner);
 assert.equal(use(expired).verified.codex,false);
 for(const enabled of [true,false]){
  const config=R.init();
  config.pools.agy.enabled=enabled;
  config.pools.agyPartner={...config.pools.agy,enabled:!enabled};
  const checked=T.apply(config,host).s;
  for(const [id,on] of [['agy',enabled],['agyPartner',!enabled]]){
   assert.equal(checked.pools[id].enabled,on);
   assert.equal(checked.resourceNotes[id].includes('已手动停用'),!on);
  }
 }
 assert.equal(live.pools.ollama.kind,'local');
 assert.equal(live.abilities.lmstudio.length,live.prefer.length);
 for(const plan of ['team','payg']){
  const s=use({...host,agy:{...agy,plan}});
  assert.equal(s.pools.agy.enabled,false);assert(!s.pools.agyPartner);
 }
}
