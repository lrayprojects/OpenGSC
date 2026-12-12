// T4 — the in-process loop that spends Google's free URL Inspection quota for sites whose
// auto-check is on (docs/tasks/wave-oct/T4-index-autocheck.md).
//
// Same skeleton as serpmon/scheduler.ts: setInterval from instrumentation.ts, a `running` flag
// against overlap, permanent disable when the T4 tables aren't migrated yet. Every external
// operation runs inside withCallContext so the Google calls land in the provider log under the
// site owner.
//
// Each opted-in property can run every 10 minutes. A database lease prevents overlap.
// Refresh the sitemap when stale, inspect a bounded batch, update real coverage and
// deduplicate loss alerts per site and UTC day.

import { randomUUID } from "node:crypto";
import { syncSitemapInventory } from "@/lib/sitemap/sync";
import { inspectionInventory, liveCanonical } from "./inventory";
import { prisma } from "@/lib/prisma";
import { notifyUser } from "@/lib/notify";
import { NOTIFY_L, normalizeLang, type NotifyLang } from "@/lib/notifyI18n";
import { rawQuery } from "@/lib/db/raw";
import { resolveCaptureBodies } from "@/lib/providerLog/bodies";
import { withCallContext } from "@/lib/providerLog/context";
import { isIndexedCoverage, msUntilPacificMidnight, pickInspectBatch, statusIndexed, utcDayString } from "./queue";
import { indexingTablesMissing, remainingToday, quotaToday } from "./quota";
import { inspectUrls, parseIndexInspect } from "./inspect";
import { collectLosses } from "./status";

const TICK_MS = 10 * 60_000;          // the contract's 10-minute tick
const TICK_BUDGET_MS = 8 * 60_000;    // leave 2 min of the tick free; pacing alone is ≥1 s/URL
const FIRST_TICK_MS = 15_000;         // first pass shortly after boot, like the other loops
const PER_SITE_PER_TICK = 8;        // hard cap per site per tick, whatever the smear says
const COVERAGE_WINDOW_DAYS = 90;      // rows older than this are pruned by the coverage write

const LEASE_MS = 5 * 60_000;
const SITEMAP_MAX_AGE_MS = 24 * 60 * 60_000;

let started = false;
let running = false;
let disabled = false;
let kickQueued = false;
/** Rotates which owner/site a tick starts with — the round-robin fairness knob. */
let rrCursor = 0;

interface OptedInSite {
  id: string;
  userId: string;
  siteId: string; // the GSC property (quota ledger key)
  url: string;
  settings: ReturnType<typeof parseIndexInspect>;
  sitemapUrl: string | null;
  lastSitemapSync: Date | null;
}

async function optedInSites(): Promise<OptedInSite[]> {
  const sites = await prisma.site.findMany({
    where: { indexInspect: { not: null }, archivedAt: null },
    select: { id: true, userId: true, siteId: true, url: true, indexInspect: true, sitemapUrl: true, lastSitemapSync: true },
  });
  return sites
    .map(s => ({ ...s, settings: parseIndexInspect(s.indexInspect) }))
    .filter(s => s.settings.on);
}

/** Today's IndexCoverageDaily row for one site, computed from its active SitemapUrl rows. */
async function writeDailyCoverage(site: OptedInSite, day: string): Promise<void> {
  const [total, grouped] = await Promise.all([
    prisma.sitemapUrl.count({ where: { siteId: site.id, inventoryStatus: "active" } }),
    prisma.sitemapUrl.groupBy({
      by: ["googleCoverage", "googleVerdict", "googleStatus"],
      where: { siteId: site.id, inventoryStatus: "active" },
      _count: { _all: true },
    }),
  ]);

  let indexed = 0;
  let notIndexed = 0;
  const reasons = new Map<string, number>();
  for (const g of grouped) {
    const n = g._count._all;
    // Fresh rows carry (coverage, verdict); rows last inspected before T4 carry only the
    // combined googleStatus column. Unknown on both → unknown, never a guess.
    const verdict = isIndexedCoverage(g.googleCoverage ?? null, g.googleVerdict ?? null) ?? statusIndexed(g.googleStatus);
    if (verdict === true) indexed += n;
    else if (verdict === false) {
      notIndexed += n;
      const reason = g.googleCoverage ?? g.googleStatus ?? "unknown";
      reasons.set(reason, (reasons.get(reason) ?? 0) + n);
    }
  }
  const reasonsJson = JSON.stringify(
    Object.fromEntries([...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v])),
  );

  await prisma.indexCoverageDaily.upsert({
    where: { siteId_day: { siteId: site.id, day } },
    create: { siteId: site.id, day, total, indexed, notIndexed, unknown: Math.max(0, total - indexed - notIndexed), reasons: reasonsJson },
    update: { total, indexed, notIndexed, unknown: Math.max(0, total - indexed - notIndexed), reasons: reasonsJson },
  });
  // Coverage is read as a 90-day series; trim the tail so one site can't grow it forever.
  await prisma.indexCoverageDaily.deleteMany({
    where: { siteId: site.id, day: { lt: utcDayString(new Date(Date.now() - COVERAGE_WINDOW_DAYS * 86_400_000)) } },
  }).catch(() => { /* prune is best-effort */ });
}

/** Share one property lease between the scheduler and the run-now action. */
export async function runInspectionBatch(site: OptedInSite, limit: number, automatic: boolean) {
  const now = new Date();
  const leaseToken = randomUUID();
  const property = site.siteId;
  const nextTick = new Date(now.getTime() + TICK_MS);
  const schedule = await prisma.indexInspectionSchedule.findUnique({
    where: { property }, select: { nextTick: true },
  });
  if (automatic && schedule?.nextTick && schedule.nextTick > now) return { outcomes: [], reason: "not_due" };
  if (!schedule) {
    await prisma.indexInspectionSchedule.upsert({ where: { property }, create: { property }, update: { property } });
  }
  const acquired = await prisma.indexInspectionSchedule.updateMany({
    where: {
      property,
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      ...(automatic ? { AND: [{ OR: [{ nextTick: null }, { nextTick: { lte: now } }] }] } : {}),
    },
    data: { leaseToken, leaseUntil: new Date(now.getTime() + LEASE_MS),
      ...(automatic ? { lastTick: now, nextTick } : {}) },
  });
  if (!acquired.count) return { outcomes: [], reason: "busy" };

  let lastError: string | null = null;
  let lastSuccess: Date | undefined;
  try {
    let syncedAt = site.lastSitemapSync;
    if (automatic && (!syncedAt || now.getTime() - syncedAt.getTime() >= SITEMAP_MAX_AGE_MS)) {
      const sync = await syncSitemapInventory(site);
      const result = await sync.json();
      if (!sync.ok || result.partial) {
        lastError = result.error === "sync_running" ? "sitemap_sync_running" : "sitemap_refresh_failed";
        return { outcomes: [], reason: lastError };
      }
      syncedAt = new Date(result.syncedAt);
    }

    const remaining = await remainingToday(property, site.settings.dailyBudget);
    if (!remaining) {
      const quota = await quotaToday(property);
      lastError = quota.exhausted ? "quota_exhausted" : null;
      return { outcomes: [], reason: lastError ?? "budget_spent" };
    }

    const rows = await inspectionInventory(site.id, property, syncedAt);
    const candidates = pickInspectBatch(rows, now, Math.min(100, limit * 4));
    const batch: string[] = [];
    for (const { url } of candidates) {
      if (batch.length >= Math.min(limit, remaining)) break;
      try {
        if (await liveCanonical(url)) {
          batch.push(url);
          continue;
        }
        // Give later candidates a turn on the next tick. Revalidate this URL tomorrow.
        await prisma.sitemapUrl.updateMany({
          where: { siteId: site.id, url, lastSeenAt: syncedAt ?? undefined },
          data: { googleAutoRetryAt: new Date(now.getTime() + SITEMAP_MAX_AGE_MS) },
        });
      } catch {
        lastError = "sitemap_url_validation_failed";
      }
    }

    const captureBodies = await resolveCaptureBodies(site.userId);
    const outcomes = await withCallContext(
      { userId: site.userId, feature: automatic ? "index-cron" : "index-run-now", captureBodies },
      () => inspectUrls(site.userId, site.id, batch, {
        auto: true,
        beforeUrl: async url => {
          const current = await prisma.site.findUnique({
            where: { id: site.id }, select: { indexInspect: true, archivedAt: true },
          });
          const settings = parseIndexInspect(current?.indexInspect);
          if (!current || current.archivedAt || (automatic && !settings.on)) return "stop";
          const clock = new Date();
          const renewed = await prisma.indexInspectionSchedule.updateMany({
            where: { property, leaseToken, leaseUntil: { gt: clock } },
            data: { leaseUntil: new Date(clock.getTime() + LEASE_MS) },
          });
          if (!renewed.count) return "stop";
          const claimed = await prisma.sitemapUrl.updateMany({
            where: {
              siteId: site.id, url, inventoryStatus: "active", lastSeenAt: syncedAt ?? undefined,
              OR: [{ googleAutoRetryAt: null }, { googleAutoRetryAt: { lte: clock } }],
            },
            data: { googleAutoRetryAt: new Date(clock.getTime() + TICK_MS) },
          });
          return claimed.count ? settings.dailyBudget : "skip";
        },
      }),
    );
    const ok = outcomes.filter(outcome => outcome.ok).length;
    if (ok) lastSuccess = new Date();
    const failure = outcomes.find(outcome => !outcome.ok);
    if (failure) lastError = failure.quotaExhausted ? "quota_exhausted"
      : failure.error === "property_not_verified" || failure.error === "no_google_account" || failure.error === "google_rate_limit"
        ? failure.error : "google_inspection_failed";
    if (automatic) {
      await writeDailyCoverage(site, utcDayString(now));
      console.log("[index-cron] " + site.url + ": inspected " + ok + "/" + batch.length + (lastError ? " (" + lastError + ")" : ""));
    }
    return { outcomes, reason: undefined };
  } catch (error) {
    lastError = "inspection_batch_failed";
    throw error;
  } finally {
    await prisma.indexInspectionSchedule.updateMany({
      where: { property, leaseToken },
      data: { leaseToken: null, leaseUntil: null, ...(automatic ? { lastSuccess, lastError } : {}) },
    });
  }
}

/** The index-loss notification for one site (≤ 1 per UTC day via AlertEvent dedupe). */
async function deliverLossAlert(site: OptedInSite, utcDay: string): Promise<void> {
  if (!site.settings.alertOnLoss) return;
  const losses = (await collectLosses(site.id, 1, 200)).filter(l => l.clicks28d > 0);
  if (!losses.length) return;

  // The user's alert language, exactly as alertScheduler resolves it (saved from the UI).
  let lang: NotifyLang = "en";
  try {
    const rows = await rawQuery<{ alertSettings?: string | null }[]>(
      `SELECT alertSettings FROM "User" WHERE id = ?`, site.userId,
    );
    const raw = rows?.[0]?.alertSettings;
    lang = normalizeLang(raw ? JSON.parse(raw).lang : undefined);
  } catch { /* column/table missing → English */ }
  const L = NOTIFY_L[lang];

  const shown = losses.slice(0, 10).map(l => `${l.url} — ${l.coverageState ?? ""} — ${l.clicks28d}`);
  if (losses.length > 10) shown.push(L.digestMore(losses.length - 10));
  const title = L.indexLossTitle(site.url.replace(/^https?:\/\//, "").replace(/^sc-domain:/, ""));
  const message = L.indexLossMsg(
    site.url.replace(/^https?:\/\//, "").replace(/^sc-domain:/, ""),
    losses.length,
    shown.join("\n"),
  );

  const dedupeKey = `index_loss:${site.id}:${utcDay}`;
  try {
    await prisma.alertEvent.create({
      data: { userId: site.userId, type: "index_loss", siteId: site.id, title, message, dedupeKey },
    });
  } catch {
    return; // already alerted today — the dedupe is the whole point
  }
  const ok = await notifyUser(site.userId, `${title}\n\n${message}`, { event: "index" });
  if (ok) {
    await prisma.alertEvent.updateMany({ where: { userId: site.userId, dedupeKey }, data: { sent: true } });
  }
}

async function tick(): Promise<void> {
  if (running || disabled) return;
  running = true;
  const deadline = Date.now() + TICK_BUDGET_MS;
  try {
    const now = new Date();
    const utcDay = utcDayString(now);
    const sites = await optedInSites();
    if (!sites.length) return;

    // Round-robin: rotate the flattened site list so each tick starts
    // with a different site — with several big sites of one owner, no site monopolises ticks.
    // Grouping by owner is preserved implicitly: the list is interleaved by rotation, and
    // sequential inspection (one site at a time) means one owner's sites can't run in parallel
    // against the same per-minute pace anyway.
    const ordered = sites.map((_, i) => sites[(rrCursor + i) % sites.length]);
    rrCursor = (rrCursor + 1) % Math.max(1, sites.length);
    for (const site of ordered) {
      if (Date.now() >= deadline) break; // remaining sites get the next tick
      try {
        const remaining = await remainingToday(site.siteId, site.settings.dailyBudget);
        const slots = Math.max(1, Math.ceil(msUntilPacificMidnight(now) / TICK_MS));
        const batch = await runInspectionBatch(site, Math.min(PER_SITE_PER_TICK, Math.max(1, Math.ceil(remaining / slots))), true);
        if (batch.outcomes.some(outcome => outcome.ok)) await deliverLossAlert(site, utcDay);
      } catch (e) {
        if (indexingTablesMissing(e)) throw e;
        console.warn(`[index-cron] batch ${site.url} failed:`, e);
      }
    }

  } catch (e) {
    if (indexingTablesMissing(e)) {
      // Pulled-but-not-restarted instance: db push runs at container start.
      disabled = true;
      console.warn("[index-cron] InspectionQuota/IndexCoverageDaily tables missing — scheduler disabled until restart");
      return;
    }
    console.warn("[index-cron] tick failed:", e);
  } finally {
    running = false;
  }
}

export function startIndexScheduler(): void {
  if (started) return;
  started = true;
  console.log("[index-cron] scheduler started");
  setTimeout(tick, FIRST_TICK_MS);
  setInterval(tick, 30_000);
}

/**
 * Wake the loop now (after settings were saved or a manual batch ran) instead of waiting up to
 * 10 minutes. Coalesced like serpmon's kick: a burst queues exactly one immediate tick, and a
 * tick already in flight makes this a no-op.
 */
export function kickIndexScheduler(): void {
  if (!started || running || disabled || kickQueued) return;
  kickQueued = true;
  setTimeout(() => {
    kickQueued = false;
    void tick();
  }, 0);
}
