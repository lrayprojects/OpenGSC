import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchSlice, finalDate, quotaError, statusCode, type googleClient } from "./google";
import { addDays, change, covers, dateInZone, percent, plans } from "./model";
import { parseOptions } from "./report";

type Client = ReturnType<typeof googleClient>;
function fake(request: (request: { url: string; data: Record<string, unknown> }) => unknown) {
  return { request: async (options: Parameters<typeof request>[0]) => ({ data: request(options) }) } as unknown as Client;
}

test("Google AI REST preserves the property and requests documented dimensions and scope", async () => {
  const property = "https://www.example.com/section/";
  const output = await fetchSlice(fake(({ url, data }) => {
    assert.equal(url, "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2Fsection%2F/searchAnalytics/query");
    assert.deepEqual(data, {
      type: "webMultimodal", scope: "generativeAi", dimensions: ["page"], rowLimit: 25000,
      startRow: 0, startDate: "2026-12-08", endDate: "2026-12-08", dataState: "final", aggregationType: "auto",
    });
    return { responseAggregationType: "byPage", rows: [{ keys: [property], clicks: 2, impressions: 10, position: 9 }] };
  }), property, "webMultimodal", "2026-12-08", { dimension: "page", scope: "generativeAi" });
  assert.deepEqual(output.rows, [{ key: property, clicks: 2, impressions: 10 }]);
  assert.ok(plans("discover").every(plan => plan.dimension !== "device"));
  assert.ok(plans("web").some(plan => plan.dimension === "device"));
});

test("pagination deduplicates returned keys and flags the API's daily top-row limit", async () => {
  const calls: unknown[] = [];
  const slice = await fetchSlice(fake(({ data }) => {
    calls.push(data.startRow);
    if (data.startRow === 50000) return {};
    return {
      responseAggregationType: "byPage",
      rows: Array.from({ length: 25000 }, (_, i) => ({ keys: [String(i)], clicks: 0, impressions: 1 })),
    };
  }), "sc-domain:example.com", "discover", "2026-12-08", { dimension: "page", scope: "generativeAi" });
  assert.deepEqual(calls, [0, 25000, 50000]);
  assert.equal(slice.rows.length, 25000);
  assert.equal(slice.limited, true);
});

test("a successful empty response stays empty, and an authorization failure stays an error", async () => {
  const plan = { dimension: "total", scope: "generativeAi" } as const;
  const empty = await fetchSlice(fake(() => ({})), "sc-domain:example.com", "web", "2026-12-08", plan);
  assert.deepEqual(empty.rows, []);
  const denied = { response: { status: 403 } };
  await assert.rejects(fetchSlice(fake(() => { throw denied; }), "sc-domain:example.com", "web", "2026-12-08", plan),
    (error: unknown) => statusCode(error) === 403 && !quotaError(error));
  assert.equal(quotaError({ response: { status: 429 } }), true);
  assert.equal(quotaError({ response: { status: 403, data: { error: { errors: [{ reason: "quotaExceeded" }] } } } }), true);
});

test("Pacific date boundaries, finalization, weighted rates and overlapping properties", async () => {
  assert.equal(dateInZone("America/Los_Angeles", new Date("2026-12-11T05:00:00Z")), "2026-12-10");
  assert.equal(dateInZone("Asia/Jerusalem", new Date("2026-12-11T05:00:00Z")), "2026-12-11");
  assert.equal(await finalDate(fake(() => ({ metadata: { first_incomplete_date: "2026-12-09" } })), "sc-domain:example.com", "web", "2026-12-11"), "2026-12-08");
  assert.equal(addDays("2026-12-01", -1), "2026-11-30");
  assert.equal(percent(6, 200), 3);
  assert.equal(percent(null, 200), null);
  assert.equal(percent(1, 0), null);
  assert.equal(change(150, 100), 50);
  assert.equal(covers("sc-domain:example.com", "https://www.example.com/blog/"), true);
  assert.equal(covers("sc-domain:example.com", "https://notexample.com/"), false);
  assert.equal(covers("https://example.com/", "https://example.com/blog/"), true);
  assert.throws(() => parseOptions({ startDate: "2026-02-30" }), /Invalid date/);
});
