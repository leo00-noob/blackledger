import assert from "node:assert/strict";
import test from "node:test";
import { buildPortfolioHistory, HISTORY_LIMIT } from "../lib/server/portfolio-history.ts";
const day = 86_400_000;
const now = Date.parse("2026-12-31T12:00:00Z");
const at = offset => new Date(now + offset * day).toISOString();
const row = (id, connectionId, syncedAt, accountNetUsd, externalFlowUsd = 0) =>
  ({id, connectionId, syncedAt, accountNetUsd, externalFlowUsd});
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} vs ${expected}`);

test("flow-adjusted return compounds from the last observation at or before cutoff", () => {
  const result = buildPortfolioHistory([
    row("a","a",at(-2),100,100),
    row("b","a",at(-1),110),
    row("c","a",at(-0.5),160,50),
    row("d","a",at(0),176),
  ],[],false,1400,now);
  close(result.returns.day,10);
  close(result.returns.all,21);
  close(result.dayChange.amount,16*1400);
  assert.equal(result.returns.week,null);
  assert.equal(result.returns.month,null);
  assert.equal(result.returns.year,null);
});
test("exact-timestamp observations are combined, first capital is the baseline", () => {
  const result = buildPortfolioHistory([
    row("a","a",at(-1),100,100), row("b","b",at(-1),100,100),
    row("c","a",at(0),110), row("d","b",at(0),110),
  ],[],false,1,now);
  assert.equal(result.history.length,2);
  assert.equal(result.history[0].externalFlowKrw,200);
  close(result.returns.day,10);
  close(result.returns.all,10);
});
test("short histories, stale observations and invalid denominators do not fabricate returns", () => {
  const short=buildPortfolioHistory([row("a","a",at(-0.5),100),row("b","a",at(0),110)],[],false,1,now);
  assert.equal(short.returns.day,null);
  const stale=buildPortfolioHistory([row("a","a",at(-3),100),row("b","a",at(-2),110)],[],false,1,now);
  assert.equal(stale.returns.day,null);
  const invalid=buildPortfolioHistory([row("a","a",at(-2),100),row("b","a",at(-1),0),row("c","a",at(0),100)],[],false,1,now);
  assert.equal(invalid.returns.day,null);
  assert.equal(invalid.returns.all,null);
  assert.equal(invalid.history.at(-1).returnPct,null);
});
test("large history retains dormant account seed, full-flow sums and bounded chart points", () => {
  const rows = Array.from({length: 1500},(_,i)=>row(String(i),"active",at(-400+400*i/1499),100+i,i ? 1 : 100));
  const result=buildPortfolioHistory(rows,[row("seed","dormant",at(-401),200)],true,1,now);
  assert.equal(result.history[0].valueKrw,300);
  assert.equal(result.history.at(-1).valueKrw,1799);
  assert.equal(result.returns.all,null);
  assert.equal(result.historyMeta.truncated,true);
  assert.equal(result.historyMeta.observationCount,1500);
  assert.ok(result.history.length <=600);
  assert.equal(result.history[0].at,at(-400));
  assert.equal(result.history.at(-1).at,at(0));
  assert.equal(result.history.reduce((sum,p)=>sum+p.externalFlowKrw,0),1599);
  assert.equal(result.returns.year,0);
  assert.equal(HISTORY_LIMIT,10000);
});
test("sampling keeps every range boundary and does not change computed return", () => {
  const rows = Array.from({length:1000},(_,i)=>row(String(i),"a",at(-2+2*i/999),100+i));
  const result=buildPortfolioHistory(rows,[],false,1,now);
  const baseline=rows.findLast(r=>Date.parse(r.syncedAt)<=now-day);
  close(result.returns.day, (1099/baseline.accountNetUsd-1)*100);
  close(result.returns.all,999);
  assert.ok(result.history.length<=200);
  assert.equal(result.history.at(-1).valueKrw,1099);
});
