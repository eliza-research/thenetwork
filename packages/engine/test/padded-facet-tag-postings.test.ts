import { describe, expect, test } from "vitest";
import { DAY, type Facet, type Member } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

const member: Member = {
  id: "u1",
  name: "u1",
  age: 29,
  joinedAt: NOW - 14 * DAY,
  state: "normal",
  homeCity: "nyc",
  unansweredProactive: 0,
  apps: ["ntwrk"],
  prefs: {
    categoriesOptIn: ["help", "social", "professional", "romance"],
    romanceOptIn: true,
    formats: ["one_to_one", "small_group"],
    quietHours: [22, 8],
    maxTravelMinutes: 45,
    onlyWhenAsked: false,
  },
};

const facet = (id: string, kind: Facet["kind"], tags: string[]): Facet => ({
  id, memberId: "u1", kind, value: "jazz", tags,
  scope: "matchable", provenance: "said", confidence: 1,
});

describe("padded facet tags", () => {
  test("a padded, capitalised facet tag is indexed under the tag it names", () => {
    const input: EngineInput = {
      now: NOW,
      members: [member],
      facets: [facet("f1", "interest", [" Jazz ", ""]), facet("f2", "desire", [" Jazz"])],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      events: [],
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    expect(w.members.get("u1")!.tags).toEqual(new Set(["jazz"]));
    expect(w.tagPostings.get("jazz")).toEqual(["u1"]);
    expect(w.members.get("u1")!.cluster).toBe("jazz");
  });
});
