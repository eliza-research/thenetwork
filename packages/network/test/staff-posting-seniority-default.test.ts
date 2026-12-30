import { describe, expect, test } from "vitest";
import { jobPostingRoutes } from "../service/postings.ts";
import { postingFacts, type JobPosting } from "../src/jobs.ts";

const T0 = Date.UTC(2026, 11, 17, 12);

// The staff route with an empty posting store: loadPostings finds no rows, and
// applyPosting captures what the route would save through the unit of work.
function staffRoutes(saved: JobPosting[], prev?: JobPosting) {
  // loadPostings reads intents then facets; serve prev's own rows when given.
  const rows = prev ? postingFacts(prev) : undefined;
  let call = 0;
  const tx = Object.assign(async () => {
    call += 1;
    if (!rows) return [];
    if (call === 1) return [{
      id: rows.intent.id, member_id: rows.intent.memberId, objective: rows.intent.objective,
      category: rows.intent.category, details: rows.intent.details,
      horizon_days: rows.intent.horizonDays, status: rows.intent.status,
      created_at: new Date(rows.intent.createdAt),
    }];
    return rows.facets.map(f => ({
      id: f.id, member_id: f.memberId, kind: f.kind, value: f.value, tags: f.tags,
      privacy_scope: f.scope, provenance: f.provenance, source: f.source, confidence: f.confidence,
    }));
  }, { array: (values: unknown[]) => values });
  const rt = {
    app: { id: "peon" },
    id: "peon:nyc",
    scoped: async (run: (tx: unknown) => Promise<unknown>) => run(tx),
    unitOfWork: async (run: (n: unknown) => Promise<unknown>) => run({
      applyPosting: async (posting: JobPosting) => { saved.push(posting); return { ok: true }; },
    }),
  };
  return jobPostingRoutes({
    rt: rt as never,
    user: { id: "staff-1", roles: ["admin"] },
    need: () => undefined,
    audit: async () => {},
    now: () => T0,
    log: () => {},
  });
}

const save = (routes: ReturnType<typeof staffRoutes>, body: Record<string, unknown>) =>
  routes(new Request("http://staff.test/postings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }), "/postings");

describe("staff posting seniority", () => {
  test("a staff posting with no stated seniority saves as mid-level, like a text posting", async () => {
    const saved: JobPosting[] = [];
    const res = await save(staffRoutes(saved), {
      managerId: "manager-1", title: "barista", openings: 1, payMin: 30, payMax: 35, mode: "remote",
    });
    expect(res?.status).toBe(200);
    expect(saved).toHaveLength(1);
    // The matcher builds no Hire membership without a seniority, so a posting
    // saved without one is never shown to candidates.
    expect(saved[0]!.seniority).toBe(3);
    const tags = postingFacts(saved[0]!).facets.flatMap(f => f.tags);
    expect(tags).toContain("career:seniority:3");
  });

  test("an update with no stated seniority keeps the stored seniority", async () => {
    const prev: JobPosting = {
      id: "post-1", managerId: "manager-1", title: "barista", family: "barista",
      seniority: 4, openings: 1, payMin: 30, payMax: 35, mode: "remote",
      must: [], nice: [], status: "active", createdAt: T0, updatedAt: T0,
    };
    const saved: JobPosting[] = [];
    const res = await save(staffRoutes(saved, prev), {
      id: "post-1", managerId: "manager-1", title: "barista", openings: 1, payMin: 30, payMax: 35, mode: "remote",
    });
    expect(res?.status).toBe(200);
    expect(saved[0]!.seniority).toBe(4);
  });

  test("a stated seniority is kept as stated", async () => {
    const saved: JobPosting[] = [];
    const res = await save(staffRoutes(saved), {
      managerId: "manager-1", title: "principal engineer", openings: 1,
      payMin: 220, payMax: 260, mode: "remote", seniority: 5,
    });
    expect(res?.status).toBe(200);
    expect(saved[0]!.seniority).toBe(5);
  });
  test("a stated seniority outside 1-5 falls back to mid-level instead of saving an invisible posting", async () => {
    for (const seniority of [0, 6, -1]) {
      const saved: JobPosting[] = [];
      const res = await save(staffRoutes(saved), {
        managerId: "manager-1", title: "barista", openings: 1, payMin: 30, payMax: 35, mode: "remote", seniority,
      });
      expect(res?.status).toBe(200);
      expect(saved[0]!.seniority).toBe(3);
      const tags = postingFacts(saved[0]!).facets.flatMap(f => f.tags);
      expect(tags).toContain("career:seniority:3");
    }
  });
});
