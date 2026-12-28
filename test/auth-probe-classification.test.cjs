'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const T=require('../telemetry.cjs'),{evaluatePoolEligibility:check}=require('../pool-status.cjs');
test('operator declarations never verify credentials or manufacture HTTP failures',async t=>{
 const read=fs.readFileSync;
 t.mock.method(fs,'readFileSync',(file,...args)=>{assert.doesNotMatch(String(file),/auth\.json|\.minimax|credentials/i);return read(file,...args)});
 const help=async(_,args)=>({ok:true,out:args[0]==='--version'?'0.9.2':'--input --output-format --mode --no-ptc --max-steps --output-schema --effort --model'});
 for(const confirmed of [false,true]){
  const result=await T.readMcode('fake',help,confirmed?{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'}:{});
  assert.equal(result.loginState,confirmed?'operator_confirmed':'unverified');
  const row=check({poolId:'mcode',telemetry:{at:new Date().toISOString(),mcode:result},pool:{enabled:true,models:result.models}});
  assert.doesNotMatch(row.message,/401/);
  if(!confirmed)assert.match(row.message,/ROUTELAB_MCODE_LOGIN_CONFIRMED/);
 }
});
test('login prompt, HTTP response, ABI, launch failure and timeout stay distinct',async()=>{
 for(const [text,kind] of [['login required','login_required'],['HTTP 401','auth_http_error'],['HTTP/2 403','auth_http_error'],
  ['NODE_MODULE_VERSION 133','native_module_mismatch'],['ERR_DLOPEN_FAILED','native_module_mismatch'],['timed out','probe_timeout']]){
  const result=await T.readDsh('fake',async()=>({ok:false,out:text+' DO_NOT_RETAIN'}),{});
  assert.equal(result.runtimeError??result.loginState,kind);
  assert(!JSON.stringify(result).includes('DO_NOT_RETAIN'));
  if(kind==='auth_http_error')assert([401,403].includes(result.httpStatus));else assert(!result.httpStatus);
 }
 assert.equal(T.probeDetails({state:'launch'}).runtimeError,'launch_failed');
 assert.equal(T.probeDetails({state:'ok'}).loginState,'signed_in');
});
test('successful CLI help text mentioning login or sign in never triggers login_required',async()=>{
 const mcodeHelp='Usage: mcode\nCommands:\n  login [options]  Sign in to use MiniMax Code Agent features\n  logout [options]  Sign out\n';
 const mcodeExec='--input --output-format --mode --no-ptc --max-steps --output-schema --effort --model';
 const mcodeStub=async(_,args)=>({
  ok:true,error:null,auth:false,httpStatus:null,
  out:args[0]==='--version'?'0.9.2':args[0]==='--help'?mcodeHelp:mcodeExec,
  help:args[0]==='--help'?mcodeHelp:args[0]==='exec'?mcodeExec:''
 });
 const mcodeUnconfirmed=await T.readMcode('fake',mcodeStub,{});
 assert.equal(mcodeUnconfirmed.loginState,'unverified');
 assert.equal(mcodeUnconfirmed.cliReady,true);
 assert(mcodeUnconfirmed.models.includes('MiniMax-M3.1-Flash')&&mcodeUnconfirmed.models.includes('MiniMax-M4'));
 const mcodeConfirmed=await T.readMcode('fake',mcodeStub,{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'});
 assert.equal(mcodeConfirmed.loginState,'operator_confirmed');
 assert.equal(mcodeConfirmed.state,'ok');
 assert.equal(mcodeConfirmed.cliReady,true);
 assert(mcodeConfirmed.models.includes('MiniMax-M3.1-Flash')&&mcodeConfirmed.models.includes('MiniMax-M4'));
 const dshStub=async(_,args)=>({
  ok:true,error:null,auth:false,httpStatus:null,
  out:args[0]==='--version'?'0.3.0-rc.4':args[0]==='--help'?'login  Sign in\n':'--profile headless --json --patch',
  help:args[0]==='--help'?'login  Sign in\n':'--profile headless --json --patch'
 });
 const dshUnconfirmed=await T.readDsh('fake',dshStub,{});
 assert.equal(dshUnconfirmed.loginState,'unverified');
 assert.equal(dshUnconfirmed.cliReady,true);
 const explicitAuth=await T.readMcode('fake',async(_,args)=>({
  ok:true,error:null,auth:args[0]==='--help',httpStatus:null,
  out:args[0]==='--version'?'0.9.2':args[0]==='--help'?'login required':mcodeExec,
  help:args[0]==='exec'?mcodeExec:''
 }),{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'});
 assert.equal(explicitAuth.loginState,'login_required');
 assert.equal(explicitAuth.state,'login');
});
