/**
 * IndexedDB persistence for offline questionnaire use (Ghana / low connectivity).
 * Does not import Supabase — see `offline-supabase-sync.ts`.
 */

import type { AssessmentQuestion, LikertResponse, QuestionResponse } from "@/data/questions";
import type { ResearchAssessmentData } from "@/lib/data-collection";
import { buildFullSessionExportV1 } from "@/lib/research-session-bundle";
import type { StoredPipelineSession } from "@/types/pipeline-session";

const DB_NAME = "PCMSOffline";
const DB_VERSION = 2;
const STORE_BANKS = "questionBanks";
const STORE_SESSIONS = "offlineSessions";
/** ATLAS self-nomination selections per PCMS session (ADR-003; not scored). */
const STORE_ATLAS_SELF_NOMINATION = "atlasSelfNomination" as const;

export const OFFLINE_QUEUE_CHANGED_EVENT = "pcms-offline-queue-changed";

export function notifyOfflineQueueChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OFFLINE_QUEUE_CHANGED_EVENT));
}

function isPendingOfflineSession(s: OfflineSession): boolean {
  return !s.synced && !!s.profile && !!s.research;
}

export interface OfflineResponseRow {
  questionId: string;
  response: number;
  responseTimeMs: number;
  timestamp: string;
  questionCategory: string;
  dimensionWeights: Record<string, number>;
}

/** Serializable snapshot for replay to Supabase when back online. */
export interface OfflineSession {
  sessionId: string;
  responses: OfflineResponseRow[];
  /** Present when assessment finished locally. */
  profile: StoredPipelineSession | null;
  timestamp: string;
  synced: boolean;
  completionStatus?: "confidence_met" | "max_questions" | "user_exit" | "diminishing_returns";
  culturalContext?: "western" | "ghana" | "universal";
  /** For `sessions` / `profiles` rows when syncing. */
  consentTimestamp?: string;
  /** Full row for `research_assessments` when completed. */
  research?: ResearchAssessmentData;
  completionTimeSeconds?: number;
  /** Restore secret of this session; the browser may have moved on to another one. */
  restoreSecret?: string;
}

export interface SyncResult {
  ok: boolean;
  syncedSessionIds: string[];
  errors: string[];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_BANKS)) {
        db.createObjectStore(STORE_BANKS, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: "sessionId" });
      }
      if (!db.objectStoreNames.contains(STORE_ATLAS_SELF_NOMINATION)) {
        db.createObjectStore(STORE_ATLAS_SELF_NOMINATION, { keyPath: "sessionId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
  });
}

function bankKey(locale: string, type: string): string {
  return `${locale}|${type}`;
}

export async function putQuestionBankCache(
  locale: string,
  type: string,
  questions: AssessmentQuestion[],
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BANKS, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.objectStore(STORE_BANKS).put({
      key: bankKey(locale, type),
      questions,
      updatedAt: new Date().toISOString(),
    });
  });
  db.close();
}

export async function getQuestionBankCache(
  locale: string,
  type: string,
): Promise<AssessmentQuestion[] | null> {
  try {
    const db = await openDb();
    const row = await new Promise<{ questions: AssessmentQuestion[] } | undefined>(
      (resolve, reject) => {
        const tx = db.transaction(STORE_BANKS, "readonly");
        const req = tx.objectStore(STORE_BANKS).get(bankKey(locale, type));
        req.onsuccess = () =>
          resolve(req.result as { questions: AssessmentQuestion[] } | undefined);
        req.onerror = () => reject(req.error);
      },
    );
    db.close();
    return row?.questions ?? null;
  } catch {
    return null;
  }
}

async function getSessionRow(sessionId: string): Promise<OfflineSession | undefined> {
  const db = await openDb();
  const row = await new Promise<OfflineSession | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, "readonly");
    const req = tx.objectStore(STORE_SESSIONS).get(sessionId);
    req.onsuccess = () => resolve(req.result as OfflineSession | undefined);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return row;
}

export async function saveSessionOffline(session: OfflineSession): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.objectStore(STORE_SESSIONS).put({ ...session, synced: session.synced });
  });
  db.close();
}

export async function appendOfflineResponseRow(
  sessionId: string,
  row: OfflineResponseRow,
  partial?: Pick<OfflineSession, "culturalContext">,
): Promise<void> {
  const existing = (await getSessionRow(sessionId)) ?? {
    sessionId,
    responses: [],
    profile: null,
    timestamp: new Date().toISOString(),
    synced: false,
    culturalContext: partial?.culturalContext,
  };
  existing.responses = existing.responses.filter((r) => r.questionId !== row.questionId);
  existing.responses.push(row);
  existing.timestamp = new Date().toISOString();
  existing.synced = false;
  if (partial?.culturalContext) existing.culturalContext = partial.culturalContext;
  await saveSessionOffline(existing);
}

export async function attachOfflineCompletion(
  sessionId: string,
  payload: {
    profile: StoredPipelineSession;
    research: ResearchAssessmentData;
    completionTimeSeconds: number;
    completionStatus: "confidence_met" | "max_questions" | "user_exit" | "diminishing_returns";
    consentTimestamp: string;
    /** When no per-answer IDB rows exist (e.g. failed only at finalize), pass replay rows for Supabase. */
    responseRows?: OfflineResponseRow[];
    restoreSecret?: string;
  },
): Promise<void> {
  const existing = (await getSessionRow(sessionId)) ?? {
    sessionId,
    responses: [],
    profile: null,
    timestamp: new Date().toISOString(),
    synced: false,
  };
  if (payload.responseRows?.length) {
    existing.responses = payload.responseRows;
  }
  existing.profile = payload.profile;
  existing.research = payload.research;
  existing.completionTimeSeconds = payload.completionTimeSeconds;
  existing.completionStatus = payload.completionStatus;
  existing.consentTimestamp = payload.consentTimestamp;
  if (payload.restoreSecret) existing.restoreSecret = payload.restoreSecret;
  existing.timestamp = new Date().toISOString();
  existing.synced = false;
  await saveSessionOffline(existing);
}

export async function getPendingSessions(): Promise<OfflineSession[]> {
  try {
    const db = await openDb();
    const all = await new Promise<OfflineSession[]>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, "readonly");
      const req = tx.objectStore(STORE_SESSIONS).getAll();
      req.onsuccess = () => resolve((req.result as OfflineSession[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return all.filter(isPendingOfflineSession);
  } catch {
    return [];
  }
}

/** Remove completed sessions queued for cloud upload (browser-only). */
export async function clearPendingOfflineSessions(): Promise<number> {
  try {
    const pending = await getPendingSessions();
    if (pending.length === 0) return 0;
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      const store = tx.objectStore(STORE_SESSIONS);
      for (const s of pending) {
        store.delete(s.sessionId);
      }
    });
    db.close();
    notifyOfflineQueueChanged();
    return pending.length;
  } catch {
    return 0;
  }
}

/** Wipe all offline session rows (e.g. ethics “delete my data”). */
export async function clearAllOfflineSessions(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE_SESSIONS).clear();
    });
    db.close();
    notifyOfflineQueueChanged();
  } catch {
    /* ignore */
  }
}

export async function removeOfflineSession(sessionId: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE_SESSIONS).delete(sessionId);
    });
    db.close();
    notifyOfflineQueueChanged();
  } catch {
    /* ignore */
  }
}

export async function markSessionSynced(sessionId: string): Promise<void> {
  const row = await getSessionRow(sessionId);
  if (!row) return;
  row.synced = true;
  await saveSessionOffline(row);
}

/** Map in-memory history to rows (weights from current question — caller supplies rows). */
export function questionResponsesToOfflineRows(
  history: QuestionResponse[],
  resolveMeta: (
    questionId: string,
  ) => { category: string; dimensionWeights: Record<string, number> } | null,
): OfflineResponseRow[] {
  const out: OfflineResponseRow[] = [];
  for (const q of history) {
    const meta = resolveMeta(q.questionId);
    if (!meta) continue;
    out.push({
      questionId: q.questionId,
      response: q.response,
      responseTimeMs: q.responseTimeMs,
      timestamp: q.timestamp.toISOString(),
      questionCategory: meta.category,
      dimensionWeights: meta.dimensionWeights,
    });
  }
  return out;
}

/** Rebuild in-memory history from IndexedDB rows (for JSON export). */
export function offlineResponseRowsToQuestionResponses(
  rows: OfflineResponseRow[],
): QuestionResponse[] {
  return rows.map((r) => ({
    questionId: r.questionId,
    response: r.response as LikertResponse,
    responseTimeMs: r.responseTimeMs,
    timestamp: new Date(r.timestamp),
  }));
}

/** Single JSON document: pipeline + answers (same shape as ZIP `full-session.json`). */
export function buildOfflinePendingFullSessionJson(session: OfflineSession): string | null {
  if (!session.profile) return null;
  const history = offlineResponseRowsToQuestionResponses(session.responses);
  return JSON.stringify(
    buildFullSessionExportV1(session.profile, history, session.timestamp),
    null,
    2,
  );
}

export function downloadOfflineSessionFullExport(
  session: OfflineSession,
  filename?: string,
): boolean {
  if (typeof document === "undefined") return false;
  const raw = buildOfflinePendingFullSessionJson(session);
  if (!raw) return false;
  const blob = new Blob([raw], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename ?? `pcms-full-session-${session.sessionId}.json`;
  a.click();
  URL.revokeObjectURL(url);
  return true;
}

export async function downloadAllPendingSessionFullExports(): Promise<number> {
  const pending = await getPendingSessions();
  let n = 0;
  for (const s of pending) {
    if (downloadOfflineSessionFullExport(s)) n += 1;
  }
  return n;
}

/** ATLAS self-nomination (auxiliary; ADR-003). Keyed by PCMS `sessionId`. */
export type AtlasSelfNominationRow = {
  sessionId: string;
  locale: string;
  selectedDescriptorIds: string[];
  explicitNone: boolean;
  skipped: boolean;
  completedAt: string;
};

export async function putAtlasSelfNominationRow(row: AtlasSelfNominationRow): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ATLAS_SELF_NOMINATION, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.objectStore(STORE_ATLAS_SELF_NOMINATION).put(row);
  });
  db.close();
}

export async function getAtlasSelfNominationRow(
  sessionId: string,
): Promise<AtlasSelfNominationRow | null> {
  try {
    const db = await openDb();
    const row = await new Promise<AtlasSelfNominationRow | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_ATLAS_SELF_NOMINATION, "readonly");
      tx.onerror = () => reject(tx.error);
      const req = tx.objectStore(STORE_ATLAS_SELF_NOMINATION).get(sessionId);
      req.onsuccess = () => resolve(req.result as AtlasSelfNominationRow | undefined);
    });
    db.close();
    return row ?? null;
  } catch {
    return null;
  }
}
