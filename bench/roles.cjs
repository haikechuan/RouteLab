'use strict';
// Pure configuration, MCP and telemetry fixtures. No provider access.
const assert=require('node:assert/strict');
const R=require('../router.js'),B=require('../bridge.cjs'),A=require('../adapters.cjs');
const ids=['frontend','backend','coding','architecture','review','testing','docs'];
const labels=['前端与交互','后端与数据','通用编码','架构与方案','审查与红队','测试与排错','文档与文案'];
const tokens=[10000,20000,15000,18000,14000,12000,6000];
const base=R.init();
assert.deepEqual(R.defaultRoles,ids);assert.deepEqual(R.roles,labels);assert.deepEqual(base.tokens,tokens);
assert.equal(R.cap,6);
for(const [,preferred] of Object.values(R.templates)){
 assert.equal(preferred.length,7);assert(preferred.every(id=>base.pools[id]));
}
for(const id of R.ids)assert.deepEqual(base.abilities[id],A.get(id).abilities);
const examples=[
 ['修改页面按钮文案','移动端交互','Web UI 组件'],
 ['开发后端接口','数据库并发事务','数据工程'],
 ['实现独立模块','CI/CD 运维脚本','算法工具'],
 ['系统架构设计','系统方案','技术选型','需求提案','方案收敛定稿','system design'],
 ['审查后端接口','逻辑边界红队','工程落地审校','反手搓核查','成熟方案核查','安全审计','Diff 质量验收'],
 ['订单单元测试','接口回归用例','边界验证','排查登录 Bug','debug database'],
 ['README','编写 PRD','补充接口文档','翻译系统架构文档','总结非代码报告']
];
for(const [i,items] of examples.entries()){
 for(const text of items){
  const parts=R.split(text);
  assert.equal(parts.length,1,text);assert.equal(parts[0].role,i,text);
 }
 const t=R.describe({...base,parts:[{role:i,level:'normal',text:items[0]}]})[0];
 assert.equal(t.n,tokens[i]);
}
const old=R.profile(base);
for(const k of ['tokens','locked','prefer'])old[k]=old[k].slice(0,3);
for(const id of R.ids)old.abilities[id].length=3;
old.tokens[0]=9000;old.locked[1]=true;old.prefer[1]='agy';old.abilities.ds[2]=0;
const before=structuredClone(old),v1=R.validateProfile(old);
assert.deepEqual(old,before);
for(const k of ['tokens','locked','prefer'])assert.deepEqual(v1[k],[...old[k],...base[k].slice(3)]);
for(const id of R.ids)assert.deepEqual(v1.abilities[id],[...old.abilities[id],...base.abilities[id].slice(3)]);
assert.deepEqual(R.profile(R.validateProfile(R.profile(v1))),R.profile(v1));
assert.throws(()=>R.validateProfile({...old,tokens:tokens.slice(0,4)}));
const invalid=structuredClone(old);invalid.abilities.agy[0]=null;assert.throws(()=>R.validateProfile(invalid));

const v2=R.profile({...old,roleIds:ids.slice(0,3),roleLabels:{frontend:'前端开发',backend:'后端开发'}});
const migrated=R.validateProfile(v2);
assert.deepEqual(migrated.roleIds,ids);assert.deepEqual(R.roleNames(migrated),labels);
for(const k of ['tokens','locked','prefer','abilities'])assert.deepEqual(migrated[k],v1[k]);
const extra={...v2.roles.coding,label:'部署值班',tokens:4321,locked:true};
v2.roles.ops=extra;
v2.roles.review={...extra,label:'安全复核',tokens:13579};
const custom=R.validateProfile(v2);
assert.deepEqual(custom.roleIds,[...ids,'ops']);
assert.equal(custom.tokens[4],13579);assert.equal(custom.tokens[7],4321);
assert.equal(custom.locked[7],true);assert.deepEqual(R.profile(custom).roles.ops,extra);

const dispatch=require('../mcp.cjs').session({demo:true});
const rpc=(method,params={})=>dispatch({jsonrpc:'2.0',id:1,method,params}).result;
rpc('initialize',{protocolVersion:'2025-11-25'});
const tool=rpc('tools/list').tools.find(t=>t.name==='routelab_plan');
assert.deepEqual(tool.inputSchema.properties.tasks.items.properties.role.enum,labels);
const plan=role=>rpc('tools/call',{name:'routelab_plan',arguments:{tasks:[{text:'sample',role,level:'常规',after:[]}]}}).structuredContent.items[0];
for(const [i,label] of labels.entries()){
 const item=plan(label);assert.equal(item.roleId,ids[i]);assert.equal(item.tokens,tokens[i]);
}
assert.equal(plan('前端开发').role,labels[0]);assert.equal(plan('后端开发').role,labels[1]);

const parts=R.split('翻译接口文档');
const doc=B.advise({parts},{demo:true}).items[0];
assert.equal(doc.routing.pool,'ds');assert.equal(doc.routing.tier,'fast');assert(doc.tokens<6000);
const sub={state:'ok',models:['gpt-mini'],windows:[300,10080].map(minutes=>({minutes,remaining:80}))};
const telemetry={at:new Date().toISOString(),codex:sub,agy:{state:'missing',windows:[],models:[]},
 ds:{state:'noKey',models:[]},dsh:{state:'ok',loginState:'operator_confirmed',cliReady:true,
 capabilities:{structured:true},models:['deepseek-flash','deepseek-v4-pro']}};
const live=()=>B.advise({parts},{telemetry,strict:true}).items[0];
assert.equal(live().routing.pool,'dsh');assert.equal(live().routing.effort,'off');
telemetry.dsh.loginState='unverified';assert.equal(live().routing.pool,'codex');
parts[0].level='hard';assert.equal(live().routing.tier,'deep');
assert.equal(R.detect('审查系统架构中的并发事务').level,'hard');
console.log('七角色 · 关键词、默认值、v1/v2 迁移、旧别名、扩展角色、MCP 与文档轻档回退通过。');
