import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getUserGoogleAccounts } from "@/lib/gscQuery";
import { addDays, covers, dateInZone, FIRST_DATE, plans, PRIORITY, propertyLabel, SEARCH_TYPES, type SearchType } from "./model";
import { fetchSlice, finalDate, googleClient, listProperties, quotaError, statusCode } from "./google";
import { createWeeklyAlerts } from "./report";

const TICK_MS = 5 * 60_000;
const LOCK = "google-ai";
const ZONE = "Asia/Jerusalem";
type Client = ReturnType<typeof googleClient>;
type Property = Awaited<ReturnType<typeof prisma.googleAiProperty.findMany>>[number];

async function discover(userId: string) {
  const accounts = await getUserGoogleAccounts(userId);
  const credentials = new Map<string, Client[]>();
  const entries = new Map<string, { platform?: string; handle?: string }>();
  let failures = 0;
  let errorCode = 0;
  for (const account of accounts) {
    const client = googleClient(account);
    try {
      for (const entry of await listProperties(client)) {
        const clients = credentials.get(entry.siteUrl) ?? [];
        clients.push(client);
        credentials.set(entry.siteUrl, clients);
        entries.set(entry.siteUrl, entry.platformProperty ?? entries.get(entry.siteUrl) ?? {});
      }
    } catch (error) {
      failures++;
      errorCode = quotaError(error) ? 429 : statusCode(error);
    }
  }

  const known = await prisma.site.findMany({ where: { userId, archivedAt: null }, select: { siteId: true } });
  const eligible = [...entries.keys()];
  await prisma.$transaction(async tx => {
    for (const property of new Set([...eligible, ...known.map(site => site.siteId)])) {
      const connected = entries.has(property);
      const metadata = entries.get(property);
      const platform = property.startsWith("sc-creator-profile:") ? metadata?.platform ?? "Unknown platform" : null;
      const shadowedBy = eligible.find(outer => covers(outer, property) && !eligible.some(other => covers(other, outer))) ?? null;
      await tx.googleAiProperty.upsert({
        where: { userId_property: { userId, property } },
        create: { userId, property, label: propertyLabel(property), platform, handle: metadata?.handle, connected, shadowedBy },
        update: {
          ...(connected || failures === 0 ? { connected, shadowedBy, platform, handle: metadata?.handle ?? null } : {}),
        },
      });
    }
    if (!failures) {
      await tx.googleAiProperty.updateMany({
        where: { userId, property: { notIn: eligible } }, data: { connected: false, shadowedBy: null },
      });
    }
  }, { timeout: 30_000 });
  return { credentials, failed: failures > 0, errorCode };
}

async function authorized<T>(clients: Client[], callback: (client: Client) => Promise<T>) {
  let failure: unknown = { status: 403 };
  for (const client of clients) {
    try { return await callback(client); }
    catch (error) {
      failure = error;
      if (quotaError(error) || ![401, 403].includes(statusCode(error))) throw error;
    }
  }
  throw failure;
}

async function syncType(property: Property, searchType: SearchType, clients: Client[], scheduleDate: string, today: string, cutoff: number, manual: boolean) {
  const where = { propertyId_searchType: { propertyId: property.id, searchType } };
  const job = await prisma.googleAiSync.upsert({ where, update: {}, create: { propertyId: property.id, searchType } });
  if (!manual && job.retryAfter && job.retryAfter > new Date()) return;
  try {
    const latest = !manual && job.refreshTarget === scheduleDate && job.latestDate && job.latestDate >= addDays(today, -3)
      ? job.latestDate
      : await authorized(clients, async client =>
        await finalDate(client, property.property, searchType, today)
        ?? (searchType === "web" ? null : await finalDate(client, property.property, "web", today))
        ?? addDays(today, -3));
    const newRefresh = job.refreshTarget !== scheduleDate || job.latestDate !== latest || (manual && !job.refreshNext);
    const refreshStart = addDays(latest, -6);
    let refreshNext = newRefresh ? latest : job.refreshNext;
    let historicalNext = job.historicalNext ?? addDays(refreshStart, -1);
    // Catch up across downtime before returning to the historical checkpoint.
    const refreshFloor = newRefresh
      ? [refreshStart, ...(job.latestDate ? [addDays(job.latestDate, 1)] : []),
        ...(job.refreshNext && job.refreshFloor ? [job.refreshFloor] : [])].sort()[0]
      : job.refreshFloor ?? refreshStart;
    if (newRefresh) {
      await prisma.googleAiSync.update({
        where, data: { refreshTarget: scheduleDate, refreshNext, latestDate: latest, historicalNext, refreshFloor },
      });
    }
    const pending = () => !!refreshNext || historicalNext >= FIRST_DATE;
    for (let count = 0; count < 7 && pending() && Date.now() < cutoff; count++) {
      const refreshing = refreshNext !== null;
      const day: string = refreshNext ?? historicalNext;
      const snapshot = await authorized(clients, async client => {
        const requested = plans(searchType);
        const slices = [];
        for (let offset = 0; offset < requested.length; offset += 3) {
          const responses = await Promise.allSettled(requested.slice(offset, offset + 3).map(
            plan => fetchSlice(client, property.property, searchType, day, plan),
          ));
          for (const response of responses) {
            if (response.status === "rejected") throw response.reason;
            slices.push(response.value);
          }
        }
        return slices;
      });
      const aiSummary = snapshot.find(slice => slice.scope === "generativeAi" && slice.dimension === "total");
      const hasAiData = aiSummary?.rows.some(row => row.impressions > 0 || row.clicks > 0) ?? false;
      const rowCount = snapshot.reduce((total, slice) => total + slice.rows.length, 0);
      const data = { snapshot: JSON.stringify(snapshot), hasAiData, rowCount };
      const next = addDays(day, -1);
      if (refreshing) refreshNext = next >= refreshFloor && next >= FIRST_DATE ? next : null;
      else historicalNext = next;
      await prisma.$transaction([
        prisma.googleAiDay.upsert({
          where: { syncId_date: { syncId: job.id, date: day } },
          create: { ...data, date: day, syncId: job.id }, update: data,
        }),
        prisma.googleAiSync.update({
          where, data: {
            refreshNext, historicalNext, lastSuccess: new Date(), retryAfter: null,
            errorCode: null, status: hasAiData ? "Success with Data" : "Success with No Data",
          },
        }),
      ]);
    }
    if (!refreshNext) await createWeeklyAlerts(property, job.id, searchType, latest);
  } catch (error) {
    const quota = quotaError(error);
    const code = quota ? 429 : statusCode(error);
    const status = code === 401 || code === 403 ? "Permission Denied" : "API Error";
    const retryAfter = new Date(Date.now() + (quota ? 60 : status === "Permission Denied" ? 120 : 15) * 60_000);
    await prisma.googleAiSync.update({ where, data: { status, errorCode: code, retryAfter } });
    const alert = { propertyId: property.id, searchType, date: scheduleDate, kind: "Sync Failed", subject: "" };
    await prisma.googleAiAlert.upsert({
      where: { propertyId_searchType_date_kind_subject: alert }, create: alert, update: {},
    });
    console.warn("[google-ai] sync failed", { propertyId: property.id, searchType, code });
  }
}

function scheduleDate(now = new Date()) {
  const date = dateInZone(ZONE, now);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" }).format(now));
  return hour >= 8 ? date : addDays(date, -1);
}

export async function runGoogleAiSync(onlyUser?: string) {
  const holder = randomUUID();
  const now = new Date();
  const cutoff = now.getTime() + 3 * 60_000;
  // Atomic lease across process restarts, manual requests and scheduled runs.
  const acquired = await prisma.$executeRaw`
    INSERT INTO GoogleAiLease (id, holder, expiresAt) VALUES (${LOCK}, ${holder}, ${new Date(cutoff + 10 * 60_000)})
    ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, expiresAt = excluded.expiresAt
    WHERE GoogleAiLease.expiresAt < ${now}
  `;
  if (!acquired) return { busy: true };
  try {
    const users = onlyUser ? [{ id: onlyUser }] : await prisma.user.findMany({
      where: { OR: [{ accounts: { some: { provider: "google" } } }, { googleAiProperties: { some: {} } }] }, select: { id: true },
    });
    const target = scheduleDate(now);
    const today = dateInZone("America/Los_Angeles", now);
    for (const user of users) {
      if (Date.now() >= cutoff) break;
      const settings = await prisma.googleAiSettings.findUnique({ where: { userId: user.id } });
      const candidates = await prisma.googleAiProperty.findMany({
        where: { userId: user.id, connected: true, shadowedBy: null },
        include: { syncs: true },
      });
      const due = candidates.some(property => property.syncs.length < SEARCH_TYPES.length || property.syncs.some(
        job => job.refreshNext || job.refreshTarget !== target || (job.historicalNext && job.historicalNext >= FIRST_DATE),
      ));
      if (!onlyUser && !due && settings?.lastDiscovery === target) continue;
      const discovered = await discover(user.id);
      if (!discovered.failed) {
        await prisma.googleAiSettings.upsert({
          where: { userId: user.id }, create: { userId: user.id, lastDiscovery: target }, update: { lastDiscovery: target },
        });
      }
      const properties = await prisma.googleAiProperty.findMany({
        where: { userId: user.id, connected: true, shadowedBy: null }, include: { syncs: true },
      });
      // Prefer newly discovered or stale properties before continuing any site's backfill.
      const score = (property: typeof properties[number]) => property.syncs.length < SEARCH_TYPES.length
        ? 0 : Math.min(...property.syncs.map(job => job.lastSuccess?.getTime() ?? 0));
      const priority = (property: Property) => {
        const index = PRIORITY.indexOf(property.label);
        return index === -1 ? PRIORITY.length : index;
      };
      properties.sort((a, b) => score(a) - score(b) || priority(a) - priority(b));
      for (const property of properties) {
        if (Date.now() >= cutoff) break;
        for (const searchType of SEARCH_TYPES) {
          if (Date.now() >= cutoff) break;
          const previous = property.syncs.find(job => job.searchType === searchType);
          if (!onlyUser && previous?.refreshTarget === target && !previous.refreshNext &&
              previous.historicalNext && previous.historicalNext < FIRST_DATE) continue;
          const clients = discovered.credentials.get(property.property);
          if (clients?.length) await syncType(property, searchType, clients, target, today, cutoff, !!onlyUser);
          else if (discovered.failed) {
            const code = discovered.errorCode;
            const status = [401, 403].includes(code) ? "Permission Denied" : "API Error";
            const data = { status, errorCode: code };
            await prisma.googleAiSync.upsert({
              where: { propertyId_searchType: { propertyId: property.id, searchType } }, update: data,
              create: { propertyId: property.id, searchType, ...data },
            });
          }
        }
      }
    }
    return { busy: false };
  } finally {
    await prisma.googleAiLease.deleteMany({ where: { id: LOCK, holder } });
  }
}

let started = false;
export function startGoogleAiScheduler() {
  if (started) return;
  started = true;
  const tick = () => void runGoogleAiSync().catch(() => console.warn("[google-ai] scheduler tick failed"));
  setTimeout(tick, 30_000);
  setInterval(tick, TICK_MS);
}
