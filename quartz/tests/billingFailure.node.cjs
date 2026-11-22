const {test}=require('node:test');
const assert=require('node:assert/strict');
const {describe,getFailure}=require('../scripts/billingFailure');
test('identifies supported decline codes without returning arbitrary Stripe messages',()=>{
 assert.match(describe({decline_code:'insufficient_funds'}),/insufficient funds/);
 assert.match(describe({type:'card_error',message:'secret arbitrary text'}),/declined/);
 assert.equal(describe({code:'void_invoice',message:'secret'}),null);
});
test('prefers a payment intent error to charge history',async()=>{
 const stripe={charges:{list:()=>{throw Error('unexpected');}}};
 assert.match(await getFailure(stripe,{last_payment_error:{code:'expired_card'}}),/expired/);
});
test('finds a failed historical charge when voiding cleared the intent error',async()=>{
 const stripe={charges:{list:async()=>({data:[{status:'failed',failure_code:'card_declined',outcome:{reason:'insufficient_funds'}}]})}};
 assert.match(await getFailure(stripe,{id:'pi_test'}),/insufficient funds/);
});
test('does not call a void, missing charge or API error a decline',async()=>{
 for(const list of [async()=>({data:[]}),async()=>{throw Error('offline');},async()=>({data:[{status:'succeeded',failure_code:'card_declined'}]})]) assert.equal(await getFailure({charges:{list}},{id:'pi_test',cancellation_reason:'void_invoice'}),null);
});
