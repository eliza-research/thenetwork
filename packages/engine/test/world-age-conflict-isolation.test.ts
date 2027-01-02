import { describe, expect, test } from "vitest";
import type { Edge, Facet, Member, Presence } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { humanVectorOf } from "../src/humanVector.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 22, 16, 0);

function makeMember(id: string, over: Partial<Member> = {}): Member {
  return {
    id,
    name: `${id} Member`,
    age: 24,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 30 * 86_400_000,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "help", "events", "professional"],
      romanceOptIn: false,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 40,
      onlyWhenAsked: false,
      quietHours: [23, 7],
    },
    ...over,
  };
}

function makeWorld(members: Member[], edges: Edge[], facets: Facet[]): World {
  const presence: Presence[] = members.map(m => ({
    memberId: m.id,
    city: "nyc",
    areas: ["williamsburg"],
    type: "home",
  }));
  const input: EngineInput = {
    now: NOW,
    members,
    facets,
    intents: [],
    presence,
    edges,
    recentProposals: [],
  };
  return new World(input, resolveConfig({}), localEmbed);
}

describe("World minors isolation for age-conflicted members", () => {
  test("excludes ageConflict members with stated adult age from minors set, warm graph, adult graph, SpatialIndex, inviterRoot, and humanVector", () => {
    const a = makeMember("a", { age: 25 });
    const b = makeMember("b", { age: 26, invitedBy: "conflicted" });
    const c = makeMember("c", { age: 24 });
    const conflicted = makeMember("conflicted", { age: 22, ageConflict: true });

    const edges: Edge[] = [
      { from: "a", to: "conflicted", type: "knows", strength: 0.9, explicit: true, createdAt: NOW - 86_400_000 },
      { from: "conflicted", to: "b", type: "knows", strength: 0.9, explicit: true, createdAt: NOW - 86_400_000 },
      { from: "a", to: "c", type: "knows", strength: 0.9, explicit: true, createdAt: NOW - 86_400_000 },
    ];
    const facets: Facet[] = [
      { id: "f_a", memberId: "a", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
      { id: "f_b", memberId: "b", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
      { id: "f_c", memberId: "c", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
      { id: "f_x", memberId: "conflicted", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
    ];

    const w = makeWorld([a, b, c, conflicted], edges, facets);

    // Core minor set must match adultForMatching().
    expect(w.minors.has("conflicted")).toBe(true);
    expect(w.minors.has("c")).toBe(false);

    // Warm graph and degree must never route through an age-conflicted member.
    expect(w.isWarm("a", "conflicted")).toBe(false);
    expect(w.isWarm("conflicted", "b")).toBe(false);
    expect(w.positive.has("conflicted")).toBe(false);
    expect(w.get("a")!.degree).toBe(1);
    expect(w.get("b")!.degree).toBe(0);
    expect(w.isWarm("a", "c")).toBe(true);

    // Derived adult graph structures (Leiden, brokerage, Adamic-Adar) must exclude conflicted.
    expect(w.adultGraph.ids).not.toContain("conflicted");
    expect(w.adultGraph.ids).toContain("c");
    expect(w.leidenMicro.communityOf.has("conflicted")).toBe(false);
    expect(w.brokerage.has("conflicted")).toBe(false);
    expect(w.adamicAdar.get("a")?.get("b")).toBeUndefined();

    // SpatialIndex must not index an age-conflicted member.
    expect(w.spatialIndex.hasMember("conflicted")).toBe(false);
    expect(w.spatialIndex.hasMember("c")).toBe(true);

    // Inviter fairness cohort chain must stop before an age-conflicted member.
    expect(w.get("b")!.inviterRoot).toBe("b");

    // Downstream humanVector respects World.minors.
    expect(humanVectorOf(w, "conflicted")).toBeNull();
    expect(humanVectorOf(w, "c")).not.toBeNull();
  });

  test("preserves ageCheckFailed resolution alongside adult matching for verified adults", () => {
    const adult = makeMember("adult", { age: 25 });
    const failedFacet: Facet = {
      id: "f_fail",
      memberId: "adult",
      kind: "fact",
      value: "Age check failed",
      tags: ["verify:age:fail"],
      scope: "agent_private",
      provenance: "vouched",
      confidence: 1,
      validFrom: NOW - 86_400_000,
    };
    const w = makeWorld([adult], [], [failedFacet]);
    expect(w.get("adult")!.m.ageCheckFailed).toBe(true);
    expect(w.get("adult")!.m.teenReady).toBe(false);
    expect(w.spatialIndex.hasMember("adult")).toBe(false);
  });

  test("excludes genuine minors from SpatialIndex via SpatialIndex adult invariant while keeping adult members indexed", () => {
    const adult = makeMember("adult", { age: 25 });
    const teen = makeMember("teen", { age: 16 });
    const facets: Facet[] = [
      { id: "f_adult", memberId: "adult", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
      { id: "f_teen", memberId: "teen", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", provenance: "said", confidence: 1 },
    ];
    const w = makeWorld([adult, teen], [], facets);
    expect(w.minors.has("teen")).toBe(true);
    expect(w.spatialIndex.hasMember("teen")).toBe(false);
    expect(w.spatialIndex.hasMember("adult")).toBe(true);
  });
});
