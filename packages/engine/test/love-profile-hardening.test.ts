import { describe, expect, it } from "vitest";
import { DAY, type Member } from "@thenetwork/core";
import type { EngineInput } from "../src/types.ts";
import { loveProfiles } from "../src/packs/love/profile.ts";

const NOW = Date.UTC(2026, 10, 26, 18, 0, 0);

function makeMember(id: string): Member {
  return {
    id,
    name: "Alex",
    homeCity: "nyc",
    state: "open",
    age: 29,
    prefs: {
      categoriesOptIn: ["romance"],
      formats: ["one_to_one"],
      romanceOptIn: true,
      maxTravelMinutes: 30,
      quietHours: [22, 8],
      onlyWhenAsked: false,
    },
    joinedAt: NOW - 10 * DAY,
    unansweredProactive: 0,
  };
}

describe("packs/love/profile hardening", () => {
  it("ignores future recentAsks and handles prototype-keyed ask reasons without corrupting askCounts", () => {
    const m = makeMember("m-asks");
    const input: EngineInput = {
      now: NOW,
      members: [m],
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      recentAsks: [
        { memberId: m.id, reason: "toString", at: NOW - DAY },
        { memberId: m.id, reason: "constructor", at: NOW - DAY },
        { memberId: m.id, reason: "__proto__", at: NOW - DAY },
        { memberId: m.id, reason: "love_future_field", at: NOW + DAY },
      ],
    };

    const profile = loveProfiles(input).get(m.id)!;
    expect(profile.askCounts.toString).toBe(1);
    expect(profile.askCounts.constructor).toBe(1);
    expect(Object.getOwnPropertyDescriptor(profile.askCounts, "__proto__")?.value).toBe(1);
    expect(profile.askCounts.love_future_field).toBeUndefined();
    expect(profile.openAsks).not.toContain("future_field");
  });

  it("guards entityTags lookup with Object.hasOwn for prototype-named member IDs", () => {
    const m = makeMember("toString");
    const input: EngineInput = {
      now: NOW,
      members: [m],
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      entityTags: {},
    };

    const profile = loveProfiles(input).get(m.id)!;
    expect(profile.structuredTags).toBeUndefined();
  });

  it("drops malformed or non-finite wants, self, and religionImportance tag values instead of emitting NaN", () => {
    const m = makeMember("m-num");
    const input: EngineInput = {
      now: NOW,
      members: [m],
      facets: [
        {
          id: "f-bad",
          memberId: m.id,
          kind: "trait",
          value: "nums",
          tags: [
            "love:religion_importance:very",
            "love:wants:a=1",
            "love:wants:b=2",
            "love:wants:c=NaN",
            "love:wants:d=4",
            "love:wants:e=5",
            "love:self:a=1",
            "love:self:b=2",
            "love:self:c=3",
            "love:self:d=4",
            "love:self:e=",
          ],
          scope: "matchable",
          provenance: "said",
          confidence: 1,
        },
      ],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
    };

    const profile = loveProfiles(input).get(m.id)!;
    expect(profile.values.religionImportance).toBeUndefined();
    expect(profile.wants).toBeUndefined();
    expect(profile.self).toBeUndefined();
  });
});
