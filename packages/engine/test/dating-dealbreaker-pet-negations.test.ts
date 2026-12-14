import { describe, expect, it } from "vitest";
import { DAY, type Facet, type Member, type MemberId } from "@thenetwork/core";
import { slopProfiles } from "../src/packs/dating/index.ts";
import { statedDealbreaker } from "../src/packs/dating/score.ts";
import type { EngineInput } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

function member(id: MemberId): Member {
  return {
    id,
    name: id,
    age: 29,
    joinedAt: NOW - 14 * DAY,
    state: "normal",
    homeCity: "nyc",
    unansweredProactive: 0,
    apps: ["slop"],
    prefs: {
      categoriesOptIn: ["romance"],
      romanceOptIn: true,
      formats: ["one_to_one"],
      quietHours: [22, 8],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

function buildProfiles(dealbreakers: readonly string[], petTags: readonly string[]) {
  const facets: Facet[] = [
    {
      id: "f1",
      memberId: "m1",
      app: "slop",
      kind: "preference",
      value: "dealbreakers",
      tags: dealbreakers.map(d => `dating:dealbreaker:${d}`),
      scope: "matchable",
      provenance: "said",
      confidence: 1,
    },
    {
      id: "f2",
      memberId: "m2",
      app: "slop",
      kind: "fact",
      value: "pets",
      tags: petTags.map(p => `dating:pets:${p}`),
      scope: "matchable",
      provenance: "said",
      confidence: 1,
    },
  ];
  const input: EngineInput = {
    now: NOW,
    members: [member("m1"), member("m2")],
    presence: [
      { memberId: "m1", city: "nyc", type: "home", areas: ["astoria"] },
      { memberId: "m2", city: "nyc", type: "home", areas: ["astoria"] },
    ],
    facets,
    intents: [],
    edges: [],
    interactions: [],
    recentProposals: [],
  };
  const profiles = slopProfiles(input);
  return { a: profiles.get("m1")!, b: profiles.get("m2")! };
}

describe("statedDealbreaker pet negations and allergies", () => {
  it("does not treat negated pet or allergy tags as owning that pet", () => {
    for (const [dealbreaker, petTag] of [
      ["cat_allergy", "no_cats"],
      ["no_cats", "cat_allergy"],
      ["cat_allergy", "allergic_to_cats"],
      ["dog_allergy", "no_dogs"],
      ["no_dogs", "dog_allergy"],
      ["pet_allergy", "no_cats"],
      ["no_pets", "no_dogs"],
      ["pet_allergy", "cat_allergy"],
      ["no_pets", "no"],
      ["no_pets", "none"],
      ["no_pets", "   "],
    ] as const) {
      const { a, b } = buildProfiles([dealbreaker], [petTag]);
      expect(statedDealbreaker(a, b), `${dealbreaker} vs ${petTag}`).toBeUndefined();
    }
  });

  it("still blocks genuine pet ownership including mixed negation and ownership tags", () => {
    const catOwner = buildProfiles(["cat_allergy"], ["cat"]);
    expect(statedDealbreaker(catOwner.a, catOwner.b)).toBe("cat_allergy");

    const dogOwner = buildProfiles(["dog_allergy"], ["has_dog"]);
    expect(statedDealbreaker(dogOwner.a, dogOwner.b)).toBe("dog_allergy");

    const mixed = buildProfiles(["cat_allergy"], ["no_cats", "dog"]);
    expect(statedDealbreaker(mixed.a, mixed.b)).toBeUndefined();

    const mixedDog = buildProfiles(["dog_allergy"], ["no_cats", "dog"]);
    expect(statedDealbreaker(mixedDog.a, mixedDog.b)).toBe("dog_allergy");

    const otherPet = buildProfiles(["no_pets"], ["bird"]);
    expect(statedDealbreaker(otherPet.a, otherPet.b)).toBe("no_pets");
  });
});
