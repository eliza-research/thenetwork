import { describe, expect, test } from "vitest";
import { validatePack, type AppPack } from "../src/pack.ts";

const makePack = (over: Record<string, unknown> = {}) =>
  ({
    id: "ntwrk",
    eligibility: {
      minMatchAge: 18,
      accountTiers: [],
      memberRules: [],
      pairRules: [],
      candidatePreRules: [],
      candidatePostRules: [],
    },
    ontology: {
      lanes: [
        { id: "social", minors: "never" },
        { id: "romance", minors: "never", neverInPlans: true },
      ],
      objectives: [{ id: "run" }],
    },
    generators: [{ name: "gen_a", run: () => [] }],
    ...over,
  }) as unknown as AppPack;

describe("validatePack safety & contract invariants", () => {
  test("rejects accountTiers whose maxAge reaches or exceeds minMatchAge (including >= 18 adult tiers)", () => {
    const adultTier = makePack({
      eligibility: {
        minMatchAge: 18,
        accountTiers: [{ minAge: 18, maxAge: 25, matchable: false, label: "young_adult" }],
        memberRules: [],
        pairRules: [],
        candidatePreRules: [],
        candidatePostRules: [],
      },
    });
    expect(() => validatePack(adultTier)).toThrow(/below minMatchAge|minMatchAge/i);

    const straddleHigherFloor = makePack({
      eligibility: {
        minMatchAge: 21,
        accountTiers: [{ minAge: 18, maxAge: 22, matchable: false, label: "under21" }],
        memberRules: [],
        pairRules: [],
        candidatePreRules: [],
        candidatePostRules: [],
      },
    });
    expect(() => validatePack(straddleHigherFloor)).toThrow(/below minMatchAge|minMatchAge/i);
  });

  test("rejects overlapping accountTiers and blank or duplicate tier labels", () => {
    const overlapping = makePack({
      eligibility: {
        minMatchAge: 18,
        accountTiers: [
          { minAge: 13, maxAge: 16, matchable: false, label: "young_teen" },
          { minAge: 16, maxAge: 17, matchable: false, label: "older_teen" },
        ],
        memberRules: [],
        pairRules: [],
        candidatePreRules: [],
        candidatePostRules: [],
      },
    });
    expect(() => validatePack(overlapping)).toThrow(/overlap/i);

    const blankLabel = makePack({
      eligibility: {
        minMatchAge: 18,
        accountTiers: [{ minAge: 13, maxAge: 17, matchable: false, label: "   " }],
        memberRules: [],
        pairRules: [],
        candidatePreRules: [],
        candidatePostRules: [],
      },
    });
    expect(() => validatePack(blankLabel)).toThrow(/label/i);

    const dupLabel = makePack({
      eligibility: {
        minMatchAge: 18,
        accountTiers: [
          { minAge: 13, maxAge: 15, matchable: false, label: "teen" },
          { minAge: 16, maxAge: 17, matchable: false, label: "teen" },
        ],
        memberRules: [],
        pairRules: [],
        candidatePreRules: [],
        candidatePostRules: [],
      },
    });
    expect(() => validatePack(dupLabel)).toThrow(/duplicate account tier/i);
  });

  test("rejects blank or whitespace-only generator, rule, lane, and objective identifiers", () => {
    expect(() =>
      validatePack(makePack({ generators: [{ name: "  ", run: () => [] }] })),
    ).toThrow(/blank generator/i);

    expect(() =>
      validatePack(
        makePack({
          ontology: {
            lanes: [{ id: "", minors: "never" }],
            objectives: [{ id: "run" }],
          },
        }),
      ),
    ).toThrow(/blank lane/i);

    expect(() =>
      validatePack(
        makePack({
          ontology: {
            lanes: [{ id: "social", minors: "never" }],
            objectives: [{ id: "\t" }],
          },
        }),
      ),
    ).toThrow(/blank objective/i);
  });

  test("rejects plans.lane targeting unknown lanes or neverInPlans lanes while allowing valid lanes", () => {
    expect(() =>
      validatePack(makePack({ plans: { lane: "nonexistent", activities: [] } })),
    ).toThrow(/plans\.lane/i);

    expect(() =>
      validatePack(makePack({ plans: { lane: "romance", activities: [] } })),
    ).toThrow(/neverInPlans|plans\.lane/i);

    expect(() =>
      validatePack(
        makePack({
          id: "friends",
          ontology: {
            lanes: [{ id: "social", minors: "teenFriendship" }],
            objectives: [{ id: "run" }],
          },
          plans: { lane: "social", activities: [] },
        }),
      ),
    ).not.toThrow();

    // Valid adult plans lane still passes
    expect(() =>
      validatePack(makePack({ plans: { lane: "social", activities: [] } })),
    ).not.toThrow();
  });
});
