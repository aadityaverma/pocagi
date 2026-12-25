const { test, expect } = require("@playwright/test");
const { LIVE, SwarmPeer } = require("./helpers.cjs");

test("mobile verification receipt distinguishes refund states without moving credits",async({page})=>{
  test.skip(process.env.POCAGI_MARKET !== "simulate","Local simulator only");
  expect(LIVE).toBe("http://127.0.0.1:"+process.env.E2E_PORT);
  await page.setViewportSize({width:360,height:780});
  const record={reference:"pocagi_verify_123",paymentId:"pay_fixture",orderId:"order_fixture",refundId:"rfnd_fixture",
    amount:100,method:"upi",created:123,paid:124,requested:125,checked:126000,status:"pending"};
  await page.route("**/api/market",async route=>{
    const response=await route.fetch();
    const state=await response.json();
    await route.fulfill({json:{...state,verification:record}});
  });
  await page.goto(LIVE+"/market.html");
  for(const [status,label] of [["pending","Refund pending"],["failed","Refund failed"],["processed","Refund processed"]]){
    record.status=status;
    await page.locator("#recheck").click();
    await expect(page.locator("#receipt-state")).toHaveText(label);
    await expect(page.locator("#totals")).toContainText("Net paid ₹"+(status==="processed"?"0":"1")+".00");
    await expect(page.locator("#balance")).toHaveText("0");
  }
  await page.locator("#receipt summary").click();
  await expect(page.locator("#references")).toContainText("rfnd_fixture");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test("sandbox: paid WASM inference settles into the provider wallet", async ({ browser }) => {
  test.skip(process.env.POCAGI_MARKET !== "simulate", "Requires local market-test WASM and simulator");
  expect(LIVE).toBe("http://127.0.0.1:" + process.env.E2E_PORT);
  const peers = [];
  const open = async (name, params, action) => {
    const peer = await SwarmPeer.open(browser, name, { paid: "1", plan_first: "0", ...params }, {
      route: async context => {
        const page = await context.newPage();
        await page.goto(LIVE + "/market.html");
        await expect(page.locator("#mode")).toHaveText("Local simulation");
        if (action === "buy") {
          await page.locator("#packs button").first().click();
          await expect(page.locator("#balance")).toHaveText("10");
        } else {
          await page.evaluate(async () => {
            const r = await fetch("/api/market", { method:"POST", headers:{"Content-Type":"application/json"},
              body:JSON.stringify({op:"onboard",accept:true}) });
            if(!r.ok) throw new Error("provider onboarding failed");
          });
        }
        await page.close();
      },
    });
    peers.push(peer);
    return peer;
  };
  try {
    const seller = await open("seller", { sell:"40" }, "sell");
    const buyer = await open("buyer", { priority:"1", max_price:"40" }, "buy");
    await buyer.waitSnap(s => s.peers.some(p => p.id === seller.id && p.lane === "priority"), 30000, "seller advertised");
    await buyer.submit("priority " + "local inference receipt ".repeat(12));
    const wallet = peer => peer.page.evaluate(() => globalThis.pocagiBilling.state());
    await expect.poll(async () => (await wallet(seller)).earned_mc, {timeout:30000}).toBeGreaterThan(0);
    const a = await wallet(buyer), b = await wallet(seller);
    expect(a.held_mc).toBe(0);
    expect(10000 - a.balance_mc).toBe(b.earned_mc);
    expect(a.history[0].ref).toBe(b.history[0].ref);
    console.log("Settled mc:", b.earned_mc, "available mc:", a.balance_mc);
  } finally {
    await Promise.all(peers.map(p => p.close()));
  }
});
