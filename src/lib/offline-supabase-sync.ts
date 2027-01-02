/**
 * Sends queued IndexedDB sessions to the server when connectivity returns.
 */

import { isSupabaseConfigured } from "@/lib/supabase";
import {
  getPendingSessions,
  markSessionSynced,
  notifyOfflineQueueChanged,
  saveSessionOffline,
  type OfflineSession,
  type SyncResult,
} from "@/lib/offline-storage";
import { isCloudResearchStorageEnabled } from "@/lib/research-cloud-consent";
import {
  generateRestoreSecret,
  RESTORE_BOUND_STORAGE_KEY,
  RESTORE_OWNER_STORAGE_KEY,
  restoreSecretForSession,
} from "@/lib/restore-secret";
import { postSessionSave } from "@/lib/session-save-client";

/** Queued before secrets were kept with the session, or while another one is current. */
async function secretOf(s: OfflineSession): Promise<string> {
  if (s.restoreSecret) return s.restoreSecret;
  const owner =
    localStorage.getItem(RESTORE_OWNER_STORAGE_KEY) ??
    localStorage.getItem(RESTORE_BOUND_STORAGE_KEY);
  const secret =
    !owner || owner === s.sessionId
      ? restoreSecretForSession(s.sessionId)
      : generateRestoreSecret();
  await saveSessionOffline({ ...s, restoreSecret: secret });
  return secret;
}

async function pushOneSession(s: OfflineSession): Promise<void> {
  if (!s.research || !s.profile) throw new Error("incomplete_offline_session");
  if (!s.consentTimestamp) throw new Error("missing_consent_timestamp");
  const { research } = s;

  await postSessionSave(
    {
      session: {
        id: s.sessionId,
        consentTimestamp: s.consentTimestamp,
        culturalContext: research.cultural_context,
      },
      responses: s.responses,
      completion: {
        profile: s.profile,
        completionTimeSeconds: s.completionTimeSeconds ?? Math.round(research.duration_ms / 1000),
        research: {
          assessment_version: research.assessment_version,
          timestamp: research.timestamp,
          duration_ms: research.duration_ms,
          question_path: research.question_path,
          responses: research.responses,
          completion_status: research.completion_status,
        },
      },
    },
    await secretOf(s),
  );
}

export async function syncPendingSessions(): Promise<SyncResult> {
  const errors: string[] = [];
  const syncedSessionIds: string[] = [];

  if (!isSupabaseConfigured() || !isCloudResearchStorageEnabled()) {
    return { ok: true, syncedSessionIds, errors: ["cloud_storage_not_enabled"] };
  }

  const pending = await getPendingSessions();
  for (const s of pending) {
    try {
      await pushOneSession(s);
      await markSessionSynced(s.sessionId);
      syncedSessionIds.push(s.sessionId);
      notifyOfflineQueueChanged();
    } catch (e) {
      errors.push(`${s.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { ok: errors.length === 0, syncedSessionIds, errors };
}
