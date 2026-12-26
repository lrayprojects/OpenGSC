import test from "node:test";
import assert from "node:assert/strict";
import { propertyGrain, pageGrain, querySnapshotGrain, metricWindow, summarize, groupMetrics, coveredDays } from "./performanceGrains.ts";
const date = new Date("2026-12-18T23:59:59.999Z");
const row = (url: string, query: string, clicks: number, impressions: number, position: number) => ({url,query,clicks,impressions,position,date});
test("mixed grains are disjoint and true property totals are not inflated", () => {
  const rows = [row("", "", 4, 724, 33.7), row("/p", "", 4, 834, 30), row("/p", "keyword", 141, 60140, 45)];
  assert.deepEqual(propertyGrain,{searchType:"web",url:"",query:""});
  assert.equal(pageGrain.query,"");
  assert.equal(querySnapshotGrain.query.not,"");
  const property = rows.filter(r=>r.url===""&&r.query==="");
  assert.equal(summarize(property).clicks,4);
  assert.equal(summarize(property).impressions,724);
  assert.equal(summarize(rows).clicks,149);
});
test("position and CTR use impression-weighted values", () => {
  const rows=[row("/p","",2,10,10),row("/p","",1,90,30)];
  assert.deepEqual(summarize(rows),{clicks:3,impressions:100,ctrPercent:3,avgPosition:28});
  assert.deepEqual(groupMetrics(rows,"url"),[{key:"/p",clicks:3,impressions:100,ctrPercent:3,avgPosition:28}]);
  assert.equal(coveredDays(rows),1);
});
test("date windows end on the last real synced day, not the server clock", () => {
  const w=metricWindow(date,7);
  assert.equal(w.from,"2026-12-12");assert.equal(w.to,"2026-12-18");
  assert.equal(w.endExclusive.toISOString(),"2026-12-19T00:00:00.000Z");
});
