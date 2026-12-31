import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "blackledger-sync-"));
process.env.TURSO_DATABASE_URL = `file:${join(directory,"sync.db")}`;
process.env.DASHBOARD_PASSWORD = "fake-db-test-password";
process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64url");
delete process.env.TURSO_AUTH_TOKEN;
const { createSession, SESSION_COOKIE } = await import("@/lib/server/auth.ts");
const { getDbClient } = await import("@/db/index.ts");
const route = await import("../app/api/connections/route.ts");
const ok = result => new Response(JSON.stringify({ retCode: 0, result }));
const fakeCredentials = { apiKey: "fake-api-key", secretKey: "fake-secret-key" };
let mode = "full";
let token;
test.before(async () => { token = await createSession(); });
test.after(() => { getDbClient().close(); rmSync(directory, { recursive: true, force: true }); });
function request(body) {
  return new Request("https://example.test/api/connections", {
    method: "POST", headers: { cookie: `${SESSION_COOKIE}=${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function state() {
  const db = getDbClient();
  return {
    connections: (await db.execute("SELECT * FROM connections")).rows,
    snapshots: (await db.execute("SELECT * FROM portfolio_snapshots ORDER BY synced_at")).rows,
  };
}
test("connect, failed sync, recovered zero sync and rejected reconnect preserve real SQLite data atomically", async t => {
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/ticker") return new Response(JSON.stringify([{ trade_price: 1400 }]));
    if (url.pathname === "/v5/account/info") return ok({marginMode: "REGULAR_MARGIN"});
    if (url.pathname === "/v5/account/wallet-balance") return ok({list:[{accountType:"UNIFIED",totalEquity: mode==="zero"?"0":"100",coin:mode==="zero"?[]:[{coin:"USDT",equity:"100",usdValue:"100"}]}]});
    if (url.pathname === "/v5/position/list") {
      if (mode === "fail" && url.searchParams.get("settleCoin")==="USDC") return new Response(JSON.stringify({retCode:10005,retMsg:"permission denied"}));
      return ok({list:mode==="zero"||url.searchParams.get("settleCoin")==="USDC"?[]:[{symbol:"BTCUSDT",size:"1",side:"Buy",avgPrice:"100",markPrice:"110",positionValue:"110",unrealisedPnl:"10"}]});
    }
    throw Error("unexpected URL");
  });
  const initial = await route.POST(request({action:"connect",provider:"bybit",credentials:fakeCredentials}));
  assert.equal(initial.status,200);
  const before = await state();
  assert.equal(before.snapshots.length,1);
  assert.equal(before.snapshots[0].account_net_usd,100);
  assert.equal(JSON.parse(before.snapshots[0].payload_json).positions.length,1);
  mode="fail";
  const failed = await route.POST(request({action:"sync",provider:"bybit"}));
  const failedBody = await failed.json();
  assert.equal(failedBody.ok,false);
  assert.equal(failedBody.results[0].ok,false);
  assert.equal(failedBody.portfolio.positions.length,1);
  assert.ok(failedBody.portfolio.warnings.some(w=>w.includes("마지막 정상 데이터")));
  const after = await state();
  assert.deepEqual(after.snapshots,before.snapshots);
  assert.equal(after.connections[0].last_synced_at,before.connections[0].last_synced_at);
  assert.equal(after.connections[0].encrypted_credentials,before.connections[0].encrypted_credentials);
  assert.equal(after.connections[0].status,"error");
  mode="zero";
  const recovered = await route.POST(request({action:"sync",provider:"bybit"}));
  assert.equal((await recovered.json()).ok,true);
  const recovery=await state();
  assert.equal(recovery.snapshots.length,2);
  assert.equal(recovery.snapshots.at(-1).account_net_usd,0);
  assert.equal(recovery.connections[0].status,"connected");
  // Simulate failure precisely between connection update and snapshot insert.
  const db=getDbClient();
  await db.execute("CREATE TRIGGER reject_snapshot BEFORE INSERT ON portfolio_snapshots BEGIN SELECT RAISE(ABORT,'test snapshot failure'); END");
  try {
    const reconnect=await route.POST(request({action:"connect",provider:"bybit",credentials:{...fakeCredentials,apiKey:"different-fake-key"}}));
    assert.equal(reconnect.status,500);
    assert.deepEqual(await state(),recovery);
  } finally { await db.execute("DROP TRIGGER reject_snapshot"); }
});

test("partial Binance funding response cannot overwrite prior full snapshot", async t => {
  let fundingDenied = false;
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(String(input));
    const j = value => new Response(JSON.stringify(value));
    if (url.pathname === "/v1/ticker") return j([{trade_price: 1400}]);
    if (url.pathname === "/api/v3/account") return j({balances:[{asset:"USDT",free:"100",locked:"0"}]});
    if (url.pathname === "/api/v3/ticker/price" || url.pathname === "/fapi/v3/balance" || url.pathname === "/fapi/v2/positionRisk") return j([]);
    if (url.pathname === "/fapi/v3/account") return j({totalMarginBalance:"0",positions:[]});
    if (url.pathname === "/sapi/v1/asset/get-funding-asset") return fundingDenied
      ? new Response(JSON.stringify({code:-2015,msg:"permission denied"}),{status:401})
      : j([{asset:"USDT",free:"50",freeze:"0",locked:"0",withdrawing:"0"}]);
    throw Error("unexpected URL");
  });
  const connected = await route.POST(request({action:"connect",provider:"binance",credentials:fakeCredentials}));
  assert.equal(connected.status,200);
  const before = await state();
  const binanceBefore = before.snapshots.filter(row=>row.provider==="binance");
  assert.equal(binanceBefore.length,1);
  assert.equal(binanceBefore[0].account_net_usd,150);
  fundingDenied = true;
  const refreshed = await route.POST(request({action:"sync",provider:"binance"}));
  const result = await refreshed.json();
  assert.equal(result.ok,false);
  assert.match(result.results[0].error,/조회 범위가 축소/);
  const after = await state();
  assert.deepEqual(after.snapshots.filter(row=>row.provider==="binance"),binanceBefore);
  assert.equal(after.connections.find(row=>row.provider==="binance").last_synced_at,before.connections.find(row=>row.provider==="binance").last_synced_at);
});
