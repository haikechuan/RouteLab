'use strict';
// Invented counts for the two-proposal, four-review regression. No live receipts.
function sample(role,slot,pool,baselineEst,input,output){
 return Object.freeze({phase:role==='proposal'?'proposals':'plan_review',slot,pool,
  adapterId:'dsh',role,effort:'low',baselineEst,input,output,total:input+output});
}
module.exports=Object.freeze([
 sample('proposal',1,'dsh',18000,3000,17000),
 sample('proposal',2,'dsh2',18000,3000,37000),
 sample('review',1,'dsh',15000,3000,5000),
 sample('review',2,'dsh2',15000,3000,13000),
 sample('review',1,'dsh2',16000,4000,20000),
 sample('review',2,'dsh',16000,4000,8000)
]);
