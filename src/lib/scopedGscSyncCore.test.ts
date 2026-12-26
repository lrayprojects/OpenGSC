import test from "node:test";
import assert from "node:assert/strict";
import { due, fetchSnapshot, metricRows, scopedGscTargets } from "./scopedGscSyncCore";
const now = new Date("2026-12-26T13:00:00Z");
const row = (...keys:string[]) => ({keys,clicks:2,impressions:10,ctr:.2,position:4});
test("additional properties retain the legacy target and require on-demand mode", () => {
  const env = {
    OPENGSC_BACKGROUND_SCHEDULERS_DISABLED: "1",
    OPENGSC_SCOPED_GSC_SITE_ID: "existing",
    OPENGSC_SCOPED_GSC_PROPERTY: "sc-domain:existing.example",
    OPENGSC_SCOPED_GSC_ADDITIONAL_TARGETS: '{"brnd":"sc-domain:brndgrow.com","existing":"sc-domain:other.example","bad":4}',
  };
  assert.deepEqual(scopedGscTargets(env), [
    { siteId: "existing", property: "sc-domain:existing.example" },
    { siteId: "brnd", property: "sc-domain:brndgrow.com" },
  ]);
  assert.deepEqual(scopedGscTargets({ ...env, OPENGSC_BACKGROUND_SCHEDULERS_DISABLED: "0" }), []);
});
test("daily marker uses Israel calendar and permits catchup",()=>{
  assert.equal(due(null,now),true);
  assert.equal(due("2026-12-26",now),false);
  assert.equal(due("2026-12-26",new Date("2026-12-26T22:01:00Z")),true);
});
test("final cutoff and mutually exclusive grains",async()=>{
  const calls:string[][]=[];
  const s=await fetchSnapshot(async (dims,from,to)=>{
    calls.push([...dims,from,to]);
    return dims.length===1?[row("2026-12-23")]:dims[0]==="date"?[row("2026-12-23","https://topboost.co.il/")]:[row("keyword","https://topboost.co.il/")];
  },now,"2026-12-18");
  assert.equal(s.end,"2026-12-23");
  assert.deepEqual(calls.map(c=>c.at(-1)),["2026-12-24","2026-12-23","2026-12-23"]);
  assert.deepEqual([s.property[0]?.url,s.property[0]?.query,s.pages[0]?.query,s.queries[0]?.query],["","","","keyword"]);
  assert.equal(s.queries[0]?.date.toISOString(),"2026-12-23T00:00:00.000Z");
});
test("missing or regressed data refuses replacement",async()=>{
  await assert.rejects(fetchSnapshot(async()=>[],now),/no property/);
  await assert.rejects(fetchSnapshot(async()=>[row("2026-12-23")],now,"2026-12-24"),/older/);
  await assert.rejects(fetchSnapshot(async dims=>dims.length===1?[row("2026-12-23")]:[],now),/Incomplete/);
});
test("duplicate or invalid grain cannot be committed",()=>{
  assert.throws(()=>metricRows("property",[row("2026-12-23"),row("2026-12-23")],"2026-12-01","2026-12-24"),/Duplicate/);
  assert.throws(()=>metricRows("page",[row("2026-12-23")],"2026-12-01","2026-12-24"),/keys/);
});
