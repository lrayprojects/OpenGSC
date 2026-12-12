import { prisma } from "@/lib/prisma";
import { safeFetch } from "@/lib/security/safeFetch";
import { nextCheckAt, sitemapCandidate, statusIndexed } from "./queue";
import type { IndexInspectSettings } from "./types";

export async function inspectionInventory(siteId: string, property: string, syncedAt: Date | null, settings: IndexInspectSettings) {
  if (!syncedAt) return [];
  const rows = await prisma.sitemapUrl.findMany({
    where: { siteId, inventoryStatus: "active", lastSeenAt: syncedAt, sourceSitemap: { not: null } },
    select: {
      url: true, firstSeenAt: true, googleChecked: true, googleNextCheck: true, googleStatus: true,
      googleCanonical: true, googleCoverage: true, googleVerdict: true, googleAutoRetryAt: true, changeStatus: true, inventoryStatus: true, lastSeenAt: true,
    },
  });
  const eligible = rows.filter(row => sitemapCandidate(row.url, property, row.googleCanonical));
  const cached = await prisma.pageInspection.findMany({
    where: { siteId },
    select: { url: true, status: true, lastInspect: true },
  });
  const byUrl = new Map(cached.map(check => [check.url, check]));
  return eligible.map(row => {
    const prior = byUrl.get(row.url);
    if (!prior || (row.googleChecked && row.googleChecked >= prior.lastInspect)) return row;
    const indexed = statusIndexed(prior.status);
    if (indexed === null) return row;
    // A newly imported sitemap row may already have a valid manual Google result.
    // Reuse it until its regular recheck date unless the page changed or was restored.
    return {
      ...row,
      changeStatus: row.changeStatus === "added" ? "unchanged" : row.changeStatus,
      googleStatus: prior.status,
      googleCoverage: null,
      googleVerdict: null,
      googleChecked: prior.lastInspect,
      googleNextCheck: nextCheckAt({ ok: true, indexed, url: row.url }, settings, prior.lastInspect),
    };
  });
}

/** A sitemap entry declares a preferred URL. Reject redirects, failed pages and alternate canonicals. */
export async function liveCanonical(url: string): Promise<boolean> {
  const response = await safeFetch(url, {
    redirect: "manual", allowPrivate: false, timeoutMs: 8_000, maxBytes: 2_000_000,
  });
  if (!response.ok) return false;
  const links = response.headers.get("link") ?? "";
  const html = /html/i.test(response.headers.get("content-type") ?? "") ? await response.text() : "";
  const declarations = [
    ...Array.from(links.matchAll(/<([^>]+)>[^,]*;\s*rel\s*=\s*["']?canonical\b/gi), match => match[1]),
    ...Array.from(html.matchAll(/<link\b[^>]*>/gi), ([tag]) =>
      /\brel\s*=\s*(?:"canonical"|'canonical'|canonical(?=\s|\/?>))/i.test(tag)
        ? tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean)
        : undefined),
  ].filter((value): value is string => Boolean(value));
  return declarations.every(value => {
    try { return new URL(value.replaceAll("&amp;", "&"), url).href === url; }
    catch { return false; }
  });
}
