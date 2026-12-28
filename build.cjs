'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8').replaceAll('\r\n','\n');
const marker='<script id="routelab-state" type="application/json">';
function insert(page,placeholder,replacement){
 const i=page.indexOf(placeholder);
 if(i<0||page.indexOf(placeholder,i+placeholder.length)>=0)throw Error('Unexpected template: '+placeholder);
 return page.slice(0,i)+replacement+page.slice(i+placeholder.length);
}
function bundle(state={}){
 let page=insert(read('index.html'),'<link rel="stylesheet" href="style.css">','<style>\n'+read('style.css')+'\n</style>');
 const hashes=[];
 for(const name of ['reason-catalog.js','router.js','app.js']){
  const src='\n'+read(name)+'\n';
  if(/<\/script/i.test(src))throw Error('Unsafe script boundary in '+name);
  hashes.push("'sha256-"+createHash('sha256').update(src).digest('base64')+"'");
  page=insert(page,'<script src="'+name+'"></script>','<script>'+src+'</script>');
 }
 page=insert(page,"script-src 'self'","script-src "+hashes.join(' '));
 if(!page.includes("connect-src 'none'")||page.includes('<script src='))throw Error('Unexpected external dependency');
 const data=JSON.stringify(state).replaceAll('<','\\u003c').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
 return insert(page,marker+'{}</script>',marker+data+'</script>');
}
function build(found,view){
 const output=found||view?'本机调度台.html':'模型调度台.html';
 fs.writeFileSync(path.join(__dirname,output),bundle({ROUTELAB_ALMA:view,ROUTELAB_AGENTS:found}));
 console.log('已生成可独立打开的 '+output);
}
module.exports=Object.assign(build,{bundle,marker});
if(require.main===module){
 if(process.argv.length===2)build();
 else if(process.argv.length===3&&process.argv[2]==='--check'){
  if(fs.readFileSync(path.join(__dirname,'模型调度台.html'),'utf8')!==bundle()){
   console.error('单文件与源码不一致，请运行 node build.cjs。');process.exitCode=1;
  }else console.log('单文件与源码一致。');
 }else {console.error('node build.cjs [--check]');process.exitCode=2}
}
