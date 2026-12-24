import { describe, expect, test } from "vitest";
import { jobPostingRoutes } from "../service/postings.ts";
import { gigFacts, type GigPosting } from "../src/gigs.ts";

const NOW = 1_800_000_000_000;

function routes(prev?: GigPosting) {
  let saved: GigPosting | undefined;
  const tx = (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (!prev) return Promise.resolve([]);
    if (sql.includes("network.intents")) {
      const { intent } = gigFacts(prev);
      return Promise.resolve([{
        id: intent.id, member_id: intent.memberId, objective: intent.objective, category: intent.category,
        details: intent.details, horizon_days: intent.horizonDays, status: intent.status,
        created_at: new Date(intent.createdAt),
      }]);
    }
    return Promise.resolve(gigFacts(prev).facets.map(f => ({
      id: f.id, member_id: f.memberId, kind: f.kind, value: f.value, tags: f.tags,
      privacy_scope: f.scope, provenance: f.provenance, confidence: f.confidence,
    })));
  };
  const handler = jobPostingRoutes({
    rt: {
      app: { id: "career" }, id: "career",
      scoped: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      unitOfWork: (fn: (n: { applyGigPosting: (g: GigPosting) => { ok: true } }) => unknown) =>
        fn({ applyGigPosting: (g: GigPosting) => { saved = g; return { ok: true as const }; } }),
    } as never,
    user: { id: "staff-1", roles: ["admin"] },
    need: () => undefined,
    audit: async () => {},
    now: () => NOW,
    log: () => {},
  });
  const post = async (body: Record<string, unknown>) => {
    const res = await handler(new Request("http://127.0.0.1/apps/career/gigs", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }), "/gigs");
    return { status: res!.status, body: await res!.json() as { gig?: GigPosting } };
  };
  return { post, saved: () => saved };
}

const base = {
  ownerId: "rowan", title: "Landing page audit", category: "dev_design", rateUnit: "fixed",
  rateMinCents: 50000, rateMaxCents: 75000, mode: "onsite",
};

describe("staff gig city follows its area", () => {
  test("a new gig in an SF area with no city stated is saved in SF, not the default NYC market", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, area: "mission" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ area: "mission", city: "sf" });
  });

  test("moving a gig to an area in another city moves its city too", async () => {
    const prev: GigPosting = {
      id: "gig-1", ownerId: "rowan", title: "Landing page audit", category: "dev_design",
      rateUnit: "fixed", rateMinCents: 50000, rateMaxCents: 75000, mode: "onsite",
      area: "queens", city: "nyc", skills: [], slots: 1, status: "active",
      createdAt: NOW - 1000, updatedAt: NOW - 1000,
    };
    const { post, saved } = routes(prev);
    const r = await post({ id: "gig-1", ownerId: "rowan", area: "mission" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ area: "mission", city: "sf" });
  });

  test("an explicit city still wins over the area", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, area: "chinatown", city: "la" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ area: "chinatown", city: "la" });
  });

  test("a Chinatown edit keeps the stored LA market", async () => {
    const previous: GigPosting = {
      ...base, rateUnit: "fixed", mode: "onsite", category: "dev_design", id: "gig-1",
      area: "echo_park", city: "la", skills: [], slots: 1, status: "active",
      createdAt: NOW - 1000, updatedAt: NOW - 1000,
    };
    const { post, saved } = routes(previous);
    const response = await post({ id: previous.id, ownerId: previous.ownerId, area: "  CHINATOWN  " });
    expect(response.status).toBe(200);
    const tags = gigFacts(saved()!).facets.flatMap(facet => facet.tags);
    expect(tags.filter(tag => tag.startsWith("career:market:"))).toEqual(["career:market:la"]);
  });
});
