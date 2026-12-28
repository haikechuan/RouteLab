'use strict';
const TELEMETRY_FRESH_MS=75000;
function quotaFreshness(at,windows=[],nowMs=Date.now()){
 const sampledAt=typeof at==='number'?at:Date.parse(at);
 if(!Number.isFinite(sampledAt))return {sampledAt:null,expiresAt:null,isStale:true};
 const resets=windows.filter(w=>w.reset!=null).map(w=>typeof w.reset==='number'?w.reset:Date.parse(w.reset));
 const expiresAt=Math.min(sampledAt+TELEMETRY_FRESH_MS,...resets.map(n=>Number.isFinite(n)?n:sampledAt));
 return {sampledAt,expiresAt,isStale:!Number.isFinite(nowMs)||nowMs<sampledAt||nowMs>=expiresAt};
}
module.exports={TELEMETRY_FRESH_MS,quotaFreshness};
