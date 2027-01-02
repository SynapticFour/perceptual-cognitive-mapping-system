import { isUuidString } from "@/lib/atlas-self-nomination-persist";
import type { OfflineResponseRow } from "@/lib/offline-storage";
import { toPipelineSessionRow } from "@/lib/pipeline-session-db";
import { hashRestoreSecret, timingSafeEqualHex } from "@/lib/restore-secret";
import type { SessionRestoreAdmin } from "@/lib/session-restore";
import type { Json } from "@/types/database.types";
import type { StoredPipelineSession } from "@/types/pipeline-session";

/**
 * Saves one person's answers with the service role. Every write needs the restore
 * secret of the session, so nobody can claim or change a session by knowing its id.
 */

export const SESSION_SAVE_MAX_BYTES = 1_000_000;
const MAX_RESPONSES = 1000;
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const INT4_MAX = 2_147_483_647;

const CULTURES = ["western", "ghana", "universal"] as const;
const COMPLETIONS = ["confidence_met", "max_questions", "user_exit"] as const;

export type SessionSaveRequest = {
  secret: string;
  session: { id: string; consentTimestamp: string; culturalContext: (typeof CULTURES)[number] };
  responses: OfflineResponseRow[];
  completion?: {
    profile: StoredPipelineSession;
    completionTimeSeconds: number;
    research: {
      assessment_version: string;
      timestamp: string;
      duration_ms: number;
      question_path: string[];
      responses: Json;
      completion_status: (typeof COMPLETIONS)[number];
    };
  };
};

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function isText(x: unknown, max: number): x is string {
  return typeof x === "string" && x.length > 0 && x.length <= max;
}

function isTime(x: unknown): x is string {
  return isText(x, 64) && !Number.isNaN(Date.parse(x));
}

function isCount(x: unknown, max = INT4_MAX): x is number {
  return typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;
}

function isResponseRow(x: unknown): x is OfflineResponseRow {
  return (
    isRecord(x) &&
    isText(x.questionId, 50) &&
    isCount(x.response, 5) &&
    x.response >= 1 &&
    typeof x.responseTimeMs === "number" &&
    Number.isFinite(x.responseTimeMs) &&
    isText(x.questionCategory, 50) &&
    isRecord(x.dimensionWeights) &&
    Object.keys(x.dimensionWeights).length <= 50 &&
    Object.values(x.dimensionWeights).every((w) => typeof w === "number")
  );
}

function isCompletion(x: unknown): x is NonNullable<SessionSaveRequest["completion"]> {
  if (!isRecord(x) || !isRecord(x.profile) || !isRecord(x.research)) return false;
  const r = x.research;
  return (
    isCount(x.completionTimeSeconds) &&
    isText(r.assessment_version, 20) &&
    isTime(r.timestamp) &&
    isCount(r.duration_ms, Number.MAX_SAFE_INTEGER) &&
    Array.isArray(r.question_path) &&
    r.question_path.length <= MAX_RESPONSES &&
    r.question_path.every((q) => isText(q, 50)) &&
    Array.isArray(r.responses) &&
    r.responses.length <= MAX_RESPONSES &&
    COMPLETIONS.some((c) => c === r.completion_status)
  );
}

/** Returns null for anything that does not have the expected shape. */
export function parseSessionSave(x: unknown): SessionSaveRequest | null {
  if (!isRecord(x) || !isRecord(x.session)) return null;
  const s = x.session;
  if (typeof x.secret !== "string" || x.secret.length < 22 || x.secret.length > 200) return null;
  if (!isUuidString(s.id as string) || !isTime(s.consentTimestamp)) return null;
  if (!CULTURES.some((c) => c === s.culturalContext)) return null;
  if (!Array.isArray(x.responses) || x.responses.length > MAX_RESPONSES) return null;
  if (!x.responses.every(isResponseRow)) return null;
  if (x.completion !== undefined && !isCompletion(x.completion)) return null;
  return x as unknown as SessionSaveRequest;
}

function check(result: { error: unknown }): void {
  if (result.error) throw result.error;
}

/** The session belongs to the secret: created with it now, or stored with it before. */
async function claimSession(
  admin: SessionRestoreAdmin,
  session: SessionSaveRequest["session"],
  hash: string,
): Promise<boolean> {
  const load = async () => {
    const res = await admin
      .from("sessions")
      .select("id, restore_secret_hash")
      .eq("id", session.id)
      .maybeSingle();
    check(res);
    return res.data;
  };
  const owns = (row: { restore_secret_hash?: string | null }) =>
    !!row.restore_secret_hash && timingSafeEqualHex(row.restore_secret_hash, hash);

  const existing = await load();
  if (existing) return owns(existing);

  const { error } = await admin.from("sessions").insert({
    id: session.id,
    consent_timestamp: session.consentTimestamp,
    cultural_context: session.culturalContext,
    completion_status: "in_progress",
    restore_secret_hash: hash,
    data_retention_until: new Date(Date.now() + RETENTION_MS).toISOString(),
  });
  if (!error) return true;
  if (error.code !== "23505") throw error;
  // Two requests at once, or the secret already belongs to another session.
  const raced = await load();
  return !!raced && owns(raced);
}

export async function saveSession(
  admin: SessionRestoreAdmin,
  req: SessionSaveRequest,
): Promise<"saved" | "conflict" | "invalid"> {
  const { session, responses, completion } = req;

  let pipelineRow: ReturnType<typeof toPipelineSessionRow> | null = null;
  if (completion) {
    try {
      pipelineRow = toPipelineSessionRow(
        session.id,
        completion.research.assessment_version,
        completion.profile,
      );
    } catch {
      return "invalid";
    }
  }

  if (!(await claimSession(admin, session, await hashRestoreSecret(req.secret)))) return "conflict";

  // Each step replaces what an earlier, interrupted try may have left, so a retry is safe.
  if (responses.length > 0) {
    const byId = new Map(responses.map((r) => [r.questionId, r]));
    check(
      await admin
        .from("question_responses")
        .delete()
        .eq("session_id", session.id)
        .in("question_id", [...byId.keys()]),
    );
    check(
      await admin.from("question_responses").insert(
        [...byId.values()].map((r) => ({
          session_id: session.id,
          question_id: r.questionId,
          response: r.response,
          response_time_ms: Math.min(INT4_MAX, Math.max(0, Math.round(r.responseTimeMs))),
          question_category: r.questionCategory,
          dimension_weights: r.dimensionWeights,
        })),
      ),
    );
  }

  if (!completion || !pipelineRow) return "saved";
  const { profile, research } = completion;

  check(await admin.from("research_assessments").delete().eq("session_id", session.id));
  check(
    await admin.from("research_assessments").insert({
      session_id: session.id,
      assessment_version: research.assessment_version,
      timestamp: research.timestamp,
      duration_ms: research.duration_ms,
      question_path: research.question_path,
      responses: research.responses,
      final_profile: profile as unknown as Json,
      completion_status: research.completion_status,
      cultural_context: session.culturalContext,
    }),
  );

  check(await admin.from("profiles").delete().eq("session_id", session.id));
  check(
    await admin.from("profiles").insert({
      session_id: session.id,
      cognitive_vector: profile as unknown as Json,
      confidence_vector: pipelineRow.confidence,
      response_count: pipelineRow.response_count,
      completion_time_seconds: completion.completionTimeSeconds,
      cultural_context: session.culturalContext,
      consent_timestamp: session.consentTimestamp,
    }),
  );

  check(await admin.from("pipeline_sessions").upsert(pipelineRow, { onConflict: "session_id" }));

  check(
    await admin
      .from("sessions")
      .update({
        completed_at: new Date().toISOString(),
        completion_status: research.completion_status,
        assessment_version: research.assessment_version,
        question_path: research.question_path,
        duration_ms: research.duration_ms,
      })
      .eq("id", session.id),
  );
  return "saved";
}
