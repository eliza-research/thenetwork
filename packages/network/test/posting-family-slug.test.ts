import { describe, expect, test } from "vitest";
import { jobPostingRoutes } from "../service/postings.ts";
import { postingFacts, type JobPosting } from "../src/jobs.ts";

const NOW = 1_800_000_000_000;

function routes() {
  let saved: JobPosting | undefined;
  const tx = () => Promise.resolve([]);
  const handler = jobPostingRoutes({
    rt: {
      app: { id: "career" }, id: "career",
      scoped: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      unitOfWork: (fn: (n: { applyPosting: (p: JobPosting) => { ok: true } }) => unknown) =>
        fn({ applyPosting: (p: JobPosting) => { saved = p; return { ok: true as const }; } }),
    } as never,
    user: { id: "staff-1", roles: ["admin"] },
    need: () => undefined,
    audit: async () => {},
    now: () => NOW,
    log: () => {},
  });
  const post = async (body: Record<string, unknown>) => {
    const res = await handler(new Request("http://127.0.0.1/apps/career/postings", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }), "/postings");
    return { status: res!.status, body: await res!.json() as { posting?: JobPosting } };
  };
  return { post, saved: () => saved };
}

const base = {
  managerId: "rowan", title: "Data Analyst", payMin: 100, payMax: 150, mode: "remote",
};

describe("staff job posting family is stored as the candidate family id", () => {
  test("a family stated with trailing punctuation is saved as the plain slug", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, family: "Data Analyst!" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ family: "data_analyst" });
    const tags = postingFacts(saved()!).facets.flatMap(f => f.tags);
    expect(tags).toContain("career:family:data_analyst");
  });

  test("a family derived from a punctuated title is saved as the plain slug", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, title: "(Data Analyst)" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ family: "data_analyst" });
  });

  test("an accented family is saved as the ascii slug candidates carry", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, family: "Café Manager" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ family: "cafe_manager" });
  });

  test("a family already stated as a slug is kept as stated", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, family: "data_analyst" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ family: "data_analyst" });
  });
});
