'use strict';
// Release layout: install.cjs, files.json and a portable RouteLab/ directory.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createInterface}=require('node:readline/promises');
const source=path.join(__dirname,'RouteLab');
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function install(parent){
 if(!path.isAbsolute(parent)||!fs.statSync(parent).isDirectory())throw Error('请选择一个已存在的绝对目录。');
 const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'files.json'),'utf8'));
 const {version,files}=manifest;
 if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('版本号无效。');
 for(const name of ['package.json','runtime/node.exe','runtime/LICENSE','启动RouteLab.cmd','local-server.cjs']){
  if(!Object.hasOwn(files,name))throw Error('清单缺少 '+name);
 }
 const dest=path.join(fs.realpathSync(parent),'RouteLab-'+version);
 if(fs.existsSync(dest))throw Error('目录已存在，未覆盖任何文件。请另选位置。\n'+dest);
 // Verify the shipped files before creating the installation. Never copy user files.
 for(const [name,expected] of Object.entries(files)){
  const file=path.resolve(source,name);
  if(!file.startsWith(source+path.sep)||!fs.lstatSync(file).isFile()||hash(file)!==expected)
   throw Error('文件校验失败，请重新解压完整包。 '+name);
 }
 fs.mkdirSync(dest);
 for(const [name,expected] of Object.entries(files)){
  const target=path.resolve(dest,name);
  if(!target.startsWith(dest+path.sep))throw Error('路径无效。');
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.copyFileSync(path.resolve(source,name),target,fs.constants.COPYFILE_EXCL);
  if(hash(target)!==expected)throw Error('写入校验失败。 '+name);
 }
 return dest;
}
async function main(){
 let parent=process.argv[2];
 if(!parent){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
   console.log('RouteLab 将在所选目录下新建版本文件夹。不会覆盖旧版本或更改系统设置。');
   parent=(await rl.question('输入已有目录的完整路径，直接回车取消 > ')).trim().replace(/^"(.*)"$/,'$1');
  }finally{rl.close()}
 }
 if(!parent)return;
 const dest=install(parent);
 console.log('安装完成。请双击以下文件启动实验台。\n'+path.join(dest,'启动RouteLab.cmd'));
 console.log('如需连接 MCP 宿主，请在安装目录运行 runtime\\node.exe cli.cjs --config --gateway');
}
main().catch(err=>{console.error('安装失败。'+err.message);process.exitCode=1});
