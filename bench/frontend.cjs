'use strict';
// Exercise the same event handlers as the offline dashboard with Node's built-in VM.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const R=require('../router.js'),B=require('../bridge.cjs');
const read=f=>fs.readFileSync(path.resolve(__dirname,'..',f),'utf8');
function page(snapshot,raw){
 const nodes=new Map();
 function element(id){
  if(!nodes.has(id))nodes.set(id,{
   id,dataset:{},options:[],style:{setProperty(){}},classList:{add(){},remove(){},toggle(){}},
   addEventListener(){},setAttribute(){},insertAdjacentHTML(){},showModal(){},close(){},
   click(){},scrollIntoView(){},firstElementChild:{},lastChild:{}
  });
  return nodes.get(id);
 }
 const document={documentElement:{},getElementById:element,querySelector:element,querySelectorAll:()=>[],addEventListener(){},createElement:element};
 element('routelab-state').textContent=JSON.stringify(snapshot?{ROUTELAB_ALMA:{state:snapshot}}:{});
 let blob;
 const ctx=vm.createContext({Router:R,document,Blob,URL:{createObjectURL(b){blob=b}},setTimeout(){},setInterval(){},clearTimeout(){},clearInterval(){},
  FormData:class{constructor(target){return target}},
  localStorage:{getItem(){return raw},setItem(k,v){raw=v}}});
 const run=code=>vm.runInContext(code,ctx);
 run(read('reason-catalog.js'));
 run(read('app.js'));
 return {run,element,saved:()=>JSON.parse(raw),exported:async()=>{
  element('export').onclick();
  return JSON.parse(await blob.text());
 }};
}
async function dashboard(){
 const p=page(),el=p.element;
 const texts=['余量偏低','能力 68 低于目标 70','高原与低地','预算偏低','按难度和角色初选，按剩余额度、成本和重置时间调整。'];
 p.run('document.labels='+JSON.stringify(texts)+'.map(data=>({data,parentElement:{closest(){return false}}}));'+
  'document.createTreeWalker=()=>{let i=0;return {nextNode:()=>document.labels[i++]}}');
 const labels=()=>Array.from(p.run('document.labels.map(n=>n.data)'));
 el('lang').onclick();
 assert.deepEqual(labels().slice(0,4),['Low quota','ability 68 below target 70',texts[2],'Low budget']);
 assert.equal(p.run("new RegExp('^'+escapeKey('a+b.c[0](x)')+'$').test('a+b.c[0](x)')"),true);
 assert.equal(p.run("new RegExp('^'+escapeKey('a+b.c[0](x)')+'$').test('aabXc0x')"),false);
 el('lang').onclick();assert.deepEqual(labels(),texts);
 const submit=tokens=>{
  p.run('editTask(0)');
  el('editor').onsubmit({preventDefault(){},target:new Map(Object.entries({text:'edited',level:'normal',role:'0',tokens}))});
 };
 for(const value of ['0','-1','4.6','Infinity','NaN','1000001',' ']){
  const previous=p.run('s.parts[0]');submit(value);
  assert.equal(p.run('s.parts[0]'),previous,value);
 }
 for(const n of ['1','1000000','']){submit(n);assert.equal(p.run('s.parts[0].tokens'),n?Number(n):null)}
 const before=p.saved(),input=R.init();
 const pricing={hit:0.125,miss:1.25,output:3.75},tiers={fast:'deepseek-flash'},rules={marginal:false};
 Object.assign(input.pools.ds,{pricing,tiers});input.rules=rules;input.mode='value';
 const load=async profile=>el('profile').onchange({target:{files:[{size:512,text:async()=>JSON.stringify(profile)}]}});
 for(const only of ['pricing','tiers','rules']){
  const one=R.profile(R.init());one.mode='value';
  if(only==='rules')one.rules=rules;else one.pools.ds[only]=input.pools.ds[only];
  await load(one);assert.match(el('alert').textContent,/仅本次.*导出/);
  assert.deepEqual(p.saved(),before);
 }
 await load(R.profile(input));
 p.run("R.applyPreset(s,'apiLow');render()");
 const meta=el('meta-ds').innerHTML;
 assert.match(meta,/阶梯费率.*0\.125.*1\.25.*3\.75/);assert.doesNotMatch(meta,/¥6 /);
 p.run("configure('ds')");assert.doesNotMatch(el('body').innerHTML,/name="rate"/);
 el('editor').onsubmit({preventDefault(){},target:new Map(Object.entries({budget:'35',cash:'5',enabled:'on',used:'0'}))});
 const exported=B.validate(await p.exported());
 assert.equal(exported.pools.ds.budget,3500);
 assert.deepEqual(exported.pools.ds.pricing,pricing);assert.deepEqual(exported.pools.ds.tiers,tiers);assert.deepEqual(exported.rules,rules);
 assert.deepEqual(p.saved(),before);
 input.pools.ollama={kind:'local',enabled:true,used:0};input.abilities.ollama=R.roles.map(()=>99);
 await load(R.profile(input));
 assert.match(el('pools').innerHTML,/data-local="ollama"/);
 p.run("s.parts=[{text:'private',role:0,level:'normal',after:[],privacy:'local_only'}];render()");
 const toggle=(local,checked)=>el('pools').onchange({target:{type:'checkbox',dataset:{local},checked}});
 toggle('ds',false);assert(p.run('s.pools.ds.enabled'));
 for(const on of [false,true]){
  toggle('ollama',on);assert.equal(el('local-ollama').checked,on);
  assert.equal(p.run('current.rows[0].id'),on?'ollama':'stop');
  assert.equal((await p.exported()).pools.ollama.enabled,on);
 }
 assert.deepEqual(p.saved(),before);
 await load(R.profile(R.init()));assert.doesNotMatch(el('alert').textContent,/仅本次/);
}
async function test(){
 await dashboard();
 const a=page(null,'{"version":3,"logs":[{}]}');
 a.run('s.parts[0].text="PRIVATE_PROJECT"; s.title="PRIVATE_TITLE"; execute()');
 const saved=a.saved();
 assert.equal(saved.tokens.length,7);
 const old=structuredClone(saved);
 for(const k of ['prefer','locked','tokens'])old[k]=old[k].slice(0,3);
 old.models.forEach(m=>m.scores=m.scores.slice(0,3));
 old.tokens[1]=17200;old.locked[1]=true;
 const migrated=page(null,JSON.stringify(old));
 assert.equal(migrated.run('s.tokens[1]'),17200);assert(migrated.run('s.locked[1]'));
 assert.equal(migrated.run('s.tokens[6]'),6000);assert.equal(migrated.run('s.abilities.agy.length'),7);
 assert.match(migrated.element('defaults').innerHTML,/文档与文案/);
 migrated.run("$('template').onchange({target:{value:'pro'}})");
 assert.equal(migrated.run('s.prefer.length'),7);
 assert(!/PRIVATE|logs|parts|telemetry|"used"/.test(JSON.stringify(saved)));
 for(const invalid of [{logs:'bad'},{logs:[]},{models:[null]},{tokens:[0,2,3]},{prefer:['fake','fake','fake']},{mode:['value']}])
  assert.equal(a.run('readPreferences('+JSON.stringify(JSON.stringify({...saved,...invalid}))+')'),null);
 a.run("R.addModel(s,'Example','api'); s.mode='quality';persist()");
 const reload=page(null,JSON.stringify(a.saved()));
 assert.equal(reload.run('s.mode'),'quality');assert.equal(reload.run('logs.length'),0);
 B.validate(await reload.exported());
 const data=R.init();
 data.telemetry={at:new Date().toISOString(),agents:[],codex:{state:'ok',models:[],windows:[],lifetimeTokens:15},
  agy:{state:'ok',models:[],windows:[]},ds:{state:'noKey',models:[]},alma:{usage:[],models:[]}};
 data.resourceNotes={codex:'ok',agy:'ok',ds:'unknown'};
 const plain=R.copy(data);delete plain.telemetry.alma;
 Object.assign(plain.telemetry.agy,{plan:'personal-window',account:'signed-in',hints:['核对目录']});
 const neutral=page(plain);
 assert.doesNotMatch(neutral.element('detected').innerHTML,/Alma/);
 assert.match(neutral.element('detected').innerHTML,/个人窗口.*已登录/);
 assert.match(neutral.element('detected').innerHTML,/核对目录/);
 assert.equal(neutral.element('used-ds').textContent,'未知');
 for(const enabled of [false,true]){
  const advanced=R.copy(plain);
  Object.assign(advanced.pools.ds,{enabled,pricing:{hit:1,miss:2,output:3}});
  assert.match(page(advanced).element('meta-ds').textContent,/阶梯费率/);
 }
 const grouped=R.copy(plain);
 grouped.pools.agyPartner={...grouped.pools.agy,used:0};
 grouped.abilities.agyPartner=R.roles.map(()=>91);
 grouped.verified={agyPartner:true,codex:false};
 grouped.pools.codex.enabled=false;
 const groups=page(grouped);
 assert.equal(groups.element('source-agyPartner').textContent,'采集快照');
 assert.equal(groups.element('used-agyPartner').textContent,'未知');
 assert.equal(groups.element('source-codex').textContent,'未核验');
 assert.equal(groups.element('amount-codex').textContent,'未知');
 const live=page(data);
 assert.match(live.element('detected').innerHTML,/仅 Alma/);
 assert.equal(live.run('reorder([{after:[]},{after:[1]}],0,1)[0].after[0]'),2);
 live.run("s.telemetry.codex.windows=[{reset:'2000-01-01T00:00:00Z'}];freshness()");
 assert.match(live.element('freshness').textContent,/秒后过期/);
 live.run("s.telemetry.at='2000-01-01T00:00:00Z';freshness()");
 assert.match(live.element('freshness').textContent,/过期/);
 live.element('pools').oninput({target:{type:'range',id:'range-codex',value:'52'}});
 assert.equal(live.element('source-codex').textContent,'已手动覆写');
 assert.equal(live.element('source-agy').textContent,'采集快照');
 assert.equal(live.run('s.telemetry.agy.state'),'ok');
 live.run("configure('codex')");
 const form=new Map(Object.entries({left:'43.17',minutes:'43.81',week:'70.2',weekMinutes:'321.3',month:'54.9',monthMinutes:'1001.7',used:'112.7',enabled:'on'}));
 live.element('editor').onsubmit({preventDefault(){},target:form});
 const profile=B.validate(await live.exported()),pool=profile.pools.codex;
 assert.equal(pool.left,43);assert.equal(pool.minutes,44);assert.equal(pool.month,55);
 assert.equal(live.run('s.pools.codex.used'),113);assert.equal(pool.used,0);
 form.set('left','Infinity');live.element('editor').onsubmit({preventDefault(){},target:form});
 assert.equal(live.run('s.pools.codex.left'),43);
 const ext=R.init();ext.roleIds=[...R.defaultRoles,'qa'];ext.roleLabels={qa:'回归检查'};
 ext.prefer.push('agy');ext.tokens.push(1000);ext.locked.push(false);
 for(const a of Object.values(ext.abilities))a.push(85);
 const qa=page(ext);qa.element('brief').value='test';
 qa.run('ask()');assert.match(qa.element('body').innerHTML,/回归检查/);
 const reply=JSON.stringify({tasks:[{role:'回归检查',level:'常规',text:'test',after:[]}]});
 qa.element('reply').value=reply;qa.element('reply').oninput();
 assert.match(qa.element('preview').innerHTML,/回归检查/);
 qa.element('editor').onsubmit({preventDefault(){},target:new Map([['reply',reply]])});
 assert.equal(qa.run('s.parts[0].role'),R.defaultRoles.length);
 const css=read('style.css');
 assert.doesNotMatch(css,/\.(?:roleIcon|mobileLabel|taskTools)\b/);
 assert.match(read('index.html'),/connect-src 'none'/);
 console.log('调度台 · 偏好白名单、单卡改写、整数、双语、分档计价、本地池和配置往返通过。');
}
test().catch(e=>{console.error(e);process.exitCode=1});
