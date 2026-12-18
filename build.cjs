// Create one portable HTML file from the local source. Run with Node.js.
const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, name),'utf8');
function bundle(){
let page=read('index.html').replace('<link rel="stylesheet" href="style.css">',()=>'<style>\n'+read('style.css')+'\n</style>');
for (const name of ['router.js','app.js']) {
  page=page.replace('<script src="'+name+'"></script>',()=>'<script>\n'+read(name)+'\n</script>');
}
if(page.includes('<script src=')||page.includes('rel="stylesheet"')) throw new Error('Unexpected dependency');
return page;
}
function build(found,view){
let page=bundle();
if(view)page=page.replace('<script>',()=>'<script>globalThis.ROUTELAB_ALMA='+JSON.stringify(view).replaceAll('<','\\u003c')+';');
const output=found||view?'本机调度台.html':'模型调度台.html';
if(found)page=page.replace('<script>',()=>'<script>globalThis.ROUTELAB_AGENTS='+JSON.stringify(found).replaceAll('<','\\u003c')+';');
fs.writeFileSync(path.join(__dirname,output),page);
console.log('已生成可独立打开的 '+output);
}
module.exports=build;
module.exports.bundle=bundle;
if(require.main===module)build();
