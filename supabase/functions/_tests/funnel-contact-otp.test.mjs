import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertVerifiedFunnelContact, assertVerifiedFunnelContacts, contactOtpEnabled, handleFunnelContactOtp, normalizeOtpContact, otpDeliveryFailureKind, sendAndCloseOtpMail } from '../_shared/funnelContactOtp.ts';

const session = '11111111-1111-4111-8111-111111111111';
const otherSession = '22222222-2222-4222-8222-222222222222';
const phone = '9876543210', email = 'test@example.com';
const contact = (action, channel, destination, fields = {}) => ({action,channel,destination,client_session_id:session,...fields});

function setup() {
  const records = [], sends = [];
  let denySends = false;
  let providerError = false;
  const client = {
    async rpc(name, args) {
      const find = row => row.session_id === args.p_session && row.channel === args.p_channel;
      if (name === 'issue_funnel_contact_otp_with_ttl') {
        if (denySends) return {data:false};
        const row = {session_id:args.p_session,channel:args.p_channel,challenge_id:args.p_challenge,destination_hash:args.p_destination_hash,code_hash:args.p_code_hash,attempts:0};
        const index=records.findIndex(find);
        if(index<0) records.push(row); else records[index]=row;
        return {data:true};
      }
      assert.equal(name,'verify_funnel_contact_otp');
      const row = records.find(r => find(r) && r.challenge_id === args.p_challenge && r.destination_hash === args.p_destination_hash);
      if (!row || row.attempts >= 5 || !row.code_hash) return {data:false};
      row.attempts++;
      if (row.code_hash !== args.p_code_hash) return {data:false};
      row.verified_until = new Date(Date.now()+10000).toISOString();
      row.code_hash = null;
      return {data:true};
    },
    from(name) {
      assert.equal(name,'funnel_contact_otp');
      return {
        select() { return { eq: async (key,value) => ({ data: records.filter(row => row[key]===value) }) }; },
        update(values) { return { eq: async (key,value) => { for (const row of records) if (row[key]===value) Object.assign(row,values); } }; },
      };
    },
  };
  const env = name => name === 'FUNNEL_OTP_HMAC_SECRET' ? 'a'.repeat(48) : undefined;
  const deps = { client, env, ip:'192.0.2.1', async send(channel,destination,code) {
    sends.push({channel,destination,code});
    if (providerError) throw new Error('Provider failed');
  } };
  return { client, env, records, sends, handle:(body)=>handleFunnelContactOtp(body,deps), rateLimit:()=>{denySends=true;}, failDelivery:()=>{providerError=true;} };
}

test('normalizes the phone and email and leaves the feature opt-in', () => {
  assert.equal(normalizeOtpContact('phone','+91 98765-43210'),phone);
  assert.equal(normalizeOtpContact('phone','1234567890'),null);
  assert.equal(normalizeOtpContact('email',' Test@Example.COM '),email);
  assert.equal(normalizeOtpContact('email','test@example.com\nBcc: bad@example.com'),null);
  assert.equal(contactOtpEnabled({ contact_otp_enabled: true }),true);
  assert.equal(contactOtpEnabled({ contact_otp_enabled: 'true' }),false);
  const pilot = 'https://preview.example.invalid';
  assert.equal(contactOtpEnabled({}, pilot, pilot),true);
  assert.equal(contactOtpEnabled({}, 'https://preview.example.invalid.attacker.invalid', pilot),false);
  assert.equal(contactOtpEnabled({}, null, pilot),false);
});

test('requires independent OTPs for the exact contacts and the original browser session', async () => {
  const w = setup();
  const p = await w.handle(contact('send','phone',phone));
  await assert.rejects(w.handle(contact('send','email',email)),{code:'phone_otp_required'});
  assert.equal(p.expiresIn,300);
  assert.match(w.sends[0].code,/^\d{6}$/);
  assert.equal('code' in p,false);
  assert.ok(w.records.every(r=>r.code_hash.length === 64 && !('destination' in r)));
  const wrongCode = w.sends[0].code === '000000' ? '000001' : '000000';
  await assert.rejects(w.handle(contact('verify','phone',phone,{challengeId:p.challengeId,code:wrongCode})),{code:'otp_invalid'});
  await assert.rejects(w.handle(contact('verify','phone',phone,{challengeId:p.challengeId,code:w.sends[0].code,client_session_id:otherSession})),{code:'otp_invalid'});
  await w.handle(contact('verify','phone',`+91 ${phone}`,{challengeId:p.challengeId,code:w.sends[0].code}));
  await assert.doesNotReject(assertVerifiedFunnelContact(w.client,w.env,session,"phone",phone));
  await assert.rejects(assertVerifiedFunnelContacts(w.client,w.env,session,phone,email),{code:'email_otp_required'});
  const e = await w.handle(contact('send','email',email));
  assert.match(w.sends[1].code,/^\d{6}$/);
  await w.handle(contact('verify','email',email,{challengeId:e.challengeId,code:w.sends[1].code}));
  await assert.doesNotReject(assertVerifiedFunnelContacts(w.client,w.env,session,phone,email));
  await assert.rejects(assertVerifiedFunnelContacts(w.client,w.env,session,phone,'different@example.com'),{code:'email_otp_required'});
  await assert.rejects(assertVerifiedFunnelContacts(w.client,w.env,otherSession,phone,email),{code:'phone_otp_required'});
});

test('SMTP synchronous close and cleanup errors do not invalidate a delivered code', async () => {
  let delivered = 0;
  await sendAndCloseOtpMail({ async send() { delivered++; }, close() {} }, {});
  await sendAndCloseOtpMail({ async send() { delivered++; }, async close() { throw new Error('cleanup failure'); } }, {});
  assert.equal(delivered, 2);
  const original = new Error('535 SMTP authentication rejected');
  await assert.rejects(sendAndCloseOtpMail({ async send() { throw original; }, close() { throw new Error('cleanup failure'); } }, {}), e => e === original);
  assert.equal(otpDeliveryFailureKind(original), 'authentication');
});

test('throttling never calls the messaging provider; delivery failure invalidates the challenge', async () => {
  const w=setup(); w.failDelivery();
  await assert.rejects(w.handle(contact('send','phone',phone)),{code:'otp_delivery_failed'});
  assert.equal(w.records[0].code_hash,null);
  w.rateLimit();
  await assert.rejects(w.handle(contact('send','phone',phone)),{code:'otp_rate_limited'});
  assert.equal(w.sends.length,1);
});
