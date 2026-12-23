import { describe, expect, it } from "vitest";
import { loveEngineInput, loveEngineMatcher } from "../src/apps/love/enginePack.ts";
import { makeLovePack } from "@thenetwork/engine/src/packs/love/index.ts";
import type { LoveAskField, LoveSnapshot } from "../src/apps/love/snapshot.ts";
import { Rng } from "@thenetwork/core";

function makeMinimalSnapshot(): LoveSnapshot {
  const basePrefs = {
    categoriesOptIn: ["romantic" as const],
    quietHours: [22, 8] as [number, number],
    romanceOptIn: true,
    formats: ["one_to_one" as const],
    maxTravelMinutes: 45,
    onlyWhenAsked: false,
  };
  return {
    now: Date.UTC(2026, 9, 12),
    members: [
      { id: "m1", name: "Alex", homeCity: "nyc", state: "normal", prefs: basePrefs, joinedAt: 0, age: 28, unansweredProactive: 0 },
      { id: "m2", name: "Sam", homeCity: "nyc", state: "normal", prefs: basePrefs, joinedAt: 0, age: 29, unansweredProactive: 0 },
    ],
    facets: [],
    intents: [],
    presence: [],
    edges: [],
    recentProposals: [],
    interactions: [],
    feedback: [],
    safetyHolds: [],
    asks: [
      { memberId: "m1", at: 100, field: "orientation" },
      { memberId: "m2", at: 200, field: "toString" as unknown as LoveAskField },
    ],
  } as unknown as LoveSnapshot;
}

describe("loveEnginePack own-property and defensive guards", () => {
  it("filters prototype-inherited ask fields and clones exposureDebt in loveEngineInput", () => {
    const debt = { m1: 1.5 };
    const snap = makeMinimalSnapshot();
    const input = loveEngineInput(snap, debt);

    expect(input.recentAsks).toEqual([
      { memberId: "m1", at: 100, reason: "love_orientation" },
    ]);
    expect(input.exposureDebt).toEqual({ m1: 1.5 });
    expect(input.exposureDebt).not.toBe(debt);
  });

  it("ignores prototype-inherited ask reasons and malformed/self proposals returned by the pack", async () => {
    const basePack = makeLovePack({});
    const customPack = {
      ...basePack,
      selection: {
        ...basePack.selection,
        extraAsksEnabled: () => true,
        extraAsks: (_w: unknown, id: string, _mi: unknown, _lastAsk: unknown, add: (reason: string) => void) => {
          if (id === "m1") add("toString");
          if (id === "m2") add("love_basics");
        },
      },
    };
    const matcher = loveEngineMatcher({
      pack: customPack,
      onRun: (_week, run) => {
        // Inject malformed proposals (missing/non-array/short/self/unknown participants)
        const proposals = run.proposals as unknown as Array<Record<string, unknown>>;
        proposals.push(
          null as unknown as Record<string, unknown>,
          {},
          { participants: null },
          { participants: "m1" },
          { participants: ["m1"] },
          { participants: ["m1", "m1"] },
          { participants: ["m1", "ghost"] },
        );
      },
    });
    const res = await matcher.propose({
      week: 0,
      snapshot: makeMinimalSnapshot(),
      profiles: new Map(),
      capPerWeek: 3,
      rng: new Rng(1),
    });

    expect(Array.isArray(res)).toBe(false);
    if (!Array.isArray(res)) {
      expect(res.asks).toEqual([{ memberId: "m2", field: "basics" }]);
      expect(res.proposals).toEqual([]);
    }
  });
});
