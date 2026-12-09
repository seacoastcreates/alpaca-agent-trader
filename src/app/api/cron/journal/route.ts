import { NextResponse } from "next/server";
import { isCronRequest } from "@/lib/auth";
import { tick } from "@/lib/engine";
import { runJournal } from "@/lib/journal";
import { getSettings } from "@/lib/settings";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// Daily Vercel Cron after the close: final sync of fills, then the Claude-written journal.
export async function GET(req: Request) {
  if (!isCronRequest(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    await tick("eod");
    // The rules are retired while the kill switch is on, so there is no bot day to write up; the sync above still runs.
    if ((await getSettings()).killSwitch) return NextResponse.json({ ok: true, skipped: "kill_switch" });
    const markdown = await runJournal();
    return NextResponse.json({ ok: true, chars: markdown.length });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
