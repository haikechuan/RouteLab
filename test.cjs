const assert=require('node:assert/strict');
const R=require('./router.js');
const {ids,init,applyPreset,plan,copy,run}=R;
const picks=s=>plan(s).rows.map(x=>x.id);
const check=(s,want)=>assert.deepEqual(picks(s),want);
const expected={
 daily:['agy','codex','ds'],codexLow:['agy','agy','ds'],agyLow:['codex','codex','ds'],
 apiLow:['agy','codex','codex'],expiry:Array(3).fill('agy'),
 tight:['agy','codex','ds'],
 both:Array(3).fill('ds'),zero:Array(3).fill('stop')
};
for(const [key,want] of Object.entries(expected)){
 const s=init();applyPreset(s,key);const before=copy(s);
 check(s,want);assert.deepEqual(s,before);
 const d=run(s);
 assert.deepEqual(s.prefer,before.prefer);
 assert.equal(before.pools.ds.cash-s.pools.ds.cash,d.cash);
 if(key==='both')assert.equal(d.cash,27);
 if(key==='zero')assert.deepEqual(s,before);
}
for(const f of ids)for(const b of ids)for(const c of ids){
 const s=init();s.prefer.splice(0,3,f,b,c);check(s,[f,b,c]);
}
{
 const s=init();applyPreset(s,'tight');
 s.mode='quality';check(s,['agy','codex','codex']);
 s.mode='value';check(s,['ds','ds','ds']);
}
for(const left of ids) {
 const s=init();for(const k of ids)s.pools[k].enabled=k===left;
 check(s,Array(3).fill(left));
 s.pools[left].enabled=false;check(s,Array(3).fill('stop'));
}
{
 const s=init();applyPreset(s,'codexLow');s.locked[1]=true;
 check(s,['agy','stop','ds']);s.locked[1]=false;s.auto=false;
 check(s,['agy','stop','ds']);
}
{
 const s=init();s.prefer.fill('ds');s.auto=false;s.pools.ds.cash=15;
 check(s,['ds','stop','ds']);assert.equal(run(s).cash,15);assert.equal(s.pools.ds.cash,0);
 check(s,Array(3).fill('stop'));
}
{
 const s=init();s.pools.agy.enabled=false;s.pools.ds.enabled=false;
 s.pools.codex.left=20;s.locked[1]=true;
 const a=run(s);assert.equal(a.rows[1].id,'codex');assert.equal(s.pools.codex.left,5);
 assert.equal(a.paused,1);
}
{
 const s=init();applyPreset(s,'expiry');s.pools.agy.week=5;
 assert(!picks(s).includes('agy'));s.pools.agy.week=100;s.abilities.agy[0]=0;
 assert.notEqual(picks(s)[0],'agy');
}
{
 const s=init();s.mode='quality';check(s,['agy','codex','codex']);
 s.abilities.ds[0]=100;s.abilities.agy[0]=80;assert.equal(picks(s)[0],'ds');
 s.mode='value';s.pools.ds.rate=80;assert.notEqual(picks(s)[0],'ds');
}
let seed=73;
const rand=n=>{seed=seed*16807%2147483647;return seed%n};
for(let step=0;step<3000;step++){
 const s=init();
 s.mode=Object.keys(R.policies)[rand(3)];s.auto=rand(3)>0;
 s.locked=s.locked.map(()=>!rand(4));s.prefer=s.prefer.map(()=>ids[rand(3)]);
 s.tokens=s.tokens.map(()=>(rand(50)+1)*1000);
 for(const id of ids){
  const p=s.pools[id];p.enabled=!!rand(4);
  if(id==='ds'){p.cash=rand(60);p.rate=(1+rand(3000))/100}
  else {p.left=rand(101);p.week=rand(101);p.minutes=1+rand(300);p.weekMinutes=1+rand(10080);p.monthly=!!rand(2);p.month=rand(101);p.monthMinutes=1+rand(43200)}
 }
 const before=copy(s),a=plan(s);assert.deepEqual(s,before);assert.deepEqual(run(s),a);
 for(const {id,role:r} of a.rows){
  if(id==='stop')continue;
  assert(before.pools[id].enabled);assert(!a.quotes[r][id].block);
  if(!s.auto||s.locked[r])assert.equal(id,s.prefer[r]);
 }
 assert(s.pools.ds.cash>=0);assert.equal(s.pools.ds.cash+a.cash,before.pools.ds.cash);
 for(const id of ids){
  assert.equal(s.pools[id].used-before.pools[id].used,a.allocation[id].tokens);
  if(id!=='ds'&&a.allocation[id].tokens){
   assert(s.pools[id].left>=5);assert(s.pools[id].week>=2);if(s.pools[id].monthly)assert(s.pools[id].month>=2);
   assert.equal(before.pools[id].left-s.pools[id].left,a.allocation[id].left);
  }
 }
}

function example(key,scene='daily'){
 const s=init();R.setProject(s,R.examples[key][1]);applyPreset(s,scene);return s;
}
{
 assert(!picks(example('simple','apiLow')).includes('ds'));
 const s=example('simple','apiTiny');
 check(s,['ds','ds','ds']);assert.equal(plan(s).cash,5);
 assert.equal(run(s).cash,5);assert.equal(s.pools.ds.cash,0);
 check(s,['agy','codex','codex']);applyPreset(s,'apiZero');assert(!picks(s).includes('ds'));
 s.pools.ds.cash=1;assert.equal(picks(s).filter(id=>id==='ds').length,1);
 s.pools.ds.cash=500;s.pools.ds.rate=500;assert(!picks(s).includes('ds'));
}
{
 const s=example('mixed');check(s,['ds','codex','agy']);
 assert.deepEqual(s.parts.map(x=>x.role),[0,1,5]);
 assert.deepEqual(plan(s).rows.map(x=>x.level),['easy','hard','normal']);
 const [fixed,adaptive]=R.compare(s);
 assert(fixed.subscriptionTokens>adaptive.subscriptionTokens);
 s.projectLevel='hard';check(s,['agy','codex','agy']);
 s.parts[0].level='easy';check(s,['ds','codex','agy']);
 applyPreset(s,'both');assert.equal(plan(s).review,2);
 R.setProject(s,'修改前端颜色；前端性能优化');assert.equal(s.parts.length,2);
 applyPreset(s,'daily');check(s,['ds','agy']);
 R.setProject(s,'做一个购物网站');assert.equal(s.parts.length,3);
 assert.throws(()=>R.setProject(s,'1;2;3;4;5;6;7'));assert.equal(s.parts.length,3);
 assert.throws(()=>R.setProject(s,'  '));
 const tiny=example('math');check(tiny,['ds']);assert.equal(plan(tiny).tokens,500);
 assert.equal(R.detect('简单地改一下支付权限').level,'hard');
 check(example('hard'),['agy','codex','codex']);
 assert.equal(plan(example('hard','both')).review,2);
}
{
 const s=example('simple','monthEnd');check(s,Array(3).fill('codex'));
 const p=s.pools.codex,cash=s.pools.ds.cash;
 run(s);assert.equal(p.month,71);
 p.month=0;assert(!picks(s).includes('codex'));R.advance(s,359);assert.equal(p.month,0);
 assert(R.advance(s,1).some(t=>t.includes('月额度')));assert.equal(p.month,100);
 assert.equal(p.week,67);assert.equal(s.pools.ds.cash,cash);check(s,Array(3).fill('ds'));
 p.week=0;p.weekMinutes=5;R.advance(s,5);assert.equal(p.week,100);
 assert.throws(()=>R.advance(s,-1));
}
{
 const s=example('simple');const id=R.addModel(s,'本地测试','subscription');
 assert.equal(s.abilities[id][1],85);s.prefer[1]=id;s.locked[1]=true;
 assert.equal(picks(s)[1],id);assert.throws(()=>R.removeModel(s,id));
 s.prefer[1]='codex';R.removeModel(s,id);assert.equal(R.all(s).length,3);
 assert.throws(()=>R.addModel(s,'Codex','api'));
 R.fit(s,['agy']);check(s,['agy','stop','agy']);
 s.locked[1]=false;R.fit(s,['agy']);check(s,Array(3).fill('agy'));assert.deepEqual(s.prefer,Array(R.roles.length).fill('agy'));
 R.fit(s,[]);check(s,Array(3).fill('stop'));R.fit(s,['codex','agy']);
 assert.deepEqual(s.prefer,R.templates.pro[1]);assert.equal(s.pools.ds.enabled,false);
 R.fit(s,['qoder']);check(s,Array(3).fill('extra1'));
}
{
 const s=init(),data={tasks:[{text:'改字',role:'通用编码',level:'简单',model:'codex'},{text:'同步库存',role:'后端开发',level:'复杂',after:[1]}],cash:0};
 Object.assign(s,R.parseAdvice(JSON.stringify(data)));check(s,['ds','codex']);
 assert.equal(s.parts[0].model,undefined);assert.equal(s.pools.ds.cash,3280);
 s.pools.ds.cash=0;s.locked[2]=true;check(s,['stop','stop']);
 assert.match(plan(s).rows[1].reason,/前序/);
 data.tasks[1].after=[2];assert.throws(()=>R.parseAdvice(JSON.stringify(data)));
 data.tasks[0].role='不存在';assert.throws(()=>R.parseAdvice(JSON.stringify(data)));
}
const B=require('./bridge.cjs');
{
 const s=init();R.addModel(s,'其他 API','api');
 const v=R.profile(s);assert.deepEqual(B.validate(v),v);
 assert.equal(v.parts,undefined);assert.equal(v.brief,undefined);
 v.pools.codex.week=-1;assert.throws(()=>B.validate(v));
 assert.deepEqual(B.discover([]),[]);
 assert.equal(B.advise({parts:s.parts},{found:[]}).paused,3);
}
{
 const call=require('./mcp.cjs').session({demo:true});
 const rpc=(method,params)=>call({jsonrpc:'2.0',id:1,method,params});
 assert(rpc('tools/list').error);assert.equal(rpc('initialize',{protocolVersion:'2025-06-18'}).result.protocolVersion,'2025-06-18');
 assert.equal(rpc('tools/list').result.tools.length,2);
 const ask=(name,args)=>rpc('tools/call',{name,arguments:args}).result;
 const arg={tasks:[{text:'1+1',level:'简单',role:'通用编码'}]};
 assert(ask('routelab_plan',{...arg,budget:500}).isError);
 assert(ask('routelab_plan',{tasks:[{...arg.tasks[0],agent:'codex'}]}).isError);
 const result=JSON.parse(ask('routelab_plan',arg).content[0].text);
 assert.equal(result.items[0].assigned,'DeepSeek');assert.equal(result.items[0].tokens,500);
 assert.deepEqual(JSON.parse(ask('routelab_replan',{planId:result.planId}).content[0].text),result);
 assert(ask('routelab_replan',{planId:'bad'}).isError);
}
console.log('11 个场景、分项难度、依赖、临期、配置、MCP、27 种偏好和 3,000 组随机不变量全部通过。');
