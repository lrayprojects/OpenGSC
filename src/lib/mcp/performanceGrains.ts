// The sync stores three incompatible grains in DailyMetric. Never sum them together.
export const propertyGrain = { searchType: "web", url: "", query: "" } as const;
export const pageGrain = { searchType: "web", url: { not: "" }, query: "" } as const;
export const querySnapshotGrain = { searchType: "web", url: { not: "" }, query: { not: "" } } as const;
export const day = 86_400_000;
export const dateKey = (d: Date) => d.toISOString().slice(0, 10);
export const utcDay = (d: Date) => new Date(dateKey(d) + "T00:00:00.000Z");
export function metricWindow(latest: Date, days: number) {
  const endExclusive = new Date(utcDay(latest).getTime() + day);
  const start = new Date(endExclusive.getTime() - days * day);
  return { start, endExclusive, days, from: dateKey(start), to: dateKey(latest) };
}
export type MetricRow = { url: string; query: string; date: Date; clicks: number; impressions: number; position: number };
export function summarize(rows: MetricRow[]) {
  let clicks = 0, impressions = 0, weighted = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    weighted += row.position * row.impressions;
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  return { clicks, impressions, ctrPercent: impressions ? round(100 * clicks / impressions) : 0,
    avgPosition: impressions ? round(weighted / impressions) : null };
}
export function groupMetrics(rows: MetricRow[], dim: "url" | "query") {
  const groups = new Map<string, MetricRow[]>();
  for (const row of rows) {
    const key = row[dim];
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups].map(([key, records]) => ({ key, ...summarize(records) }));
}
export const coveredDays = (rows: MetricRow[]) => new Set(rows.map(r => dateKey(r.date))).size;
