import { prisma } from "@/lib/prisma";
import { safeFetch } from "@/lib/security/safeFetch";
import { sitemapCandidate } from "./queue";

export async function inspectionInventory(siteId: string, property: string, syncedAt: Date | null) {
  if (!syncedAt) return [];
  const rows = await prisma.sitemapUrl.findMany({
    where: { siteId, inventoryStatus: "active", lastSeenAt: syncedAt, sourceSitemap: { not: null } },
    select: {
      url: true, firstSeenAt: true, googleChecked: true, googleNextCheck: true, googleStatus: true,
      googleCanonical: true, googleAutoRetryAt: true, changeStatus: true, inventoryStatus: true, lastSeenAt: true,
    },
  });
  return rows.filter(row => sitemapCandidate(row.url, property, row.googleCanonical));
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
