import { beforeEach, describe, expect, it, vi } from "vitest";
import { PCMS_CLOUD_SYNC_OPT_IN_KEY } from "@/lib/research-cloud-consent";
import type { QuestionResponse } from "@/data/questions";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const fetchMock = vi.fn(async (_url: string, _init: { body: string }) =>
  Response.json({ ok: true }),
);

vi.mock("@/lib/supabase", () => ({
  isSupabaseConfigured: () => true,
  generateSessionId: () => "11111111-1111-4111-8111-111111111111",
}));

vi.mock("@/lib/offline-storage", () => ({
  appendOfflineResponseRow: vi.fn(async () => undefined),
  attachOfflineCompletion: vi.fn(async () => undefined),
  questionResponsesToOfflineRows: vi.fn(() => []),
}));

function installStorageMock() {
  const store = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: mock, dispatchEvent: () => true },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: mock,
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: true },
    configurable: true,
  });
}

const sampleResponse: QuestionResponse = {
  questionId: "q-test",
  response: 3,
  timestamp: new Date("2026-01-01T00:00:00.000Z"),
  responseTimeMs: 120,
};

async function recordOnce() {
  const { DataCollectionService } = await import("@/lib/data-collection");
  const service = new DataCollectionService();
  await service.recordQuestionResponse(sampleResponse, "general", { F: 1 });
}

describe("recordQuestionResponse cloud opt-in gate", () => {
  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    installStorageMock();
    localStorage.setItem("pcms-consent-timestamp", "2026-01-01T00:00:00.000Z");
  });

  it("does not insert when the opt-in flag is absent (default off)", async () => {
    expect(localStorage.getItem(PCMS_CLOUD_SYNC_OPT_IN_KEY)).toBeNull();
    await recordOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not insert when the opt-in flag is off", async () => {
    localStorage.setItem(PCMS_CLOUD_SYNC_OPT_IN_KEY, "0");
    await recordOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the answer with the secret of its session when the opt-in flag is on", async () => {
    localStorage.setItem(PCMS_CLOUD_SYNC_OPT_IN_KEY, "1");
    await recordOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/session/save");
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.session.id).toBe(SESSION_ID);
    expect(body.responses).toEqual([
      expect.objectContaining({ questionId: "q-test", response: 3 }),
    ]);
    expect(body.secret).toBe(localStorage.getItem("pcms-restore-secret-v1"));
    expect(localStorage.getItem("pcms-restore-bound-v1")).toBe(SESSION_ID);
  });

  it("gives a second session a secret of its own", async () => {
    const { restoreSecretForSession } = await import("@/lib/restore-secret");
    const first = restoreSecretForSession("a");
    expect(restoreSecretForSession("a")).toBe(first);
    expect(restoreSecretForSession("b")).not.toBe(first);
  });
});
