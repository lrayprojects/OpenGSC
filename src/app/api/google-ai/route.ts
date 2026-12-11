import { after, NextResponse } from "next/server";
import { workspaceUserId } from "@/lib/team/workspace";
import { prisma } from "@/lib/prisma";
import { InvalidReport, readGoogleAi } from "@/lib/googleAi/report";
import { runGoogleAiSync } from "@/lib/googleAi/sync";

export async function GET(request: Request) {
  const userId = await workspaceUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const report = await readGoogleAi(userId, Object.fromEntries(new URL(request.url).searchParams));
    return NextResponse.json(report);
  } catch (error) {
    if (error instanceof InvalidReport) return NextResponse.json({ error: error.message }, { status: 400 });
    throw error;
  }
}

export async function POST() {
  const userId = await workspaceUserId("act");
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const lease = await prisma.googleAiLease.findUnique({ where: { id: "google-ai" } });
  if (lease && lease.expiresAt > new Date()) return NextResponse.json({ busy: true });
  after(async () => {
    try { await runGoogleAiSync(userId); }
    catch { console.warn("[google-ai] manual sync failed"); }
  });
  return NextResponse.json({ queued: true }, { status: 202 });
}

export async function PATCH(request: Request) {
  const userId = await workspaceUserId("write");
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null);
  const minImpressions = body?.minImpressions;
  if (typeof minImpressions !== "number" || !Number.isInteger(minImpressions) || minImpressions < 1 || minImpressions > 1_000_000) {
    return NextResponse.json({ error: "Choose a minimum between 1 and 1,000,000." }, { status: 400 });
  }
  await prisma.googleAiSettings.upsert({
    where: { userId }, create: { userId, minImpressions }, update: { minImpressions },
  });
  return NextResponse.json({ minImpressions });
}
