import assert from "node:assert/strict";
import test from "node:test";
const { syncProvider } = await import("@/lib/server/providers.ts");
const { fetchJson } = await import("@/lib/server/http.ts");
const { assertSnapshotSafe } = await import("@/lib/server/snapshot-guard.ts");
const credentials = { apiKey: "test-key-123", secretKey: "test-secret-123", passphrase: "test-pass-123" };
const ok = result => ({ retCode: 0, result });
const json = value => new Response(JSON.stringify(value), { status: 200 });
const position = { symbol: "ETHUSDT", size: "2", side: "Buy", avgPrice: "100", markPrice: "110", positionValue: "220", unrealisedPnl: "20", leverage: "3", positionIdx: 1 };
const wallet = { list: [{ accountType: "UNIFIED", totalEquity: "500", coin: [{ coin: "USDT", equity: "500", usdValue: "500" }] }] };
function mock(t, handler) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(String(input));
    calls.push(url);
    const response = handler(url, options);
    return response instanceof Response ? response : json(response);
  });
  return calls;
}
function bybit(url) {
  if (url.pathname === "/v5/account/wallet-balance") return ok(wallet);
  if (url.pathname === "/v5/account/info") return ok({ marginMode: "ISOLATED_MARGIN" });
  if (url.pathname === "/v5/position/list") return ok({ list: [], nextPageCursor: "" });
  throw Error("unexpected: " + url);
}
test("Bybit visits USDT and USDC pages, preserves hedge sides and correct margin mode", async t => {
  const calls = mock(t, url => {
    if (url.pathname !== "/v5/position/list") return bybit(url);
    if (url.searchParams.get("settleCoin") === "USDC") return ok({ list: [{ ...position, symbol: "BTCPERP" }] });
    if (url.searchParams.has("cursor")) {
      assert.equal(url.searchParams.get("cursor"), "opaque+/=cursor");
      return ok({ list: [{ ...position, side: "Sell", positionIdx: 2 }] });
    }
    return ok({ list: [position], nextPageCursor: "opaque+/=cursor" });
  });
  const snapshot = await syncProvider("bybit", credentials);
  assert.equal(snapshot.accountNetUsd, 500);
  assert.deepEqual(snapshot.positions.map(p => [p.symbol, p.side, p.marginMode]), [
    ["ETH", "LONG", "Isolated"], ["ETH", "SHORT", "Isolated"], ["BTC", "LONG", "Isolated"],
  ]);
  assert.equal(calls.filter(url => url.pathname === "/v5/position/list").length, 3);
  assert.equal(snapshot.positions.at(-1).contractSymbol, "BTCPERP");
});
for (const [name, response] of [
  ["permission error", { retCode: 10005, retMsg: "permission denied" }],
  ["missing success flag", { result: { list: [] } }],
  ["missing position list", ok({})],
  ["invalid numeric size", ok({ list: [{ ...position, size: "broken" }] })],
]) test("Bybit rejects " + name + " rather than empty positions", async t => {
  mock(t, url => url.pathname === "/v5/position/list" && url.searchParams.get("settleCoin") === "USDC" ? response : bybit(url));
  await assert.rejects(syncProvider("bybit", credentials), /Bybit|거래소 응답/);
});
test("Bybit rejects repeated cursors or duplicate position rows", async t => {
  mock(t, url => url.pathname === "/v5/position/list"
    ? ok({ list: [], nextPageCursor: "cycle" }) : bybit(url));
  await assert.rejects(syncProvider("bybit", credentials), /커서/);
});
test("Bybit preserves explicit zero account equity and valid empty position lists", async t => {
  mock(t, url => url.pathname === "/v5/account/wallet-balance" ? ok({ list: [{ ...wallet.list[0], totalEquity: "0" }] }) : bybit(url));
  const result = await syncProvider("bybit", credentials);
  assert.equal(result.accountNetUsd, 0);
  assert.equal(result.holdings.reduce((sum, holding) => sum + holding.valueUsd, 0), 0);
  assert.deepEqual(result.positions, []);
});
test("HTTP 200 malformed JSON is not an empty successful account; signed requests never follow redirects or cache", async t => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    return new Response("<html>bad gateway</html>", { status: 200 });
  });
  await assert.rejects(fetchJson("https://example.test/api"), /JSON/);
});
test("network errors and provider credential echoes do not expose secrets", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("https://example.com?signature=supersecret"); });
  await assert.rejects(fetchJson("https://example.com"), error => !error.message.includes("supersecret") && /네트워크/.test(error.message));
  t.mock.restoreAll();
  mock(t, url => url.pathname === "/v5/account/wallet-balance" ? { retCode: 10005, retMsg: `invalid ${credentials.apiKey} ${credentials.secretKey}` } : bybit(url));
  await assert.rejects(syncProvider("bybit", credentials), error => !error.message.includes(credentials.apiKey) && !error.message.includes(credentials.secretKey) && error.message.includes("[redacted]"));
});
test("Binance HTTP-success missing balances fails rather than fabricating a zero snapshot", async t => {
  mock(t, url => {
    if (url.pathname === "/api/v3/account") return {};
    if (url.pathname === "/api/v3/ticker/price" || url.pathname === "/sapi/v1/asset/get-funding-asset") return [];
    return new Response(JSON.stringify({code: -2015, msg: "Invalid API-key"}), {status: 401});
  });
  await assert.rejects(syncProvider("binance", credentials), /현물 잔고/);
});
test("Binance keeps unpriced base asset units without assigning a fictitious dollar value", async t => {
  mock(t, url => {
    if (url.pathname === "/api/v3/account") return { balances: [{ asset: "XYZ", free: "3", locked: "2" }] };
    if (url.pathname === "/api/v3/ticker/price" || url.pathname === "/sapi/v1/asset/get-funding-asset" || url.pathname === "/fapi/v3/balance" || url.pathname === "/fapi/v2/positionRisk") return [];
    if (url.pathname === "/fapi/v3/account") return { totalMarginBalance: "0", positions: [] };
    throw Error("unexpected");
  });
  const result = await syncProvider("binance", credentials);
  assert.equal(result.holdings[0].amount, 5);
  assert.equal(result.holdings[0].priceUsd, 0);
  assert.equal(result.accountNetUsd, 0);
  assert.equal(result.coverage.valuation, false);
  assert.equal(result.coverage.positions, true);
});
test("Upbit keeps missing-price units and reports valuation gap", async t => {
  mock(t, url => url.pathname === "/v1/accounts" ? [{ currency: "XYZ", balance: "3", locked: "2", avg_buy_price: "100" }] : [{ market: "KRW-USDT", trade_price: 1400 }]);
  const result = await syncProvider("upbit", credentials);
  assert.equal(result.holdings[0].amount, 5);
  assert.equal(result.holdings[0].valueUsd, 0);
  assert.equal(result.coverage.valuation, false);
  assert.ok(result.warnings.length);
});
test("OKX deduplicates checksum case variants without double-counting balances", async t => {
  const calls = mock(t, url => url.pathname.includes("supported/chain") ? { code: "0", data: [{chainIndex: "1"}] } :
    { code: "0", data: [{ tokenAssets: [{ symbol: "ETH", balance: "1", tokenPrice: "100", chainIndex: "1" }] }] });
  const lower = "0x" + "ab".repeat(20);
  const upper = "0x" + "AB".repeat(20);
  const snapshot = await syncProvider("okx_wallet", { ...credentials, walletEntries: [{ address: lower, chains: ["1"] }, { address: upper, chains: ["1"] }] });
  assert.equal(snapshot.accountNetUsd, 100);
  assert.equal(calls.length, 2);
});
test("OKX missing token list fails instead of clearing wallet", async t => {
  mock(t, url => url.pathname.includes("supported/chain") ? { code: "0", data: [{ chainIndex: "1" }] } : { code: "0", data: [{}] });
  await assert.rejects(syncProvider("okx_wallet", { ...credentials, walletEntries: [{ address: "0x" + "ab".repeat(20), chains: ["1"] }] }), /토큰 잔고/);
});
const holding = { symbol: "BTC", amount: 1, priceUsd: 100, valueUsd: 100, category: "spot", venue: "Binance", account: "Spot" };
const base = { provider: "binance", accountNetUsd: 100, syncedAt: new Date().toISOString(), holdings: [holding], positions: [], warnings: [], coverage: { spot: true, funding: true, derivatives: true, positions: true, valuation: true } };
test("snapshot guard rejects regressing coverage, including wallet-equity-only futures", () => {
  for (const key of ["spot", "funding", "derivatives", "positions"]) assert.throws(() => assertSnapshotSafe({ ...base, coverage: { ...base.coverage, [key]: false } }, base), /이전 정상/);
  assert.doesNotThrow(() => assertSnapshotSafe({ ...base, holdings: [], accountNetUsd: 0 }, base));
});
test("snapshot guard retains priced prior asset on missing valuation, accepts new unknown asset with warning", () => {
  const unpriced = { ...holding, priceUsd: 0, valueUsd: 0 };
  const next = { ...base, holdings: [unpriced], coverage: { ...base.coverage, valuation: false }, accountNetUsd: 0 };
  assert.throws(() => assertSnapshotSafe(next, base), /시세/);
  assert.doesNotThrow(() => assertSnapshotSafe({ ...next, holdings: [{...unpriced, symbol: "NEW"}] }, base));
  assert.throws(() => assertSnapshotSafe({...base, accountNetUsd: NaN}), /평가액/);
});
test("known legacy wallet fallback can keep syncing without falsely claiming full positions", () => {
  const previous = { ...base, warnings: ["오픈 포지션은 불러오지 못했습니다"], coverage: { derivatives: true } };
  const next = { ...base, coverage: { derivatives: true, positions: false } };
  assert.doesNotThrow(() => assertSnapshotSafe(next, previous));
});

test("Bybit refuses the same open contract side returned in both settlement categories", async t => {
  mock(t, url => url.pathname === "/v5/position/list" ? ok({list:[position]}) : bybit(url));
  await assert.rejects(syncProvider("bybit", credentials), /중복 포지션/);
});
