import { expect, test } from "vitest";
import { seedVenuesForCity } from "@thenetwork/core";
import { loveHooks } from "../service/packs.ts";

// The love venue hook first asks the planner for a venue record that honors
// each participant's red lines. When the planner finds none, it falls back
// to loveVenue, which cannot honor red lines, so the hook must return no
// venue at all for a participant with a red line. Vegetarian and smoke-free
// are red lines memberVenueRedLines passes to the planner; the fallback
// guard must treat them the same as the other red lines.
test.each(["vegetarian", "smoke_free"])(
  "the love venue fallback returns no venue for a %s participant when no planner venue fits",
  (tag) => {
    const seed = seedVenuesForCity("nyc")[0]!;
    const venue = {
      ...seed,
      id: "meat-and-smoke",
      name: "Meat And Smoke",
      status: "active" as const,
      public: true as const,
      indoor: true,
      category: "restaurant" as const,
      servesVegetarian: false,
      servesVegan: false,
      isSmokeFree: false,
    };
    const hooks = loveHooks(undefined, "nyc", () => [venue] as never);
    const facet = (memberId: string, tags: string[]) => ({
      id: `${memberId}:${tags.join(":")}`, memberId, kind: "fact", value: tags[0], tags,
      scope: "agent_private", provenance: "said", confidence: 1, validFrom: 0,
      source: "chat", observedAt: 0, inferred: false, confirmedByMember: true,
    });
    const input = {
      now: Date.UTC(2026, 11, 22, 17),
      members: [
        { id: "a", age: 30, joinedAt: 0, prefs: { categoriesOptIn: ["romance"], romanceOptIn: true } },
        { id: "b", age: 31, joinedAt: 0, prefs: { categoriesOptIn: ["romance"], romanceOptIn: true } },
      ],
      facets: [
        facet("a", [tag]),
        facet("a", ["love:zip:10001"]),
        facet("b", ["love:zip:10001"]),
      ],
      presence: [
        { memberId: "a", type: "home", areas: ["zip:10001"] },
        { memberId: "b", type: "home", areas: ["zip:10001"] },
      ],
      intents: [],
      recentProposals: [],
      edges: [],
      blocks: [],
      avoid: [],
    };
    const result = hooks.venue!(
      { id: "opp1", category: "romance", participants: ["a", "b"] as never, meetingAt: Date.UTC(2026, 11, 23, 0) },
      () => input as never,
    );
    expect(result).toBeUndefined();
  },
);
