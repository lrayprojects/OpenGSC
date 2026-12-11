import { prisma } from "@/lib/prisma";
import { addDays, change, dateInZone, daysBetween, FIRST_DATE, percent, propertyLabel, SEARCH_TYPES, type Dimension, type Metric, type SearchType, type Slice } from "./model";

export class InvalidReport extends Error {}

export function parseOptions(args: Record<string, unknown>) {
  const type = args.searchType ?? "web";
  if (!SEARCH_TYPES.includes(type as SearchType)) throw new InvalidReport("Invalid search type");
  const validateDate = (value: unknown) => {
    if (value == null || value === "") return undefined;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || addDays(value, 0) !== value) throw new InvalidReport("Invalid date");
    return value;
  };
  const startDate = validateDate(args.startDate);
  const endDate = validateDate(args.endDate);
  if (startDate && endDate && startDate > endDate) throw new InvalidReport("Start date must precede end date");
  const days = args.days === "all" ? 0 : Number(args.days ?? 28);
  const limit = Number(args.limit ?? 100);
  if (!Number.isInteger(days) || days < 0 || days > 480 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new InvalidReport("Invalid days or limit");
  }
  return { type: type as SearchType, site: String(args.site ?? "").trim(), days, startDate, endDate, limit };
}

type Day = { date: string; slices: Slice[] };
const unpack = (day: { date: string; snapshot: string }): Day => ({ date: day.date, slices: JSON.parse(day.snapshot) });
const total = "total" as const;

function summarize(days: Day[], dimension: Dimension, scope: Slice["scope"]) {
  const rows = new Map<string, Metric>();
  const aggregations = new Set<string>();
  let limited = false;
  for (const day of days) {
    const slice = day.slices.find(item => item.dimension === dimension && item.scope === scope);
    if (!slice) continue;
    limited ||= slice.limited;
    if (slice.aggregation) aggregations.add(slice.aggregation);
    for (const row of slice.rows) {
      if (scope === "generativeAi" && row.impressions === 0 && row.clicks === 0) continue;
      const current = rows.get(row.key) ?? { impressions: 0, clicks: 0 };
      current.impressions += row.impressions;
      current.clicks += row.clicks;
      rows.set(row.key, current);
    }
  }
  return { rows, aggregations, limited };
}

function metrics(ai?: Metric, overall?: Metric, comparable = false) {
  return {
    impressions: ai?.impressions ?? null,
    clicks: ai?.clicks ?? null,
    ctr: percent(ai?.clicks, ai?.impressions),
    overallImpressions: overall?.impressions ?? null,
    overallClicks: overall?.clicks ?? null,
    impressionShare: comparable ? percent(ai?.impressions, overall?.impressions) : null,
    clickShare: comparable ? percent(ai?.clicks, overall?.clicks) : null,
  };
}

function matched(a: Set<string>, b: Set<string>) {
  return a.size === 1 && b.size === 1 && [...a][0] === [...b][0] && !a.has("auto");
}

function grouped(current: Day[], previous: Day[], dimension: Dimension) {
  const ai = summarize(current, dimension, "generativeAi");
  const overall = summarize(current, dimension, "overall");
  const prior = summarize(previous, dimension, "generativeAi");
  const comparable = matched(ai.aggregations, overall.aggregations);
  const previousComparable = matched(ai.aggregations, prior.aggregations);
  const keys = new Set([...ai.rows.keys(), ...overall.rows.keys(), ...prior.rows.keys()]);
  const rows = [...keys].map(key => {
    const value = ai.rows.get(key);
    const before = prior.rows.get(key);
    return {
      key, ...metrics(value, overall.rows.get(key), comparable),
      previousImpressions: before?.impressions ?? null,
      change: previousComparable ? change(value?.impressions, before?.impressions) : null,
    };
  }).sort((a, b) => (b.impressions ?? -1) - (a.impressions ?? -1) || (b.overallImpressions ?? -1) - (a.overallImpressions ?? -1));
  return { rows, visible: ai.rows.size, limited: ai.limited || overall.limited || prior.limited };
}

export type Opportunity = { kind: string; subject: string; suggestion: string };
function opportunities(pages: ReturnType<typeof grouped>, countries: ReturnType<typeof grouped>, sufficient: boolean, threshold: number) {
  const output: Opportunity[] = [];
  for (const row of pages.rows) {
    const push = (kind: string, suggestion: string) => output.push({ kind, subject: row.key, suggestion });
    if ((row.impressions ?? 0) >= threshold && row.ctr !== null && row.ctr < 1) push("High Impressions, Low CTR", "Review how clearly the page answers the questions it covers.");
    if (sufficient && row.change !== null && row.change <= -30 && (row.previousImpressions ?? 0) >= threshold) push("Declining AI Visibility", "Check for outdated information and review internal links.");
    if (sufficient && (row.impressions ?? 0) >= threshold && row.change !== null && row.change >= 50) push("Growing AI Visibility", "Review the clear answers and supporting references on this page when improving related pages.");
    if (sufficient && !pages.limited && row.previousImpressions === null && (row.impressions ?? 0) >= threshold) push("Newly Visible Pages", "Check that the page's answers remain current and easy to find.");
    if (row.impressions === null && (row.overallImpressions ?? 0) >= threshold) push("Strong Search Performance, Limited AI Data", "Review page structure, sourcing and the completeness of its answers.");
  }
  for (const row of countries.rows) {
    if ((row.overallImpressions ?? 0) >= threshold && row.impressionShare !== null && row.impressionShare < 5) {
      output.push({ kind: "Country Growth Opportunities", subject: row.key, suggestion: "Review local terminology and the relevance of the content for this market." });
    }
  }
  return output;
}

export async function readGoogleAi(userId: string, args: Record<string, unknown>, detail = true) {
  const opts = parseOptions(args);
  const settings = await prisma.googleAiSettings.findUnique({ where: { userId } });
  const properties = await prisma.googleAiProperty.findMany({
    where: { userId },
    include: { syncs: { where: { searchType: opts.type } } },
    orderBy: [{ label: "asc" }, { property: "asc" }],
  });
  const known = await prisma.site.findMany({ where: { userId, archivedAt: null }, select: { id: true, url: true, siteId: true } });
  const exact = known.find(site => site.id === opts.site || site.siteId === opts.site);
  const selector = exact?.siteId ?? opts.site;
  const selectedProperty = properties.find(property => property.property === selector) ??
    properties.find(property => property.label === propertyLabel(selector) && property.connected && !property.shadowedBy) ??
    properties.find(property => property.label === propertyLabel(selector));
  const primary = selectedProperty?.shadowedBy
    ? properties.find(property => property.property === selectedProperty.shadowedBy) ?? selectedProperty
    : selectedProperty;
  const selected = selector ? primary ? [primary] : [] : properties.filter(property => !property.shadowedBy);
  const websiteProperties = selected.filter(property => !property.platform);
  const availableDates = selected.flatMap(property => property.connected ? property.syncs[0]?.latestDate ?? [] : []).sort();
  const endDate = opts.endDate ?? availableDates[0] ?? addDays(dateInZone("America/Los_Angeles"), -3);
  const start = opts.startDate ?? (opts.days ? addDays(endDate, 1 - opts.days) : FIRST_DATE);
  const startDate = start > endDate ? endDate : start;
  const length = daysBetween(startDate, endDate) + 1;
  if (length > 480) throw new InvalidReport("Date range exceeds 480 days");
  const previousEnd = addDays(startDate, -1);
  const previousStart = addDays(startDate, -length);
  const alerts = await prisma.googleAiAlert.findMany({
    where: { propertyId: { in: selected.map(property => property.id) }, searchType: opts.type },
    orderBy: { date: "desc" }, take: opts.limit,
  });

  const siteReports = [];
  for (const property of selected) {
    const sync = property.syncs[0];
    const days = sync ? await prisma.googleAiDay.findMany({
      where: { syncId: sync.id, date: { gte: previousStart, lte: endDate } },
      select: { date: true, snapshot: true }, orderBy: { date: "asc" },
    }) : [];
    const current = days.filter(day => day.date >= startDate).map(unpack);
    const previous = days.filter(day => day.date < startDate).map(unpack);
    const ai = summarize(current, total, "generativeAi");
    const overall = summarize(current, total, "overall");
    const prior = summarize(previous, total, "generativeAi");
    const complete = current.length === length;
    const comparisonReady = complete && previous.length === length;
    const aiTotal = ai.rows.get("");
    const previousTotal = prior.rows.get("");
    const pages = grouped(current, comparisonReady ? previous : [], "page");
    const countries = grouped(current, previous, "country");
    const devices = opts.type === "discover" ? null : grouped(current, previous, "device");
    const timeseries = current.map(day => {
      const a = summarize([day], total, "generativeAi");
      const o = summarize([day], total, "overall");
      return { date: day.date, ...metrics(a.rows.get(""), o.rows.get(""), matched(a.aggregations, o.aggregations)) };
    });
    const failure = sync?.status === "API Error" || sync?.status === "Permission Denied";
    const status = !property.connected ? "Not Connected" : failure ? sync.status : aiTotal ? "Success with Data" :
      complete ? "Success with No Data" : "Pending Sync";
    const stats = metrics(aiTotal, overall.rows.get(""), matched(ai.aggregations, overall.aggregations));
    const stored = sync ? await prisma.googleAiDay.aggregate({
      where: { syncId: sync.id }, _sum: { rowCount: true }, _min: { date: true }, _max: { date: true }, _count: true,
    }) : null;
    const mayCompare = comparisonReady && matched(ai.aggregations, prior.aggregations);
    siteReports.push({
      id: property.id, website: property.label, property: property.property, platform: property.platform, handle: property.handle,
      status, ...stats, comparable: matched(ai.aggregations, overall.aggregations) && !!aiTotal && overall.rows.has(""),
      pagesWithVisibility: pages.visible || null,
      clicksChange: mayCompare ? change(aiTotal?.clicks, previousTotal?.clicks) : null,
      impressionsChange: mayCompare ? change(aiTotal?.impressions, previousTotal?.impressions) : null,
      dataDate: current.filter(day => day.slices.some(slice => slice.dimension === "total" && slice.rows.length)).at(-1)?.date ?? null,
      finalizedThrough: sync?.latestDate ?? null, lastSuccessfulSync: sync?.lastSuccess ?? null,
      backfillNext: sync?.historicalNext && sync.historicalNext >= FIRST_DATE ? sync.historicalNext : null,
      errorCode: sync?.errorCode ?? null, coveredDays: current.length, complete,
      limited: pages.limited || countries.limited || !!devices?.limited,
      recordCount: stored?._sum.rowCount ?? null, storedDays: stored?._count ?? 0,
      oldestStoredDate: stored?._min.date ?? null, latestStoredDate: stored?._max.date ?? null,
      timeseries,
      pages: detail && selector ? pages.rows.slice(0, opts.limit) : [],
      countries: countries.rows,
      devices: devices?.rows ?? null,
      opportunities: detail ? opportunities(pages, countries, comparisonReady, settings?.minImpressions ?? 100).slice(0, opts.limit) : [],
    });
  }

  const missing = selector && !selected.length ? [selector] :
    !selector ? known.filter(site => !properties.some(property => property.property === site.siteId)).map(site => site.siteId) : [];
  const websites = siteReports.filter(site => !site.platform);
  const totalFrom = (rows: typeof websites) => {
    const matchedRows = rows.filter(row => row.comparable);
    const sum = (column: "impressions" | "clicks" | "overallImpressions" | "overallClicks" | "pagesWithVisibility", list = rows) => {
      const values = list.flatMap(row => row[column] === null ? [] : [row[column]]);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const impressions = sum("impressions");
    const clicks = sum("clicks");
    const overallImpressions = sum("overallImpressions");
    const overallClicks = sum("overallClicks");
    return {
      impressions, clicks, ctr: percent(clicks, impressions), overallImpressions, overallClicks,
      impressionShare: percent(sum("impressions", matchedRows), sum("overallImpressions", matchedRows)),
      clickShare: percent(sum("clicks", matchedRows), sum("overallClicks", matchedRows)),
      comparableSites: matchedRows.length,
      pagesWithVisibility: sum("pagesWithVisibility"),
      lastSuccessfulSync: rows.flatMap(row => row.lastSuccessfulSync ?? []).sort((a, b) => +b - +a)[0] ?? null,
    };
  };
  const portfolioRows = (selector && !websiteProperties.length ? siteReports : websites).filter(row => row.status !== "Not Connected");
  const chart = new Map<string, { impressions: number; clicks: number; count: number; comparableAi: number; comparableOverall: number; pairs: number }>();
  for (const site of portfolioRows) {
    for (const point of site.timeseries) {
      const value = chart.get(point.date) ?? { impressions: 0, clicks: 0, count: 0, comparableAi: 0, comparableOverall: 0, pairs: 0 };
      if (point.impressions !== null) {
        value.impressions += point.impressions;
        value.clicks += point.clicks ?? 0;
        value.count++;
      }
      if (point.impressionShare !== null && point.overallImpressions !== null) {
        value.comparableAi += point.impressions ?? 0;
        value.comparableOverall += point.overallImpressions;
        value.pairs++;
      }
      chart.set(point.date, value);
    }
  }
  const breakdown = (dimension: "countries" | "devices") => {
    const values = new Map<string, Metric>();
    for (const site of portfolioRows) {
      for (const row of site[dimension] ?? []) {
        if (row.impressions === null) continue;
        const value = values.get(row.key) ?? { impressions: 0, clicks: 0 };
        value.impressions += row.impressions;
        value.clicks += row.clicks ?? 0;
        values.set(row.key, value);
      }
    }
    return [...values].map(([key, value]) => ({ key, ...value, ctr: percent(value.clicks, value.impressions) }))
      .sort((a, b) => b.impressions - a.impressions).slice(0, opts.limit);
  };

  return {
    searchType: opts.type, startDate, endDate, previousStart, previousEnd,
    dataDate: siteReports.map(row => row.dataDate ?? "").sort().at(-1) || null,
    requestedProperty: selector || null,
    minImpressions: settings?.minImpressions ?? 100,
    autoSync: process.env.OPENGSC_GOOGLE_AI_SCHEDULER === "1" || process.env.OPENGSC_BACKGROUND_SCHEDULERS_DISABLED !== "1",
    totals: totalFrom(portfolioRows),
    websites: websites.map(({ timeseries, countries, devices, ...site }) => site),
    platforms: siteReports.filter(row => row.platform).map(({ timeseries, countries, devices, ...site }) => site),
    missing: missing.map(property => ({ property, website: propertyLabel(property), status: "Not Connected" })),
    countries: breakdown("countries"),
    devices: opts.type === "discover" ? null : breakdown("devices"),
    series: [...chart].sort(([a], [b]) => a.localeCompare(b)).map(([date, point]) => ({
      date, impressions: point.count ? point.impressions : null, clicks: point.count ? point.clicks : null,
      ctr: percent(point.clicks, point.impressions),
      impressionShare: point.pairs ? percent(point.comparableAi, point.comparableOverall) : null,
    })),
    alerts: alerts.map(alert => ({ ...alert, website: selected.find(property => property.id === alert.propertyId)?.label })),
    coverage: "Search Console can return only top rows. Page, country and device breakdowns may be incomplete. Portfolio shares use sites with comparable AI and overall rows.",
  };
}

export async function createWeeklyAlerts(property: { id: string; userId: string }, syncId: string, searchType: SearchType, date: string) {
  const days = await prisma.googleAiDay.findMany({
    where: { syncId, date: { gte: addDays(date, -13), lte: date } }, orderBy: { date: "asc" },
    select: { date: true, snapshot: true },
  });
  if (days.length !== 14) return;
  const current = days.slice(7).map(unpack);
  const previous = days.slice(0, 7).map(unpack);
  const a = summarize(current, total, "generativeAi");
  const b = summarize(previous, total, "generativeAi");
  const newest = a.rows.get("");
  const baseline = b.rows.get("");
  const settings = await prisma.googleAiSettings.findUnique({ where: { userId: property.userId } });
  const threshold = settings?.minImpressions ?? 100;
  const alerts: { kind: string; subject: string }[] = [];
  if (newest && baseline && baseline.impressions >= threshold && matched(a.aggregations, b.aggregations)) {
    const impressions = change(newest.impressions, baseline.impressions);
    const clicks = change(newest.clicks, baseline.clicks);
    if (impressions !== null && impressions <= -30) alerts.push({ kind: "AI Impressions Down 30%", subject: "" });
    if (impressions !== null && impressions >= 50) alerts.push({ kind: "AI Impressions Up 50%", subject: "" });
    if (clicks !== null && clicks <= -30 && baseline.clicks >= 10) alerts.push({ kind: "AI Clicks Down 30%", subject: "" });
  }
  if (newest && newest.impressions >= threshold) {
    const pages = grouped(current, previous, "page");
    if (!pages.limited) {
      for (const row of pages.rows.filter(row => row.previousImpressions === null && (row.impressions ?? 0) >= threshold).slice(0, 50)) {
        alerts.push({ kind: "Newly Visible Page", subject: row.key });
      }
    }
  }
  if (!alerts.length) return;
  const week = addDays(date, -((new Date(date).getUTCDay() + 6) % 7));
  for (const alert of alerts) {
    const key = { propertyId: property.id, searchType, date: week, ...alert };
    await prisma.googleAiAlert.upsert({ where: { propertyId_searchType_date_kind_subject: key }, create: key, update: {} });
  }
}
