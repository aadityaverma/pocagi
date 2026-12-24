// The synchronous wallet pump only calls the same-origin ledger, not Checkout.
(() => {
  function call(body) {
    const q = JSON.parse(body);
    if (q.op === "rails") return JSON.stringify({ rails: [location.hostname==="pocagi.com"?"pocagi-live":"pocagi-test"] });
    if (q.op === "meter_files") return "{}";
    const xhr = new XMLHttpRequest();
    const second = new URLSearchParams(location.search).get("wallet") === "provider";
    xhr.open("POST", second ? "/api/market/provider" : "/api/market", false);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(body);
    if (xhr.status !== 200) console.warn("Wallet declined", q.op);
    return xhr.responseText;
  }
  globalThis.pocagiBilling = { call, state: () => JSON.parse(call('{"op":"state"}')) };
})();
