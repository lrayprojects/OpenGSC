export const FIRST_DATE = "2026-05-18";
export const SEARCH_TYPES = ["web", "webMultimodal", "discover"] as const;
export type SearchType = typeof SEARCH_TYPES[number];
export type Dimension = "total" | "page" | "country" | "device";
export type Scope = "overall" | "generativeAi";
export type Metric = { impressions: number; clicks: number };
export type Row = Metric & { key: string };
export type Slice = { dimension: Dimension; scope: Scope; aggregation: string; limited: boolean; rows: Row[] };
export const PRIORITY = ["brndgrow.com", "versaboost.com", "topboost.co.il", "gipanels.com", "sopanels.com", "growverio.com", "yallacruise.co.il"];

export function dateInZone(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone }).format(now);
}

export function addDays(date: string, days: number) {
  const time = new Date(date + "T00:00:00Z");
  time.setUTCDate(time.getUTCDate() + days);
  return time.toISOString().slice(0, 10);
}

export function daysBetween(start: string, end: string) {
  return Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000);
}

export function percent(numerator?: number | null, denominator?: number | null) {
  return numerator != null && denominator != null && denominator > 0 ? 100 * numerator / denominator : null;
}

export function change(current?: number | null, previous?: number | null) {
  return current == null || previous == null ? null : percent(current - previous, previous);
}

export function propertyLabel(property: string) {
  if (property.startsWith("sc-domain:")) return property.slice(10);
  try { return new URL(property).hostname.replace(/^www\./, ""); }
  catch { return property; }
}

export function covers(outer: string, inner: string) {
  if (outer === inner || inner.startsWith("sc-creator-profile:") || outer.startsWith("sc-creator-profile:")) return false;
  if (outer.startsWith("sc-domain:")) {
    let host: string;
    try { host = inner.startsWith("sc-domain:") ? inner.slice(10) : new URL(inner).hostname; }
    catch { return false; }
    const domain = outer.slice(10);
    return host === domain || host.endsWith("." + domain);
  }
  return !inner.startsWith("sc-domain:") && inner.startsWith(outer.endsWith("/") ? outer : outer + "/");
}

export function plans(type: SearchType): { dimension: Dimension; scope: Scope }[] {
  const dimensions: Dimension[] = ["total", "page", "country"];
  if (type !== "discover") dimensions.push("device");
  return [
    ...dimensions.map(dimension => ({ dimension, scope: "generativeAi" as const })),
    { dimension: "total", scope: "overall" },
    { dimension: "page", scope: "overall" },
    { dimension: "country", scope: "overall" },
  ];
}
