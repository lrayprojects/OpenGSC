// Free Search Console snapshot, using mutually exclusive grains and one final-data cutoff.
export type GscRow = { keys?: string[] | null; clicks?: number | null; impressions?: number | null; ctr?: number | null; position?: number | null };
export type Grain = "property" | "page" | "query";
export type Metric = { date: Date; url: string; query: string; searchType: "web"; clicks: number; impressions: number; ctr: number; position: number };
export type Query = (dims: string[], from: string, to: string) => Promise<GscRow[]>;
export type ScopedGscTarget = { siteId: string; property: string };

export function scopedGscTargets(env: NodeJS.ProcessEnv): ScopedGscTarget[] {
  if (env.OPENGSC_BACKGROUND_SCHEDULERS_DISABLED !== "1") return [];
  const targets = new Map<string, string>();
  const siteId = env.OPENGSC_SCOPED_GSC_SITE_ID;
  const property = env.OPENGSC_SCOPED_GSC_PROPERTY;
  if (siteId && property) targets.set(siteId, property);
  const extra = env.OPENGSC_SCOPED_GSC_ADDITIONAL_TARGETS;
  if (extra) {
    try {
      const entries: unknown = JSON.parse(extra);
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        throw new Error("Expected a JSON object");
      }
      for (const [id, value] of Object.entries(entries)) {
        if (id.trim() && typeof value === "string" && value.trim() && !targets.has(id)) {
          targets.set(id, value);
        }
      }
    } catch {
      console.warn("[scoped-gsc] invalid additional targets; keeping the existing target");
    }
  }
  return Array.from(targets, ([siteId, property]) => ({ siteId, property }));
}
export const dateKey = (d: Date) => d.toISOString().slice(0, 10);
export const shift = (d: string, n: number) => dateKey(new Date(Date.parse(d + "T00:00:00Z") + n * 86400000));
export const localDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
export const due = (last: string | null, now: Date) => last !== localDay(now);
export function metricRows(grain: Grain, rows: GscRow[], start: string, end: string): Metric[] {
  const seen = new Set<string>();
  return rows.map(r => {
    const keys = r.keys ?? [];
    if (keys.length !== (grain === "property" ? 1 : 2) || keys.some(k => !k)) throw new Error("Invalid GSC row keys");
    const day = grain === "query" ? end : keys[0]!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < start || day > end || !Number.isFinite(Date.parse(day))) throw new Error("Invalid GSC row date");
    const key = JSON.stringify(keys);
    if (seen.has(key)) throw new Error("Duplicate GSC row");
    seen.add(key);
    const numbers = [r.clicks ?? 0, r.impressions ?? 0, r.ctr ?? 0, r.position ?? 0];
    if (numbers.some(x => !Number.isFinite(x) || x < 0)) throw new Error("Invalid GSC metric");
    return {date: new Date(day + "T00:00:00Z"), url: grain === "property" ? "" : keys[1]!, query: grain === "query" ? keys[0]! : "", searchType:"web", clicks:numbers[0]!, impressions:numbers[1]!, ctr:numbers[2]!, position:numbers[3]!};
  });
}
export async function fetchSnapshot(query: Query, now: Date, latestStored?: string) {
  const requestedEnd = shift(dateKey(now), -2);
  const propertyStart = shift(requestedEnd, -30);
  const property = metricRows("property", await query(["date"], propertyStart, requestedEnd), propertyStart, requestedEnd);
  if (!property.length) throw new Error("Google returned no property rows; existing cache preserved");
  const end = property.map(r=>dateKey(r.date)).sort().at(-1)!;
  // Final-only data may lag provisional cached rows. Never replace a newer cache with an older one.
  if (latestStored && end < latestStored) throw new Error("Google final data older than stored cache");
  const detailStart = shift(end, -90);
  const pages = metricRows("page", await query(["date","page"], detailStart,end), detailStart,end);
  const queries = metricRows("query", await query(["query","page"], detailStart,end), detailStart,end);
  if (!pages.length || !queries.length) throw new Error("Incomplete Google detail snapshot; existing cache preserved");
  return {propertyStart, detailStart, end, property, pages, queries};
}
