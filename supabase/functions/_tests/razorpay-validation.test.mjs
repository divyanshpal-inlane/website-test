import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertGatewayKey, bookingCharge, verifyCapturedPayment } from '../_shared/razorpayValidation.ts';

test('gateway test and live keys cannot be interchanged', () => {
  assert.doesNotThrow(() => assertGatewayKey('gateway_test', 'rzp_test_example'));
  assert.doesNotThrow(() => assertGatewayKey('live', 'rzp_live_example'));
  assert.throws(() => assertGatewayKey('gateway_test', 'rzp_live_example'));
  assert.throws(() => assertGatewayKey('live', 'rzp_test_example'));
  assert.throws(() => assertGatewayKey('unknown', 'rzp_live_example'));
});
test('booking quote includes add-ons and charges the selected installment', () => {
  const b = {total_amount:10500,installment_mode:'full',installment1_amount:5250,installment2_amount:5250};
  assert.equal(bookingCharge(b),10500);
  assert.equal(bookingCharge({...b,installment_mode:'first_half'}),5250);
  assert.throws(() => bookingCharge({...b,installment_mode:'first_half',installment1_amount:1000}));
  assert.throws(() => bookingCharge({...b,total_amount:0}));
});
const args = {orderId:'order_1',paymentId:'pay_1',amount:5250,keyId:'rzp_test_example',secret:'test-only'};
const order = {id:'order_1',amount:525000,currency:'INR',status:'paid'};
const payment = {id:'pay_1',order_id:'order_1',amount:525000,currency:'INR',status:'captured'};
const mock = (o=order,p=payment) => async url => new Response(JSON.stringify(url.includes('/orders/')?o:p));
test('matching captured payment is accepted',async()=>{
  await verifyCapturedPayment({...args,fetchFn:mock()});
});
for (const [label,changed] of Object.entries({authorized:{status:'authorized'},wrongOrder:{order_id:'order_2'},wrongPayment:{id:'pay_2'},underpaid:{amount:100000},wrongCurrency:{currency:'USD'}})) {
  test(`rejects ${label}`,async()=>{
    await assert.rejects(verifyCapturedPayment({...args,fetchFn:mock(order,{...payment,...changed})}),e=>e.code==='payment_verification_failed');
  });
}
test('unpaid or mismatched gateway order is rejected',async()=>{
  for(const changed of [{status:'attempted'},{amount:100000},{id:'order_2'},{currency:'USD'}]) {
    await assert.rejects(verifyCapturedPayment({...args,fetchFn:mock({...order,...changed})}));
  }
});
test('gateway timeout, non-200, and malformed JSON never confirm payment',async()=>{
  for(const fetchFn of [async()=>{throw new Error('timeout')},async()=>new Response('{}',{status:503}),async()=>new Response('invalid')]) {
    await assert.rejects(verifyCapturedPayment({...args,fetchFn}),e=>e.code==='payment_verification_unavailable');
  }
});
