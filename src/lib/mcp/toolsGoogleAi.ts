import { readGoogleAi } from "@/lib/googleAi/report";
import { SEARCH_TYPES } from "@/lib/googleAi/model";
import type { McpTool } from "./shared";

const definitions = [
  ["get_google_ai_performance", "Direct Google totals and daily performance", "series"],
  ["get_google_ai_pages", "Pages with returned AI and overall Search Console metrics", "pages"],
  ["get_google_ai_countries", "AI performance grouped by country", "countries"],
  ["get_google_ai_opportunities", "Deterministic Google AI growth opportunities", "opportunities"],
  ["get_google_ai_portfolio", "Website and platform Google AI performance", "portfolio"],
  ["get_google_ai_sync_status", "Coverage, sync results and outstanding backfill by property", "sync"],
] as const;

export const GOOGLE_AI_TOOLS: McpTool[] = definitions.map(([name, description, view]) => ({
  name, description: description + ". Reads locally stored data. Empty and missing responses are distinct from an API error.",
  cost: "local", readOnly: true, idempotent: true, openWorld: false,
  inputSchema: {
    type: "object",
    properties: {
      site: { type: "string", description: "Domain, exact Search Console property or OpenGSC site ID" },
      days: { type: "integer", minimum: 1, maximum: 480, default: 28 },
      startDate: { type: "string", format: "date" },
      endDate: { type: "string", format: "date" },
      searchType: { type: "string", enum: [...SEARCH_TYPES], default: "web" },
      limit: { type: "integer", minimum: 1, maximum: 500 },
    },
    ...(view === "pages" ? { required: ["site"] } : {}),
  },
  handler: async (userId, args) => {
    if (view === "pages" && !String(args.site ?? "").trim()) throw new Error("A site is required.");
    const report = await readGoogleAi(userId, args, view === "pages" || view === "opportunities");
    const sites = [...report.websites, ...report.platforms];
    const { startDate, endDate, searchType, dataDate, coverage, missing, autoSync } = report;
    const limit = Number(args.limit ?? 100);
    const state = sites.slice(0, limit).map(site => ({
      property: site.property, status: site.status, dataDate: site.dataDate,
      lastSuccessfulSync: site.lastSuccessfulSync, finalizedThrough: site.finalizedThrough, backfillNext: site.backfillNext,
      coveredDays: site.coveredDays, complete: site.complete, storedRows: site.recordCount,
      oldestStoredDate: site.oldestStoredDate, latestStoredDate: site.latestStoredDate, storedDays: site.storedDays,
      limited: site.limited, errorCode: site.errorCode,
    }));
    const values = {
      series: () => ({ totals: report.totals, series: report.series.slice(-limit) }),
      pages: () => ({ pages: sites[0]?.pages ?? [] }),
      countries: () => ({ countries: report.countries }),
      opportunities: () => ({ opportunities: sites.flatMap(site => site.opportunities.map(row => ({ website: site.website, ...row }))).slice(0, limit) }),
      portfolio: () => ({ totals: report.totals, websites: report.websites.slice(0, limit), platforms: report.platforms.slice(0, limit) }),
      sync: () => ({ autoSync, alerts: report.alerts }),
    };
    return { startDate, endDate, searchType, dataDate, coverage, missing, status: state, ...values[view]() };
  },
}));
