import { describe, expect, test } from "vitest";
import { jobPostingRoutes } from "../service/postings.ts";
import { postingFacts, type JobPosting } from "../src/jobs.ts";

const T0 = Date.UTC(2026, 11, 17, 12);

// The staff route with an empty posting store: loadPostings finds no rows, and
// applyPosting captures what the route would save through the unit of work.
function staffRoutes(saved: JobPosting[]) {
  const tx = Object.assign(async () => [], { array: (values: unknown[]) => values });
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
    expect(tags).toContain("peon:seniority:3");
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
});
