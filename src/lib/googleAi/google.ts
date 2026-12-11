import { setTimeout as delay } from "node:timers/promises";
import { makeOAuth2, type GscAccount } from "@/lib/gscQuery";
import { addDays, type SearchType, type Slice } from "./model";

type OAuth = ReturnType<typeof makeOAuth2>;
type SiteEntry = { siteUrl: string; permissionLevel: string; platformProperty?: { platform?: string; handle?: string } };
type Response = {
  rows?: { keys?: string[]; impressions: number; clicks: number }[];
  responseAggregationType?: string;
  metadata?: { first_incomplete_date?: string };
};

export function statusCode(error: unknown) {
  const response = error as { response?: { status?: number }; status?: number };
  return response?.response?.status ?? response?.status ?? 0;
}

export function quotaError(error: unknown) {
  const response = error as { response?: { data?: { error?: { errors?: { reason?: string }[] } } } };
  return statusCode(error) === 429 || !!response?.response?.data?.error?.errors?.some(
    entry => /quota|rateLimit/i.test(entry.reason ?? ""),
  );
}

async function retry<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await request(); }
    catch (error) {
      const code = statusCode(error);
      if (attempt >= 3 || !(quotaError(error) || code >= 500 || code === 0)) throw error;
      const headers = (error as { response?: { headers?: { get?: (key: string) => string | null } } }).response?.headers;
      const retryAfter = headers?.get?.("retry-after");
      const seconds = Number(retryAfter);
      const retryMs = retryAfter ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()) : 0;
      if (retryMs > 30_000) throw error;
      await delay(Math.max(retryMs || 0, 1000 * 2 ** attempt) + Math.random() * 250);
    }
  }
}

export const googleClient = (account: GscAccount) => makeOAuth2(account);

export async function listProperties(auth: OAuth) {
  const result = await retry(() => auth.request<{ siteEntry?: SiteEntry[] }>({
    url: "https://www.googleapis.com/webmasters/v3/sites", timeout: 25_000, retry: false,
  }));
  return (result.data.siteEntry ?? []).filter(site => ["siteOwner", "siteFullUser", "siteRestrictedUser"].includes(site.permissionLevel));
}

async function query(auth: OAuth, property: string, body: Record<string, unknown>) {
  return (await retry(() => auth.request<Response>({
    url: `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
    method: "POST", data: body, timeout: 25_000, retry: false,
  }))).data;
}

export async function finalDate(auth: OAuth, property: string, type: SearchType, today: string) {
  const result = await query(auth, property, {
    startDate: addDays(today, -14), endDate: today, dimensions: ["date"], type,
    scope: "overall", dataState: "all",
  });
  const incomplete = result.metadata?.first_incomplete_date;
  return incomplete ? addDays(incomplete, -1) : null;
}

const ROW_LIMIT = 25_000;
export async function fetchSlice(auth: OAuth, property: string, type: SearchType, day: string, plan: Pick<Slice, "scope" | "dimension">): Promise<Slice> {
  const dimensions = plan.dimension === "total" ? [] : [plan.dimension];
  const rows = new Map<string, Slice["rows"][number]>();
  let aggregation = "";
  for (let startRow = 0; ; startRow += ROW_LIMIT) {
    const result = await query(auth, property, {
      startDate: day, endDate: day, type, scope: plan.scope, dimensions,
      rowLimit: ROW_LIMIT, startRow, dataState: "final",
      aggregationType: plan.dimension === "page" || type === "discover" ? "auto" : "byProperty",
    });
    aggregation = result.responseAggregationType ?? aggregation;
    const batch = result.rows ?? [];
    for (const row of batch) {
      const key = row.keys?.[0] ?? "";
      rows.set(key, { key, clicks: row.clicks, impressions: row.impressions });
    }
    // Search Analytics can return only top rows, with a documented daily ceiling.
    if (batch.length < ROW_LIMIT || startRow >= ROW_LIMIT * 2) {
      return { ...plan, aggregation, rows: [...rows.values()], limited: startRow + batch.length >= 50_000 };
    }
  }
}
