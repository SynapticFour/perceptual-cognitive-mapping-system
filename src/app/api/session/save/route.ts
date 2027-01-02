import { NextResponse } from "next/server";
import { createRateLimitMiddleware, sessionSaveLimiter } from "@/lib/rate-limiter";
import { parseSessionSave, saveSession, SESSION_SAVE_MAX_BYTES } from "@/lib/session-save";
import { getSupabaseAdminClient } from "@/lib/supabase-admin";

export const runtime = "nodejs";

/**
 * POST /api/session/save
 * Body: `SessionSaveRequest`. Creates the session with the hash of the restore secret,
 * or adds to it when the secret matches. The secret is not logged.
 */
export async function POST(request: Request) {
  const limited = createRateLimitMiddleware(sessionSaveLimiter)(request);
  if (limited instanceof Response) return limited;

  if (Number(request.headers.get("content-length") ?? 0) > SESSION_SAVE_MAX_BYTES) {
    return NextResponse.json({ error: "too_large" }, { status: 413 });
  }
  const text = await request.text();
  if (text.length > SESSION_SAVE_MAX_BYTES) {
    return NextResponse.json({ error: "too_large" }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = parseSessionSave(body);
  if (!parsed) return NextResponse.json({ error: "invalid_body" }, { status: 400 });

  const admin = getSupabaseAdminClient();
  if (!admin) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  try {
    const outcome = await saveSession(admin, parsed);
    if (outcome === "invalid") return NextResponse.json({ error: "invalid_body" }, { status: 400 });
    if (outcome === "conflict") return NextResponse.json({ error: "conflict" }, { status: 409 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    console.error("[PCMS session save] failed", typeof code === "string" ? code : "unknown");
    return NextResponse.json({ error: "save_failed" }, { status: 500 });
  }
}
