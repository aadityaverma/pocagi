import { test, expect, afterEach } from "bun:test";
import { generateKeyPair, SignJWT } from "jose";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { marketServer } from "./market.js";
import { saveVerification } from "./verification.js";

const signing = await generateKeyPair("RS256");
const audience = "123-"+crypto.randomUUID()+".apps.googleusercontent.com";
const dirs=[];
afterEach(()=>{for(const path of dirs.splice(0))rmSync(path,{recursive:true,force:true})});
const url=new URL("http://127.0.0.1:18764/api/market");
async function proof(nonce,sub="first",override={}) {
  const now=Math.floor(Date.now()/1000);
  return new SignJWT({sub,nonce,aud:audience,iss:"https://accounts.google.com",iat:now,exp:now+300,
    email:"demo@example.invalid",email_verified:true,...override})
    .setProtectedHeader({alg:"RS256"}).sign(signing.privateKey);
}
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),"pocagi-account-"));dirs.push(dir);
  const start=()=>marketServer({POCAGI_MARKET:"simulate",POCAGI_GOOGLE_CLIENT_ID:audience},dir,
    ()=>{throw new Error("no network")},signing.publicKey);
  let server=start();
  function browser(cookies=new Map()){
    async function api(op,fields={},expected=200){
      const cookie=[...cookies].map(([k,v])=>k+"="+v).join("; ");
      const response=await server(new Request(url,{method:"POST",body:JSON.stringify({op,...fields}),
        headers:{cookie,origin:url.origin,"content-type":"application/json"}}),url);
      expect(response.status).toBe(expected);
      const set=response.headers.get("set-cookie");
      if(set){
        expect(set).toContain("HttpOnly");
        expect(set).toContain("SameSite=Strict");
        const [key,value]=set.split(";")[0].split("=");
        if(value)cookies.set(key,value);else cookies.delete(key);
      }
      return response.json();
    }
    async function login(sub,attach=false,override={}){
      const flow=await api("googleStart");
      return api("googleFinish",{credential:await proof(flow.nonce,sub,override),attach});
    }
    return {api,login,copy:()=>browser(new Map(cookies))};
  }
  return {dir,browser,restart:()=>{server=start()}};
}

test("guest wallet opt-in keeps orders, credits, provider enrollment and private receipt across devices",async()=>{
  const {browser,dir,restart}=fixture();
  const one=browser();
  const {id}=await one.api("order",{pack:0});
  await one.api("confirm",{id,simulate:true});
  await one.api("onboard",{accept:true});
  const before=await one.api("state");
  saveVerification(dir,before.receiptOwner,{id:"plink_fixture",amount:100,currency:"INR",
    reference_id:"pocagi_verify_123",status:"expired",accept_partial:false,notes:{purpose:"verification_only",project:"pocagi"}});
  const unclaimed=one.copy();
  expect(await one.login("first",true)).toEqual({created:true,attached:true});
  const profile=(await one.api("identity")).account;
  const attached=await one.api("state");
  expect(attached.balance_mc).toBe(10000);
  expect(attached.provider).toBe(true);
  expect(attached.verification.status).toBe("expired");
  expect((await unclaimed.api("state")).verification).toBeNull();
  const old=one.copy();
  await one.api("logout");
  expect((await old.api("identity")).account).toBeNull();
  expect((await old.api("state")).balance_mc).toBe(0);
  expect((await one.api("state")).verification).toBeNull();
  restart();
  const two=browser();
  expect((await two.login("first",false,{email:"new@example.invalid"})).created).toBe(false);
  const updated=(await two.api("identity")).account;
  expect(updated.id).toBe(profile.id);
  expect(updated.email).toBe("new@example.invalid");
  expect((await two.api("state")).receiptOwner).toBe(before.receiptOwner);
  expect((await two.api("confirm",{id,simulate:true})).balance_mc).toBe(10000);
  const other=browser();
  await other.login("another",false,{email:"new@example.invalid"});
  expect((await other.api("identity")).account.id).not.toBe(profile.id);
  expect((await other.api("state")).balance_mc).toBe(0);
  await other.api("confirm",{id,simulate:true},400);
});
test("no automatic guest merge, signup bonus, token replay or unverified identity",async()=>{
  const {browser}=fixture();
  const b=browser();
  const order=await b.api("order",{pack:1});
  await b.api("confirm",{id:order.id,simulate:true});
  const {nonce}=await b.api("googleStart");
  const pre=b.copy();
  for(const change of [{email_verified:false},{exp:1},{nonce:"wrong"},{iss:"https://example.invalid"},{aud:"wrong"},{azp:"wrong"}]){
    await b.api("googleFinish",{credential:await proof(nonce,"first",change)},400);
  }
  const credential=await proof(nonce);
  await b.api("googleFinish",{credential});
  await pre.api("googleFinish",{credential},400);
  expect((await b.api("state")).balance_mc).toBe(0);
  await b.api("logout");
  expect((await b.api("state")).balance_mc).toBe(50000);
  expect(await b.login("first",true)).toEqual({created:false,attached:false});
  expect((await b.api("state")).balance_mc).toBe(0);
});

test("M2: two Google accounts with the same mailbox (dots, +tags, googlemail) cannot trade; others can",async()=>{
  const {browser}=fixture();
  const sha=b=>createHash("sha256").update(b).digest("hex");
  async function wallet(sub,email){
    const w=browser();
    await w.login(sub,false,{email});
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    const raw=publicKey.export({type:"spki",format:"der"}).subarray(-32);
    const proof=m=>sign(null,Buffer.from(m),privateKey).toString("hex");
    const nonce=await w.api("challenge");
    const {peer}=await w.api("bind",{nonce,pk:raw.toString("hex"),sig:proof("pocagi.market.bind.v1\0"+nonce)});
    return {...w,peer,pk:raw.toString("hex"),proof};
  }
  const buyer=await wallet("buyer-sub","Demo.User+shop@gmail.com");
  const twin=await wallet("twin-sub","demouser@googlemail.com");
  const stranger=await wallet("stranger-sub","someone@example.invalid");
  for(const s of [twin,stranger])await s.api("onboard",{accept:true});
  const {id}=await buyer.api("order",{pack:0});
  await buyer.api("confirm",{id,simulate:true});
  const reserve=(seller,status)=>{
    const channel_id=randomBytes(8).toString("hex");
    const v={attempt:1,buyer:buyer.peer,buyer_pk:buyer.pk,channel_id,expires_ms:Date.now()+30000,
      max_tokens:1000,model_id:"stub",price_per_1k:40,provider:seller.peer,rail:"pocagi-test",session:false,task_id:"m2",v:1};
    const sig=buyer.proof("pocagi.swarm.voucher.v1\0"+JSON.stringify(v));
    return buyer.api("reserve",{channel_id,amount_mc:40,voucher:{...v,sig}},status);
  };
  await reserve(twin,400);
  await reserve(stranger,200);
});
