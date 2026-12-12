import { NextResponse } from "next/server";
import { workspaceUserId } from "@/lib/team/workspace";
import { prisma } from "@/lib/prisma";
import { syncSitemapInventory } from "@/lib/sitemap/sync";

// POST { siteDbId: string, sitemapUrl?: string, crawlInterval?: string }
//
// The original response keys (ok, total, sitemapUrl, syncedAt) are preserved. Inventory facts are
// additive, so older clients keep working while new clients can explain a partial run and its diff.
export async function POST(req: Request) {
  const userId = await workspaceUserId("act");
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const siteDbId = String(body.siteDbId ?? "").trim();
  if (!siteDbId) return NextResponse.json({ error: "siteDbId required" }, { status: 400 });

  const site = await prisma.site.findFirst({
    where: { id: siteDbId, userId },
    select: { id: true, url: true, sitemapUrl: true },
  });
  if (!site) return NextResponse.json({ error: "Site not found" }, { status: 404 });

  return syncSitemapInventory(site, body);
}
