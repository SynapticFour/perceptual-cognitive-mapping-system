import {
  RESTORE_BOUND_STORAGE_KEY,
  RESTORE_SECRET_STORAGE_KEY,
  restoreSecretForSession,
} from "@/lib/restore-secret";
import type { SessionSaveRequest } from "@/lib/session-save";

export class SessionSaveError extends Error {
  constructor(readonly code: string) {
    super(`session save failed: ${code}`);
  }
}

/** Sends answers to the server with this session's restore secret. Throws when not saved. */
export async function postSessionSave(
  payload: Omit<SessionSaveRequest, "secret">,
  secret = restoreSecretForSession(payload.session.id),
): Promise<void> {
  const res = await fetch("/api/session/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, secret }),
  });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const error = (body as { error?: unknown } | null)?.error;
    throw new SessionSaveError(typeof error === "string" ? error : `http_${res.status}`);
  }
  // The results page offers the link only for a session that is really stored.
  if (secret === localStorage.getItem(RESTORE_SECRET_STORAGE_KEY)) {
    localStorage.setItem(RESTORE_BOUND_STORAGE_KEY, payload.session.id);
  }
}
