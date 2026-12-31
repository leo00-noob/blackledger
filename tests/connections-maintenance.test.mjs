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

test("two overlapping successful refreshes can append only one snapshot", async t => {
  let release;
  const gate=new Promise(resolve=>{ release=resolve; });
  let arrived=0;
  t.mock.method(globalThis,"fetch",async input=>{
    const url=new URL(String(input));
    if(url.pathname==="/v1/ticker") return new Response(JSON.stringify([{trade_price:1400}]));
    if(url.pathname==="/v5/account/info") {
      if(++arrived===2) release();
      await gate;
      return ok({marginMode:"REGULAR_MARGIN"});
    }
    if(url.pathname==="/v5/account/wallet-balance") return ok({list:[{accountType:"UNIFIED",totalEquity:"120",coin:[{coin:"USDT",equity:"120",usdValue:"120"}]}]});
    if(url.pathname==="/v5/position/list") return ok({list:[]});
    throw Error("unexpected URL");
  });
  const before=await state();
  const responses=await Promise.all([route.POST(request({action:"sync",provider:"bybit"})),route.POST(request({action:"sync",provider:"bybit"}))]);
  const bodies=await Promise.all(responses.map(response=>response.json()));
  assert.equal(bodies.filter(body=>body.ok).length,1);
  assert.match(bodies.find(body=>!body.ok).results[0].error,/다른 연결 작업/);
  const after=await state();
  assert.equal(after.snapshots.length,before.snapshots.length+1);
  assert.equal(after.connections.find(row=>row.provider==="bybit").status,"connected");
});

test("a late failed refresh cannot overwrite successful newer status", async t => {
  let fail;
  const gate=new Promise(resolve=>{ fail=resolve; });
  let entered;
  const started=new Promise(resolve=>{ entered=resolve; });
  let calls=0;
  t.mock.method(globalThis,"fetch",async input=>{
    const url=new URL(String(input));
    if(url.pathname==="/v1/ticker") return new Response(JSON.stringify([{trade_price:1400}]));
    if(url.pathname==="/v5/account/info") {
      if(++calls===1) { entered(); await gate; return new Response(JSON.stringify({retCode:10005,retMsg:"permission denied"})); }
      return ok({marginMode:"REGULAR_MARGIN"});
    }
    if(url.pathname==="/v5/account/wallet-balance") return ok({list:[{accountType:"UNIFIED",totalEquity:"130",coin:[{coin:"USDT",equity:"130",usdValue:"130"}]}]});
    if(url.pathname==="/v5/position/list") return ok({list:[]});
    throw Error("unexpected URL");
  });
  const late=route.POST(request({action:"sync",provider:"bybit"}));
  await started;
  const good=await route.POST(request({action:"sync",provider:"bybit"}));
  assert.equal((await good.json()).ok,true);
  const goodState=await state();
  fail();
  assert.equal((await (await late).json()).ok,false);
  assert.deepEqual(await state(),goodState);
});

test("latest valuation includes dormant accounts despite 360+ newer observations and isolates users", async t => {
  t.mock.method(globalThis,"fetch",async()=>new Response(JSON.stringify([{trade_price:1400}])));
  const { buildPortfolio }=await import("@/lib/server/portfolio.ts");
  const db=getDbClient();
  const initial=await state();
  const userId=initial.connections[0].user_id;
  const active=initial.connections.find(row=>row.provider==="bybit");
  const dormant=initial.connections.find(row=>row.provider==="binance");
  const base=Date.now()-1000;
  const payload=initial.snapshots.find(row=>row.provider==="bybit").payload_json;
  await db.batch(Array.from({length:400},(_,i)=>({sql:"INSERT INTO portfolio_snapshots (id,connection_id,user_id,provider,account_net_usd,external_flow_usd,payload_json,synced_at) VALUES (?,?,?,?,?,?,?,?)",args:[`p3-test-${i}`,active.id,userId,active.provider,131+i,0,payload,new Date(base+i*1000).toISOString()]})),"write");
  await db.execute({sql:"INSERT INTO connections (id,user_id,provider,label,encrypted_credentials) VALUES ('foreign-conn','foreign-user','bybit','Foreign','fake')",args:[]});
  await db.execute({sql:"INSERT INTO portfolio_snapshots (id,connection_id,user_id,provider,account_net_usd,payload_json,synced_at) VALUES ('foreign-snap','foreign-conn','foreign-user','bybit',999999,?,?)",args:[payload,new Date(base+999999).toISOString()]});
  const portfolio=await buildPortfolio(userId);
  assert.equal(portfolio.accounts.find(row=>row.id===dormant.id).valueKrw,150*1400);
  assert.equal(portfolio.accounts.find(row=>row.id===active.id).valueKrw,530*1400);
  assert.equal(portfolio.totalNetWorthKrw,680*1400);
  assert.equal(portfolio.history.at(-1).valueKrw,portfolio.totalNetWorthKrw);
  assert.ok(portfolio.historyMeta.observationCount>=400);
  assert.equal(portfolio.accounts.length,2);
});

test("capped SQL history seeds dormant accounts, preserves totals, and hides ALL", async t => {
  t.mock.method(globalThis,"fetch",async()=>new Response(JSON.stringify([{trade_price:1400}])));
  const { buildPortfolio }=await import("@/lib/server/portfolio.ts");
  const db=getDbClient();
  const initial=await state();
  const active=initial.connections.find(row=>row.provider==="bybit");
  const payload=initial.snapshots.find(row=>row.provider==="bybit").payload_json;
  const base=new Date(Date.now()+24*60*60*1000).toISOString();
  // 10,050 scalar-only test rows with deterministic increasing UTC timestamps.
  await db.execute({sql:`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<10049)
    INSERT INTO portfolio_snapshots (id,connection_id,user_id,provider,account_net_usd,external_flow_usd,payload_json,synced_at)
    SELECT printf('cap-%05d',n),?,?,?,600+n,0,?,strftime('%Y-%m-%dT%H:%M:%fZ',julianday(?) + n/86400.0) FROM seq`,
    args:[active.id,active.user_id,active.provider,payload,base]});
  const portfolio=await buildPortfolio(active.user_id);
  assert.equal(portfolio.historyMeta.truncated,true);
  assert.equal(portfolio.historyMeta.observationCount,10000);
  assert.equal(portfolio.returns.all,null);
  assert.equal(portfolio.history[0].valueKrw,(650+150)*1400);
  assert.equal(portfolio.history.at(-1).valueKrw,portfolio.totalNetWorthKrw);
  assert.equal(portfolio.totalNetWorthKrw,(10649+150)*1400);
});

test("adding an already registered wallet chain is a no-op with checksum case variations", async t => {
  const { encryptJson }=await import("@/lib/server/crypto.ts");
  const db=getDbClient();
  const initial=await state();
  const userId=initial.connections.find(row=>row.provider==="bybit").user_id;
  const address="0x"+"a".repeat(40);
  const encrypted=await encryptJson({apiKey:"test",secretKey:"test",passphrase:"test",walletEntries:[{address,chains:["1"]}]});
  await db.execute({sql:"INSERT INTO connections (id,user_id,provider,label,encrypted_credentials) VALUES ('test-wallet',?,'okx_wallet','Wallet',?)",args:[userId,encrypted]});
  let providerRequests=0;
  t.mock.method(globalThis,"fetch",async input=>{
    const url=new URL(String(input));
    if(url.pathname==="/v1/ticker") return new Response(JSON.stringify([{trade_price:1400}]));
    providerRequests++;
    throw Error("unexpected provider fetch");
  });
  const before=await state();
  const response=await route.POST(request({action:"add_wallet_entries",provider:"okx_wallet",walletEntries:[{address:"0x"+"A".repeat(40),chains:["1"]}]}));
  assert.equal(response.status,200);
  assert.equal((await response.json()).ok,true);
  assert.equal(providerRequests,0);
  assert.deepEqual(await state(),before);
});
