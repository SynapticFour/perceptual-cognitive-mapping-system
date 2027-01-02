import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/session/save/route";
import { hashRestoreSecret } from "@/lib/restore-secret";

const ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "restore-secret-alpha-256-bits-placeholder";
const OTHER = "restore-secret-bravo-256-bits-placeholder";

type Row = Record<string, unknown>;
let store: Record<string, Row[]>;
let failOn: string | null;

/** Just enough of the Supabase client for the save path. */
function makeAdmin() {
  return {
    from(table: string) {
      const rows = () => (store[table] ??= []);
      const filters: Array<(r: Row) => boolean> = [];
      const hit = (r: Row) => filters.every((f) => f(r));
      let run = () => {};
      const api = {
        select: () => api,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), api),
        in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), api),
        maybeSingle: async () => ({ data: rows().find(hit) ?? null, error: null }),
        delete: () => ((run = () => void (store[table] = rows().filter((r) => !hit(r)))), api),
        update: (patch: Row) => (
          (run = () =>
            rows()
              .filter(hit)
              .forEach((r) => Object.assign(r, patch))),
          api
        ),
        upsert: (row: Row) => (
          (run = () =>
            void (store[table] = [...rows().filter((r) => r.session_id !== row.session_id), row])),
          api
        ),
        insert: async (input: Row | Row[]) => {
          const added = Array.isArray(input) ? input : [input];
          if (failOn === table) return { error: { code: "XX000" } };
          const clash = added.some((a) =>
            rows().some(
              (r) =>
                table === "sessions" &&
                (r.id === a.id || r.restore_secret_hash === a.restore_secret_hash),
            ),
          );
          if (clash) return { error: { code: "23505" } };
          rows().push(...added);
          return { error: null };
        },
        then: (done: (v: { error: null }) => unknown) => {
          run();
          return Promise.resolve({ error: null }).then(done);
        },
      };
      return api;
    },
  };
}

vi.mock("@/lib/supabase-admin", () => ({ getSupabaseAdminClient: () => makeAdmin() }));

const answer = (questionId: string, response = 3) => ({
  questionId,
  response,
  responseTimeMs: 1200.4,
  timestamp: "2026-01-01T00:00:00.000Z",
  questionCategory: "general",
  dimensionWeights: { F: 1 },
});

const completion = {
  profile: {
    version: 3,
    completedAt: "2026-01-01T00:10:00.000Z",
    responseCount: 2,
    embedding: { confidence: {} },
    publicProfile: { confidence: 0.8 },
    featureHighlights: [],
  },
  completionTimeSeconds: 600,
  research: {
    assessment_version: "v1.0",
    timestamp: "2026-01-01T00:10:00.000Z",
    duration_ms: 600000,
    question_path: ["q1", "q2"],
    responses: [],
    completion_status: "confidence_met",
  },
};

function save(over: Row = {}) {
  return POST(
    new Request("http://localhost/api/session/save", {
      method: "POST",
      body: JSON.stringify({
        secret: SECRET,
        session: { id: ID, consentTimestamp: "2026-01-01T00:00:00.000Z", culturalContext: "ghana" },
        responses: [answer("q1")],
        ...over,
      }),
    }),
  );
}

describe("POST /api/session/save", () => {
  beforeEach(() => {
    store = {};
    failOn = null;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("creates the session with the hash of the secret, not the secret", async () => {
    expect((await save()).status).toBe(200);
    expect(store.sessions![0]!.restore_secret_hash).toBe(await hashRestoreSecret(SECRET));
    expect(store.sessions![0]!.data_retention_until).toBeTruthy();
    expect(JSON.stringify(store)).not.toContain(SECRET);
  });

  it("refuses another secret and changes nothing", async () => {
    await save();
    const before = JSON.stringify(store);
    expect((await save({ secret: OTHER, responses: [answer("q1", 5)] })).status).toBe(409);
    expect(JSON.stringify(store)).toBe(before);
  });

  it("does not hand over a stored session that has no secret", async () => {
    store.sessions = [{ id: ID, restore_secret_hash: null }];
    expect((await save()).status).toBe(409);
    expect(store.sessions[0]!.restore_secret_hash).toBeNull();
    expect(store.question_responses).toBeUndefined();
  });

  it("stores a finished assessment once, also when it is sent again", async () => {
    await save();
    const body = { responses: [answer("q1", 4), answer("q2")], completion };
    expect((await save(body)).status).toBe(200);
    expect((await save(body)).status).toBe(200);
    expect(store.question_responses!.map((r) => [r.question_id, r.response])).toEqual([
      ["q1", 4],
      ["q2", 3],
    ]);
    for (const t of ["research_assessments", "profiles", "pipeline_sessions", "sessions"]) {
      expect(store[t], t).toHaveLength(1);
    }
    expect(store.sessions![0]!.completion_status).toBe("confidence_met");
  });

  it("says so when the database refuses, so the browser keeps the answers", async () => {
    failOn = "question_responses";
    expect((await save()).status).toBe(500);
  });

  it.each([
    ["short secret", { secret: "x" }],
    [
      "id that is no UUID",
      { session: { id: "field_1", consentTimestamp: "2026-01-01", culturalContext: "ghana" } },
    ],
    ["no consent", { session: { id: ID, consentTimestamp: "", culturalContext: "ghana" } }],
    ["answer out of range", { responses: [answer("q1", 6)] }],
    [
      "unknown pipeline version",
      { completion: { ...completion, profile: { ...completion.profile, version: 99 } } },
    ],
  ])("refuses a %s", async (_name, over) => {
    expect((await save(over)).status).toBe(400);
    expect(store.sessions ?? []).toHaveLength(0);
  });
});

describe("migration", () => {
  it("leaves the anon key no way to write participant rows", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = `${process.cwd()}/supabase/migrations/`;
    const open = new Set<string>();
    for (const f of readdirSync(dir).sort()) {
      const sql = readFileSync(dir + f, "utf8");
      for (const m of sql.matchAll(
        /(CREATE|DROP) POLICY (?:IF EXISTS )?"([^"]+)"\s+ON (?:public\.)?(\w+)/gi,
      )) {
        const key = `${m[3]}: ${m[2]}`;
        if (m[1]!.toUpperCase() === "CREATE") open.add(key);
        else open.delete(key);
      }
    }
    const participant =
      /^(sessions|profiles|question_responses|research_assessments|pipeline_sessions):/;
    expect([...open].filter((k) => participant.test(k))).toEqual([]);
  });
});
