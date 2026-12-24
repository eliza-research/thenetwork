import { describe, expect, test } from "vitest";
import { jobPostingRoutes } from "../service/postings.ts";
import { gigFacts, type GigPosting } from "../src/gigs.ts";

const NOW = 1_800_000_000_000;

function routes(legacyCred?: string) {
  let saved: GigPosting | undefined;
  const legacy = legacyCred === undefined ? undefined : gigFacts({
    id: "gig-1", ownerId: "rowan", title: "Weekend nurse cover", category: "general_task",
    rateUnit: "fixed", rateMinCents: 50000, rateMaxCents: 75000, mode: "onsite", area: "queens",
    skills: [], slots: 1, credRequired: legacyCred, status: "active", createdAt: NOW, updatedAt: NOW,
  });
  const tx = (strings: TemplateStringsArray) => Promise.resolve(
    !legacy ? []
    : strings.join(" ").includes("network.intents")
      ? [{ id: "gig-1", member_id: "rowan", objective: "Gig: Weekend nurse cover", category: "professional", details: legacy.intent.details, horizon_days: 14, status: "active", created_at: new Date(NOW) }]
      : legacy.facets.map(f => ({ id: f.id, member_id: f.memberId, kind: f.kind, value: f.value, tags: f.tags, privacy_scope: f.scope, provenance: f.provenance, confidence: f.confidence })),
  );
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
  ownerId: "rowan", title: "Weekend nurse cover", category: "general_task", rateUnit: "fixed",
  rateMinCents: 50000, rateMaxCents: 75000, mode: "onsite", area: "queens",
};

describe("staff gig credential requirement is stored as the worker credential id", () => {
  test("an upper-case licence is saved lower-case, matching the worker cred tag", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, credRequired: "RN" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ credRequired: "rn" });
    const tags = gigFacts(saved()!).facets.flatMap(f => f.tags);
    expect(tags).toContain("career:cred_required:rn");
  });

  test("a hyphenated licence is saved as an underscore slug, like gig skills and areas", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, credRequired: "food-handler" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ credRequired: "food_handler" });
  });

  test("a legacy stored licence is re-slugged when staff edit without resending it", async () => {
    const { post, saved } = routes("food-handler");
    const r = await post({ ...base, id: "gig-1" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ credRequired: "food_handler" });
    const tags = gigFacts(saved()!).facets.flatMap(f => f.tags);
    expect(tags).toContain("career:cred_required:food_handler");
  });

  test("a licence already stated as a slug is kept as stated", async () => {
    const { post, saved } = routes();
    const r = await post({ ...base, credRequired: "cpa" });
    expect(r.status).toBe(200);
    expect(saved()).toMatchObject({ credRequired: "cpa" });
  });
});
