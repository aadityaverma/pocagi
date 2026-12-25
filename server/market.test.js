import { test, expect, afterEach, setSystemTime } from "bun:test";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateway, marketServer, SETTLE_GRACE_MS } from "./market.js";
import { saveVerification } from "./verification.js";

const dirs = [];
afterEach(() => { setSystemTime(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive:true, force:true }); });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const random = () => randomBytes(24).toString("hex");
function liveFixture() {
  const fund = "fa_"+random();
  const env = {
    POCAGI_MARKET:"live", POCAGI_PROXY_SECRET:random(),
    POCAGI_RAZORPAY_KEY_ID:"rzp_live_"+random(), POCAGI_RAZORPAY_KEY_SECRET:random(),
    POCAGI_PAYMENT_WEBHOOK_SECRET:random(), POCAGI_X_WEBHOOK_SECRET:random(),
    POCAGI_X_KEY_ID:"rzp_live_"+random(), POCAGI_X_KEY_SECRET:random(),
    POCAGI_X_ACCOUNT:random(), POCAGI_PAISE_PER_CREDIT:"50", POCAGI_MAX_DAILY_PAYOUT_PAISE:"150",
    POCAGI_PACKS:JSON.stringify([{amount:1000,mc:10000}]),
    POCAGI_APPROVED_PROVIDERS:JSON.stringify({[sha("pocagi:seller")]:fund}),
  };
  const dir=temp();
  env.POCAGI_MARKET_HTML=join(dir,"market.html");
  writeFileSync(env.POCAGI_MARKET_HTML,'<meta name="pocagi-build" content="v=20261225120000">wallet');
  const calls=[];
  const remote=async (path,opts)=>{
    calls.push(path);
    if(path.endsWith("/orders"))return Response.json({id:"order_L",amount:1000,currency:"INR"});
    if(path.endsWith("/payments/pay_L"))return Response.json({id:"pay_L",order_id:"order_L",amount:1000,currency:"INR",
      captured:true,status:"captured",amount_refunded:0});
    if(path.endsWith("/payouts")){
      const body=JSON.parse(opts.body);
      expect(opts.headers["X-Payout-Idempotency"]).toBe(body.reference_id);
      expect(body.fund_account_id).toBe(fund);
      expect(body.amount).toBe(100);
      return Response.json({...body,id:"pout_L",status:"processing"});
    }
    throw new Error("Unexpected API call");
  };
  const start=()=>marketServer({...env},dir,remote);
  const base="https://pocagi.com/api/market";
  const headers={host:"pocagi.com",origin:"https://pocagi.com","content-type":"application/json","x-pocagi-proxy":env.POCAGI_PROXY_SECRET};
  const client=(server,user)=>async(op,params={},status=200)=>{
    const result=await server(new Request(base,{method:"POST",headers:{...headers,"x-pocagi-account":user},
      body:JSON.stringify({op,...params})}),new URL(base));
    expect(result.status).toBe(status);
    return result.json();
  };
  async function hook(server,type,entity,valid=true,payload){
    const payout=type.startsWith("payout.");
    const body=JSON.stringify({event:type,payload:payload??{[payout?"payout":"payment"]:{entity}}});
    const key=payout?env.POCAGI_X_WEBHOOK_SECRET:env.POCAGI_PAYMENT_WEBHOOK_SECRET;
    const signature=createHmac("sha256",valid?key:random()).update(body).digest("hex");
    const uri=base+(payout?"/payouts-hook":"/payments-hook");
    const r=await server(new Request(uri,{method:"POST",body,headers:{...headers,"x-razorpay-signature":signature}}),new URL(uri));
    expect(r.status).toBe(valid?204:400);
  }
  return {env,start,client,calls,hook,fund,headers,base};
}

test("public access, live packs and payouts fail closed independently",async()=>{
  const {env,start,client,calls}=liveFixture();
  expect(start).toThrow();
  env.POCAGI_PUBLIC_MARKET="1";
  const server=start(), seller=client(server,"seller");
  const uri=new URL("https://pocagi.com/api/market");
  expect((await server(new Request(uri),uri)).status).toBe(403);
  await client(server,"")("state",{},400);
  expect((await seller("state")).packs).toEqual([]);
  await seller("order",{pack:0},400);
  await seller("onboard",{accept:true});
  await seller("withdraw",{id:randomUUID(),mc:2000,paise:100},400);
  expect(calls).toHaveLength(0);
  env.POCAGI_LIVE_PAYOUTS="1";
  delete env.POCAGI_X_KEY_SECRET;
  expect(start).toThrow();
});

test("mock live rails: recovered capture, verified usage, approved payout, processed then reversed",async()=>{
  const {env,start,client,calls,hook,fund}=liveFixture();
  env.POCAGI_PUBLIC_MARKET="1";
  env.POCAGI_LIVE_PACKS="1";
  let server=start();
  const buyer=client(server,"buyer"), seller=client(server,"seller");
  const a=await bind(buyer), b=await bind(seller);
  await seller("onboard",{accept:true});
  const order=await buyer("order",{pack:0});
  const evidence={id:"pay_L",order_id:order.id};
  await hook(server,"payment.captured",evidence,false);
  expect((await buyer("state")).balance_mc).toBe(0);
  await hook(server,"payment.captured",evidence);
  await hook(server,"payment.captured",evidence);
  expect((await buyer("state")).balance_mc).toBe(10000);
  const channel_id=randomBytes(8).toString("hex");
  const v={attempt:1,buyer:a.peer,buyer_pk:a.pk,channel_id,expires_ms:Date.now()+30000,
    max_tokens:1000,model_id:"fixture",price_per_1k:2000,provider:b.peer,rail:"pocagi-live",session:false,task_id:"fixture",v:1};
  const wire="pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
  await buyer("reserve",{channel_id,amount_mc:2000,voucher:{...v,sig:a.proof(wire)}});
  const r={channel_id,cumulative_amount:2000,cumulative_tokens:1000,seq:1};
  const buyer_sig=a.proof("pocagi.swarm.receipt.v1\0"+JSON.stringify({...r,voucher_hash:sha(wire)}));
  await buyer("settle",{channel_id,receipt:JSON.stringify({...r,buyer_sig})});
  expect((await seller("state")).earned_mc).toBe(2000);
  const claim={id:randomUUID(),mc:2000,paise:100};
  await seller("withdraw",claim,400);
  env.POCAGI_LIVE_PACKS="0";
  env.POCAGI_LIVE_PAYOUTS="1";
  server=start();
  const provider=client(server,"seller");
  await provider("order",{pack:0},400);
  await provider("withdraw",{...claim,paise:999},400);
  await provider("withdraw",claim);
  await provider("withdraw",claim);
  await provider("resolve",{id:claim.id,status:"failed"},400);
  expect(calls.filter(path=>path.endsWith("/payouts"))).toHaveLength(1);
  const p={id:"pout_L",reference_id:claim.id,fund_account_id:fund,amount:100,currency:"INR"};
  await hook(server,"payout.processed",{...p,status:"processed"});
  expect((await provider("state")).earned_mc).toBe(0);
  for(const status of ["reversed","reversed","processed"]) await hook(server,"payout."+status,{...p,status});
  expect((await provider("state")).earned_mc).toBe(2000);
});
test("live payouts need a daily cap; the cap counts pending and paid, not failed; proxy secret is exact",async()=>{
  const {env,start,client,calls,hook,fund,headers,base}=liveFixture();
  env.POCAGI_PUBLIC_MARKET="1";
  env.POCAGI_LIVE_PACKS="1";
  env.POCAGI_LIVE_PAYOUTS="1";
  const cap=env.POCAGI_MAX_DAILY_PAYOUT_PAISE;
  for (const bad of [undefined,"","0","99","1.5","abc"]) {
    env.POCAGI_MAX_DAILY_PAYOUT_PAISE=bad;
    expect(start).toThrow();
  }
  env.POCAGI_MAX_DAILY_PAYOUT_PAISE=cap;
  const server=start();
  const u=new URL(base);
  for (const proxy of [env.POCAGI_PROXY_SECRET+"x",env.POCAGI_PROXY_SECRET.slice(1),""]) {
    const r=await server(new Request(u,{method:"POST",headers:{...headers,"x-pocagi-proxy":proxy,"x-pocagi-account":"seller"},
      body:JSON.stringify({op:"state"})}),u);
    expect(r.status).toBe(403);
  }
  const buyer=client(server,"buyer"), seller=client(server,"seller");
  const a=await bind(buyer), b=await bind(seller);
  await seller("onboard",{accept:true});
  const order=await buyer("order",{pack:0});
  await hook(server,"payment.captured",{id:"pay_L",order_id:order.id});
  const channel_id=randomBytes(8).toString("hex");
  const v={attempt:1,buyer:a.peer,buyer_pk:a.pk,channel_id,expires_ms:Date.now()+30000,
    max_tokens:1000,model_id:"fixture",price_per_1k:6000,provider:b.peer,rail:"pocagi-live",session:false,task_id:"fixture",v:1};
  const wire="pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
  await buyer("reserve",{channel_id,amount_mc:6000,voucher:{...v,sig:a.proof(wire)}});
  const r={channel_id,cumulative_amount:6000,cumulative_tokens:1000,seq:1};
  const buyer_sig=a.proof("pocagi.swarm.receipt.v1\0"+JSON.stringify({...r,voucher_hash:sha(wire)}));
  await buyer("settle",{channel_id,receipt:JSON.stringify({...r,buyer_sig})});
  expect((await seller("state")).earned_mc).toBe(6000);
  const first={id:randomUUID(),mc:2000,paise:100};
  await seller("withdraw",first);
  // 100 already out (processing) + 100 > 150: refused, earnings untouched.
  await seller("withdraw",{id:randomUUID(),mc:2000,paise:100},400);
  expect((await seller("state")).earned_mc).toBe(4000);
  const p={id:"pout_L",reference_id:first.id,fund_account_id:fund,amount:100,currency:"INR"};
  await hook(server,"payout.failed",{...p,status:"failed"});
  expect((await seller("state")).earned_mc).toBe(6000);
  // A failed payout no longer counts toward the cap.
  await seller("withdraw",{id:randomUUID(),mc:2000,paise:100});
  expect(calls.filter(path=>path.endsWith("/payouts"))).toHaveLength(2);
});
const url = new URL("http://127.0.0.1:18764/api/market");
test("M1: refunds and chargebacks take credits back once per id, block spending while negative, and give back on failure",async()=>{
  const {env,start,client,hook}=liveFixture();
  env.POCAGI_PUBLIC_MARKET="1";
  env.POCAGI_LIVE_PACKS="1";
  const server=start();
  const buyer=client(server,"buyer"), seller=client(server,"seller");
  const a=await bind(buyer), b=await bind(seller);
  await seller("onboard",{accept:true});
  const order=await buyer("order",{pack:0});
  await hook(server,"payment.captured",{id:"pay_L",order_id:order.id});
  const spend=async(price)=>{
    const channel_id=randomBytes(8).toString("hex");
    const v={attempt:1,buyer:a.peer,buyer_pk:a.pk,channel_id,expires_ms:Date.now()+30000,
      max_tokens:1000,model_id:"fixture",price_per_1k:price,provider:b.peer,rail:"pocagi-live",session:false,task_id:"m1",v:1};
    const wire="pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
    return {channel_id,v,wire,go:status=>buyer("reserve",{channel_id,amount_mc:price,voucher:{...v,sig:a.proof(wire)}},status)};
  };
  const s=await spend(8000);
  await s.go(200);
  const r={channel_id:s.channel_id,cumulative_amount:8000,cumulative_tokens:1000,seq:1};
  await buyer("settle",{channel_id:s.channel_id,receipt:JSON.stringify({...r,buyer_sig:a.proof("pocagi.swarm.receipt.v1\0"+JSON.stringify({...r,voucher_hash:sha(s.wire)}))})});
  const bal=async()=>(await buyer("state")).balance_mc;
  expect(await bal()).toBe(2000);
  const refund=(event,id,amount)=>hook(server,event,null,true,{refund:{entity:{id,payment_id:"pay_L",amount}}});
  const dispute=(event,id,amount)=>hook(server,event,null,true,{dispute:{entity:{id,payment_id:"pay_L",amount}}});
  await refund("refund.created","rfnd_A",500);
  await refund("refund.processed","rfnd_A",500);
  expect(await bal()).toBe(-3000);
  await (await spend(10)).go(400);
  await dispute("payment.dispute.created","disp_A",1000);
  await dispute("payment.dispute.lost","disp_A",1000);
  expect(await bal()).toBe(-8000); // never more than the pack bought
  await dispute("payment.dispute.won","disp_A",1000);
  expect(await bal()).toBe(-3000);
  await refund("refund.failed","rfnd_A",500);
  await refund("refund.failed","rfnd_A",500);
  expect(await bal()).toBe(2000);
  await refund("refund.processed","rfnd_A",500); // a late duplicate after the failure takes nothing
  await refund("refund.processed","rfnd_B",100);
  expect(await bal()).toBe(1000);
  await hook(server,"refund.processed",null,true,{refund:{entity:{id:"rfnd_C",payment_id:"pay_other",amount:100}}});
  expect(await bal()).toBe(1000);
  await hook(server,"refund.processed",null,false,{refund:{entity:{id:"rfnd_D",payment_id:"pay_L",amount:1000}}});
  expect(await bal()).toBe(1000);
  expect((await seller("state")).earned_mc).toBe(8000);
});
test("M2: wallets that share a payer, a payout VPA or a fund account cannot trade or withdraw",async()=>{
  const f=liveFixture();
  const seller=sha("pocagi:seller"), other=sha("pocagi:other");
  Object.assign(f.env,{POCAGI_PUBLIC_MARKET:"1",POCAGI_LIVE_PACKS:"1",POCAGI_LIVE_PAYOUTS:"1",POCAGI_MAX_DAILY_PAYOUT_PAISE:"100000"});
  for (const bad of [{[seller]:"fa_S",[other]:"fa_S"},{[seller]:{fund:"fa_S",vpa:"a@ok"},[other]:{fund:"fa_O",vpa:"A@OK"}},
      {[seller]:{fund:"fa_S",vpa:"not a vpa"}}]) {
    f.env.POCAGI_APPROVED_PROVIDERS=JSON.stringify(bad);
    expect(()=>marketServer({...f.env},temp(),async()=>{throw new Error("no")})).toThrow();
  }
  f.env.POCAGI_APPROVED_PROVIDERS=JSON.stringify({[seller]:{fund:"fa_S",vpa:"seller@okbank"}});
  let n=0;
  const payer={};
  const server=marketServer({...f.env},temp(),async(path,opts)=>{
    if(path.endsWith("/orders"))return Response.json({id:"order_"+(++n),amount:1000,currency:"INR"});
    const m=path.match(/payments\/pay_(\d+)$/);
    if(m)return Response.json({id:"pay_"+m[1],order_id:"order_"+m[1],amount:1000,currency:"INR",captured:true,
      status:"captured",amount_refunded:0,...payer[m[1]]});
    if(path.endsWith("/payouts"))return Response.json({...JSON.parse(opts.body),id:"pout_M",status:"processing"});
    throw new Error("Unexpected API call "+path);
  });
  const topUp=async(api,who)=>{
    const order=await api("order",{pack:0});
    payer[order.id.slice(6)]=who;
    await f.hook(server,"payment.captured",{id:"pay_"+order.id.slice(6),order_id:order.id});
  };
  const s=f.client(server,"seller");
  const sk=await bind(s);
  await s("onboard",{accept:true});
  const trade=async(api,key,status)=>{
    const channel_id=randomBytes(8).toString("hex");
    const v={attempt:1,buyer:key.peer,buyer_pk:key.pk,channel_id,expires_ms:Date.now()+30000,
      max_tokens:1000,model_id:"fixture",price_per_1k:2000,provider:sk.peer,rail:"pocagi-live",session:false,task_id:"m2",v:1};
    const wire="pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
    await api("reserve",{channel_id,amount_mc:2000,voucher:{...v,sig:key.proof(wire)}},status);
    if(status!==200)return;
    const r={channel_id,cumulative_amount:2000,cumulative_tokens:1000,seq:1};
    await api("settle",{channel_id,receipt:JSON.stringify({...r,buyer_sig:key.proof("pocagi.swarm.receipt.v1\0"+JSON.stringify({...r,voucher_hash:sha(wire)}))})});
  };
  // Paid with the seller's own payout VPA (any case).
  const a=f.client(server,"a"), ak=await bind(a);
  await topUp(a,{vpa:"Seller@OKBank"});
  await trade(a,ak,400);
  // The seller topped up with the same UPI handle as this buyer.
  const b=f.client(server,"b"), bk=await bind(b);
  await topUp(b,{vpa:"family@upi",email:"b@example.invalid"});
  await topUp(s,{vpa:"family@upi"});
  await trade(b,bk,400);
  // Unrelated buyer: allowed, and the seller can withdraw.
  const c=f.client(server,"c"), ck=await bind(c);
  await topUp(c,{vpa:"c@upi",contact:"+91 98765 43210"});
  await trade(c,ck,200);
  expect((await s("state")).earned_mc).toBe(2000);
  // Later the seller tops up from the buyer's phone number: earnings from that buyer are held.
  await topUp(s,{contact:"9876543210"});
  await s("withdraw",{id:randomUUID(),mc:2000,paise:100},400);
  expect((await s("state")).earned_mc).toBe(2000);
});
test("receipt stays private, pending is not processed, replay cannot regress or mint",async()=>{
  const dir=temp(), market=marketServer({POCAGI_MARKET:"simulate"},dir);
  const owner=client(market), stranger=client(market);
  const {receiptOwner:id}=await owner("state");
  const link={id:"plink_fixture",reference_id:"pocagi_verify_123",amount:100,currency:"INR",accept_partial:false,
    created_at:123,notes:{project:"pocagi",purpose:"verification_only"},status:"created"};
  const save=(p,r)=>saveVerification(dir,id,link,p,r);
  expect(save()).toBe("created");
  const p={id:"pay_fixture",order_id:"order_fixture",captured:true,amount:100,currency:"INR",method:"upi",
    created_at:125,email:"private@example.invalid"};
  Object.assign(link,{status:"paid",amount_paid:100,order_id:p.order_id,payments:[{payment_id:p.id}]});
  expect(save(p)).toBe("captured");
  Object.assign(p,{amount_refunded:100,status:"refunded"});
  const r={id:"rfnd_fixture",payment_id:p.id,amount:100,currency:"INR",created_at:126,status:"pending"};
  expect(save(p,r)).toBe("pending");
  expect((await owner("state")).verification.status).toBe("pending");
  expect(()=>save(p,{...r,payment_id:"pay_wrong"})).toThrow();
  expect(save(p,{...r,status:"processed"})).toBe("processed");
  expect(()=>save(p,r)).toThrow();
  const state=await owner("state");
  expect(state.balance_mc).toBe(0);
  expect(state.earned_mc).toBe(0);
  expect(JSON.stringify(state)).not.toContain(p.email);
  expect((await stranger("state",{receiptOwner:id})).verification).toBeNull();
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "market-"));
  dirs.push(dir);
  return dir;
};
function client(server) {
  let cookie = "";
  return async (op, fields = {}, status = 200, origin = url.origin) => {
    const res = await server(new Request(url, { method: "POST",
      headers: { cookie, origin, "Content-Type": "application/json" },
      body: JSON.stringify({ op, ...fields }) }), url);
    expect(res.status).toBe(status);
    if (status !== 200) return;
    cookie = res.headers.get("set-cookie").split(";")[0];
    return res.json();
  };
}
async function bind(api) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({type:"spki",format:"der"}).subarray(-32);
  const pk = raw.toString("hex");
  const proof = msg => sign(null, Buffer.from(msg), privateKey).toString("hex");
  const nonce = await api("challenge");
  const data = { nonce, pk, sig: proof("pocagi.market.bind.v1\0" + nonce) };
  const {peer} = await api("bind", data);
  expect(peer).toBe(sha(raw).slice(0,16));
  await api("bind", data, 400);
  return { peer, pk, proof };
}

test("isolated wallets, signed usage, unused hold, replays and withdrawal reversal", async () => {
  const dir = temp();
  const start = () => marketServer({ POCAGI_MARKET:"simulate" },dir);
  let server = start();
  const a = client((...args)=>server(...args)), b = client((...args)=>server(...args));
  await a("state",{},403,"https://example.org");
  const buyer = await bind(a), seller = await bind(b);
  await b("onboard",{accept:true});
  await a("order",{pack:-1},400);
  const { id, amount } = await a("order",{pack:0,amount:1,mc:1e9});
  expect(amount).toBe(1000);
  await b("confirm",{id,simulate:true},400);
  await Promise.all([1,2].map(()=>a("confirm",{id,simulate:true})));
  expect((await a("state")).balance_mc).toBe(10000);
  await a("withdraw",{id:randomUUID(),mc:1},400);
  const channel_id = randomBytes(8).toString("hex");
  const v = { attempt:1, buyer:buyer.peer, buyer_pk:buyer.pk, channel_id, expires_ms:Date.now()+30000,
    max_tokens:1000, model_id:"stub", price_per_1k:40, provider:seller.peer,
    rail:"pocagi-test", session:false, task_id:"local", v:1 };
  const bytes = "pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
  const voucher = {...v,sig:buyer.proof(bytes)};
  const hold = { channel_id, amount_mc:40, voucher };
  await a("reserve",{...hold,amount_mc:1},400);
  await b("reserve",hold,400);
  await a("reserve",hold);
  expect((await a("reserve",hold)).balance_mc).toBe(9960);
  await b("earn",{channel_id,amount_mc:9999});
  expect((await b("state")).earned_mc).toBe(0);
  const receipt = { channel_id, cumulative_amount:4, cumulative_tokens:99, seq:1 };
  const msg = "pocagi.swarm.receipt.v1\0"+JSON.stringify({...receipt,voucher_hash:sha(bytes)});
  const settle = sig => ({ channel_id, receipt:JSON.stringify({...receipt,buyer_sig:sig}) });
  await a("settle",settle(seller.proof(msg)),400);
  await b("settle",settle(buyer.proof(msg)),400);
  expect((await a("settle",settle(buyer.proof(msg)))).debited_mc).toBe(4);
  server = start();
  expect((await a("settle",settle(buyer.proof(msg)))).debited_mc).toBe(0);
  // The unreceipted 36 stay held while the provider may still report a later receipt.
  expect((await a("state")).balance_mc).toBe(9960);
  setSystemTime(new Date(Date.now()+SETTLE_GRACE_MS+1000));
  expect((await a("state")).balance_mc).toBe(9996);
  expect((await b("state")).earned_mc).toBe(4);
  await b("withdraw",{id:randomUUID(),mc:5},400);
  for (const status of ["failed","paid"]) {
    const id = randomUUID();
    await b("withdraw",{id,mc:4});
    await b("withdraw",{id,mc:4});
    expect((await b("state")).earned_mc).toBe(0);
    await a("resolve",{id,status},400);
    await b("resolve",{id,status});
    await b("resolve",{id,status});
    expect((await b("state")).earned_mc).toBe(status==="failed"?4:0);
  }
});

test("H1: the provider is paid for receipted tokens even if the buyer releases, settles low or goes silent",async()=>{
  const server=marketServer({POCAGI_MARKET:"simulate"},temp());
  const a=client(server), b=client(server), c=client(server);
  const buyer=await bind(a), seller=await bind(b);
  await bind(c);
  await b("onboard",{accept:true});
  const {id}=await a("order",{pack:0});
  await a("confirm",{id,simulate:true});
  const open=async()=>{
    const channel_id=randomBytes(8).toString("hex");
    const v={attempt:1,buyer:buyer.peer,buyer_pk:buyer.pk,channel_id,expires_ms:Date.now()+30000,
      max_tokens:1000,model_id:"stub",price_per_1k:40,provider:seller.peer,rail:"pocagi-test",session:false,task_id:"h1",v:1};
    const bytes="pocagi.swarm.voucher.v1\0"+JSON.stringify(v);
    await a("reserve",{channel_id,amount_mc:40,voucher:{...v,sig:buyer.proof(bytes)}});
    const receipt=(seq,tokens,signer=buyer)=>{
      const r={channel_id,cumulative_amount:Math.ceil(tokens*40/1000),cumulative_tokens:tokens,seq};
      return JSON.stringify({...r,buyer_sig:signer.proof("pocagi.swarm.receipt.v1\0"+JSON.stringify({...r,voucher_hash:sha(bytes)}))});
    };
    return {channel_id,receipt};
  };
  const earned=async()=>(await b("state")).earned_mc, bal=async()=>(await a("state")).balance_mc;

  // 1. Buyer releases first with nothing; the provider's later receipt still pays.
  let h=await open();
  await a("release",{hold_id:h.channel_id});
  expect(await bal()).toBe(9960);
  expect((await b("earn",{channel_id:h.channel_id,seq:1,amount_mc:40,receipt:h.receipt(1,500)})).credited_mc).toBe(20);
  expect(await earned()).toBe(20);
  expect(await bal()).toBe(9980);

  // 2. Buyer settles an older receipt; the provider's newer one wins, once.
  h=await open();
  expect((await a("settle",{channel_id:h.channel_id,receipt:h.receipt(1,250)})).debited_mc).toBe(10);
  expect((await b("earn",{channel_id:h.channel_id,receipt:h.receipt(2,750)})).credited_mc).toBe(20);
  expect((await b("earn",{channel_id:h.channel_id,receipt:h.receipt(2,750)})).credited_mc).toBe(0);
  expect(await earned()).toBe(50);
  expect(await bal()).toBe(9950);

  // 3. Only the seller may report, only with the buyer's signature, never a declared amount.
  h=await open();
  expect((await c("earn",{channel_id:h.channel_id,receipt:h.receipt(1,1000)})).credited_mc).toBe(0);
  expect((await b("earn",{channel_id:h.channel_id,amount_mc:40})).credited_mc).toBe(0);
  await b("earn",{channel_id:h.channel_id,receipt:h.receipt(1,1000,seller)},400);
  // 4. Buyer releases and the provider never reports: the hold returns after the grace window.
  await a("release",{hold_id:h.channel_id});
  expect(await bal()).toBe(9910);
  setSystemTime(new Date(Date.now()+SETTLE_GRACE_MS+1000));
  expect(await bal()).toBe(9950);
  expect((await b("earn",{channel_id:h.channel_id,receipt:h.receipt(1,1000)})).credited_mc).toBe(0);
  expect(await earned()).toBe(50);
});
test("Razorpay adapter rejects live mode, bad callback and mismatched payment evidence",async()=>{
  const secret = randomBytes(32).toString("hex");
  const env = { POCAGI_MARKET:"razorpay-test", POCAGI_RAZORPAY_KEY_ID:"rzp_test_"+randomBytes(8).toString("hex"),
    POCAGI_RAZORPAY_KEY_SECRET:secret };
  expect(()=>gateway({...env,POCAGI_RAZORPAY_KEY_ID:env.POCAGI_RAZORPAY_KEY_ID.replace("test","live")})).toThrow();
  const order = {id:"order_A", amount:1000, currency:"INR"};
  const p = {id:"pay_A", order_id:order.id, amount:1000, currency:"INR", captured:true, status:"captured", amount_refunded:0};
  let evidence = p;
  const server = marketServer(env,temp(),async (path,opts)=>{
    if (path.endsWith("/orders")) {
      expect(JSON.parse(opts.body).amount).toBe(1000);
      return Response.json(order);
    }
    expect(path.endsWith("/payments/pay_A")).toBe(true);
    return Response.json(evidence);
  });
  const a = client(server);
  const result = await a("order",{pack:0});
  expect(JSON.stringify(result)).not.toContain(secret);
  const q = { id:order.id,razorpay_order_id:order.id,razorpay_payment_id:p.id,
    razorpay_signature:createHmac("sha256",secret).update(order.id+"|"+p.id).digest("hex") };
  await a("confirm",{id:q.id,simulate:true},400);
  await a("confirm",{...q,razorpay_signature:"0".repeat(64)},400);
  for(const change of [{amount:1},{currency:"USD"},{order_id:"order_B"},{captured:false},{status:"authorized"},{amount_refunded:1}]) {
    evidence={...p,...change};
    await a("confirm",q,400);
  }
  expect((await a("state")).balance_mc).toBe(0);
  evidence=p;
  await Promise.all([a("confirm",q),a("confirm",q)]);
  expect((await a("state")).balance_mc).toBe(10000);
});

test("O3: the wallet page is /market.html; live serves the stamped release copy", async () => {
  const sim = marketServer({ POCAGI_MARKET: "simulate" }, temp());
  const get = async (server, path, headers = {}) => server(new Request("http://127.0.0.1:18764" + path, { headers }), new URL("http://127.0.0.1:18764" + path));
  const page = await get(sim, "/market.html");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
  expect(await page.text()).toContain('content="v=__BUILD__"');
  // Old links and bookmarks: a bare /market moves to the page, query kept.
  const old = await get(sim, "/market?wallet=provider");
  expect(old.status).toBe(301);
  expect(old.headers.get("location")).toBe("/market.html?wallet=provider");

  const { env, start, headers } = liveFixture();
  env.POCAGI_PUBLIC_MARKET = "1";
  const live = start();
  const u = new URL("https://pocagi.com/market.html");
  const r = await live(new Request(u, { headers }), u);
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("v=20261225120000");
  // The service worker accepts a page only with its build stamp: no stamp, no start.
  writeFileSync(env.POCAGI_MARKET_HTML, "<title>unstamped</title>");
  expect(start).toThrow();
  delete env.POCAGI_MARKET_HTML;
  expect(start).toThrow();
});
