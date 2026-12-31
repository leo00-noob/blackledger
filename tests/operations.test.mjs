import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const dir=mkdtempSync(join(tmpdir(),"blackledger-ops-"));
process.env.TURSO_DATABASE_URL=`file:${join(dir,"ops.db")}`;
process.env.DASHBOARD_PASSWORD="fake-ops-password";
process.env.CREDENTIAL_ENCRYPTION_KEY=Buffer.alloc(32,17).toString("base64url");
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.VERCEL;
const {createSession,SESSION_COOKIE}=await import("@/lib/server/auth.ts");
const {ensureDatabase,getDbClient}=await import("@/db/index.ts");
const connection=await import("../app/api/connections/route.ts");
const cost=await import("../app/api/cost-basis/route.ts");
const portfolio=await import("../app/api/portfolio/route.ts");
const health=await import("../app/api/health/route.ts");
const {readJsonObject,requireSameOrigin}=await import("@/lib/server/request-guard.ts");
const {operationalEvent}=await import("@/lib/server/operational-events.ts");
const {checkHealth}=await import("../scripts/healthcheck.mjs");
let token;
test.before(async()=>{token=await createSession(); await ensureDatabase();});
test.after(()=>{getDbClient().close();rmSync(dir,{recursive:true,force:true});});
function req(body, extra={}, method="POST", path="connections") {
  return new Request("https://example.test/api/"+path,{method,headers:{"content-type":"application/json",cookie:`${SESSION_COOKIE}=${token}`,...extra},body});
}

test("public health endpoint is uncached and returns liveness only",async()=>{
  const response=await health.GET();
  assert.equal(response.status,200);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.deepEqual(await response.json(),{status:"ok",scope:"liveness"});
});
test("bounded reader rejects malformed JSON, non-objects and unsupported content types",async()=>{
  for(const body of ["{","null","[]","1","\"a\""]) {
    await assert.rejects(readJsonObject(req(body)),err=>err.status===400);
  }
  await assert.rejects(readJsonObject(req("{}",{"content-type":"text/plain"})),err=>err.status===415);
  assert.deepEqual(await readJsonObject(req('{"a":1}')),{a:1});
});
test("chunked request exceeds size limit despite missing declared length",async()=>{
  const stream=new ReadableStream({start(controller){
    controller.enqueue(new TextEncoder().encode('{"body":"'));
    controller.enqueue(new Uint8Array(66_000).fill(65));controller.close();
  }});
  const request=new Request("https://example.test/api/connections",{method:"POST",headers:{"content-type":"application/json",cookie:`${SESSION_COOKIE}=${token}`},body:stream,duplex:"half"});
  const response=await connection.POST(request);
  assert.equal(response.status,413);
  assert.equal(response.headers.get("cache-control"),"no-store");
});
test("cross-origin mutations to connections and cost basis are blocked before writing",async()=>{
  const db=getDbClient();
  const before=(await db.execute("SELECT count(*) AS n FROM connections")).rows[0].n;
  for(const headers of [{origin:"https://other.test"},{"sec-fetch-site":"cross-site"}]) {
    const response=await connection.POST(req(JSON.stringify({action:"disconnect",provider:"bybit"}),headers));
    assert.equal(response.status,403);
    for(const method of ["POST","DELETE"]) {
      const got=await cost[method](req('{"provider":"bybit","symbol":"BTC","averageEntryKrw":1}',headers,method,"cost-basis"));
      assert.equal(got.status,403);
    }
  }
  assert.equal((await db.execute("SELECT count(*) AS n FROM connections")).rows[0].n,before);
  assert.doesNotThrow(()=>requireSameOrigin(req("{}",{origin:"https://example.test"})));
});
test("mutations without authentication remain rejected",async()=>{
  const unauthorized=new Request("https://example.test/api/connections",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  assert.equal((await connection.POST(unauthorized)).status,401);
  assert.equal((await cost.POST(new Request("https://example.test/api/cost-basis",{method:"POST",body:"{}"}))).status,401);
});
test("malformed connection credential objects return a safe 400",async()=>{
  for(const credentials of [null,[],123,"private-test-string"]) {
    const response=await connection.POST(req(JSON.stringify({action:"connect",provider:"bybit",credentials})));
    assert.equal(response.status,400);
    assert.ok(!(await response.text()).includes("private-test-string"));
  }
});
test("operational logs contain only allowed event, status and elapsed time",t=>{
  const log=t.mock.method(console,"error",()=>{});
  operationalEvent("portfolio_read_failed",500,31.6);
  operationalEvent("secret-DO-NOT-LOG",500,0);
  assert.equal(log.mock.callCount(),1);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]),{component:"blackledger",event:"portfolio_read_failed",status:500,elapsedMs:32});
});
test("FX fallback warns without saving a cost basis based on a guessed rate",async t=>{
  t.mock.method(globalThis,"fetch",async()=>{throw new Error("secret-fake-network-failure");});
  const db=getDbClient();
  await db.execute("INSERT INTO connections (id,user_id,provider,label,encrypted_credentials) VALUES ('c','owner','bybit','test','fake')");
  const response=await cost.POST(req('{"provider":"bybit","symbol":"BTC","averageEntryKrw":1000}',{},"POST","cost-basis"));
  assert.equal(response.status,503);
  assert.match((await response.json()).error,/저장하지 않았습니다/);
  assert.equal((await db.execute("SELECT count(*) AS n FROM cost_basis_overrides")).rows[0].n,0);
  const p=await portfolio.GET(new Request("https://example.test/api/portfolio",{headers:{cookie:`${SESSION_COOKIE}=${token}`}}));
  assert.ok((await p.json()).warnings.some(w=>w.includes("임시 환율")));
});
test("unexpected DB failures return generic errors and safe monitoring events",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json([{trade_price:1400}]));
  const log=t.mock.method(console,"error",()=>{});
  await getDbClient().execute("DROP TABLE portfolio_snapshots");
  const response=await portfolio.GET(new Request("https://example.test/api/portfolio",{headers:{cookie:`${SESSION_COOKIE}=${token}`}}));
  assert.equal(response.status,500);
  const body=await response.text();
  assert.ok(!body.includes("portfolio_snapshots"));
  assert.ok(!body.includes("SELECT"));
  assert.ok(log.mock.calls.some(call=>JSON.parse(call.arguments[0]).event==="portfolio_read_failed"));
});
test("smoke check uses only GET and detects a regression in API authentication",async()=>{
  const calls=[];
  const mock=async(url,init)=>{
    calls.push([url.pathname,init.method,init.redirect]);
    switch(url.pathname) {
      case "/api/health": return health.GET();
      case "/": return new Response(null,{status:307,headers:{location:"/login"}});
      case "/login": return new Response("login");
      case "/api/portfolio": return Response.json({error:"login required"},{status:401,headers:{"cache-control":"no-store"}});
      default: return Response.json({unexpected:"test"},{status:200});
    }
  };
  const result=await checkHealth("https://example.test",mock);
  assert.equal(result.filter(check=>check.ok).length,4);
  assert.equal(result.find(check=>check.path==="/api/connections").ok,false);
  assert.ok(calls.every(([,method,redirect])=>method==="GET"&&redirect==="manual"));
  await assert.rejects(checkHealth("https://user:password@example.test",mock));
});
