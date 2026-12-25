// The Documents panel's "Audit" button on a spreadsheet card (lane A1-ui).
//
//   PW_PREFIX=$HOME/pocagi-wt/.pw E2E_CHANNEL=chrome POCAGI_ROOT=$PWD/web_demo \
//     ~/egui-wt/heavy-locked.sh bash test/e2e/run.sh test/e2e/audit.spec.cjs
const { test, expect } = require("@playwright/test");
const { DocsPage, fx, sleep, locate } = require("./helpers.cjs");

// "Audit" button of the first file card, found by role and name in a test-hooks build. `at` is only the fallback for a
// build without hooks (viewport 1200x800, calibrated by screenshot on egui 0.35).
const AUDIT_BTN = { role: "button", label: "Audit", nth: 0, at: [928, 169] };

test("Audit button on a spreadsheet card finds the planted total faults", async ({ browser }, testInfo) => {
  const d = await DocsPage.open(browser);
  try {
    await d.drop([fx("audit", "fault_totals.xlsx")]);
    const list = await d.waitReady(1, 60_000);
    expect(list[0].name).toBe("fault_totals.xlsx");
    await sleep(800);
    await testInfo.attach("before", { body: await d.page.screenshot({ clip: { x: 902, y: 28, width: 298, height: 420 } }), contentType: "image/png" });

    if (process.env.SHOT_DIR) await d.page.screenshot({ path: process.env.SHOT_DIR + "/before.png" });
    await d.click(...(await locate(d.page, AUDIT_BTN)).at); // the real button; the wrapper in helpers.cjs records what audit() returned
    if (process.env.SHOT_DIR) { await sleep(3000); await d.page.screenshot({ path: process.env.SHOT_DIR + "/after.png" }); }
    const end = Date.now() + 30_000;
    let rec;
    while (Date.now() < end && !(rec = (await d.log()).find((e) => e.k === "audit"))) await sleep(200);
    expect(rec, "clicking Audit called pocagiDocs.audit").toBeTruthy();
    const findings = rec.res.findings;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.check === "total-range" && f.sheet === "S")).toBe(true);

    // the findings are merged into the file's issues, so the card's counts agree
    let row;
    for (let i = 0; i < 50; i++) {
      row = (await d.list())[0];
      if (row.issues.error + row.issues.warning > 0) break;
      await sleep(200);
    }
    const n = row.issues.error + row.issues.warning + row.issues.info;
    expect(n).toBeGreaterThanOrEqual(findings.length);
    await sleep(600);
    await testInfo.attach("after", { body: await d.page.screenshot({ clip: { x: 902, y: 28, width: 298, height: 420 } }), contentType: "image/png" });
  } finally {
    await d.close();
  }
});
