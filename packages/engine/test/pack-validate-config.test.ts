import { describe, expect, test } from "vitest";
import { validatePack, type AppPack } from "../src/pack.ts";

const pack = (over: Record<string, unknown> = {}) => ({
  id: "ntwrk",
  eligibility: {
    minMatchAge: 18, accountTiers: [], memberRules: [], pairRules: [],
    candidatePreRules: [], candidatePostRules: [],
  },
  ontology: { lanes: [{ id: "social", minors: "never" }], objectives: [{ id: "run" }] },
  generators: [],
  ...over,
}) as unknown as AppPack;
const withEligibility = (eligibility: Record<string, unknown>) =>
  pack({ eligibility: { minMatchAge: 18, accountTiers: [], memberRules: [], pairRules: [], candidatePreRules: [], candidatePostRules: [], ...eligibility } });

describe("validatePack config hygiene", () => {
  test("a sane minimal pack passes", () => {
    expect(() => validatePack(pack())).not.toThrow();
  });

  test("Infinity / fractional minMatchAge is refused", () => {
    expect(() => validatePack(withEligibility({ minMatchAge: Infinity }))).toThrow(/minMatchAge/);
    expect(() => validatePack(withEligibility({ minMatchAge: 18.5 }))).toThrow(/minMatchAge/);
  });

  test("NaN and inverted account-tier bounds are refused", () => {
    const tier = (minAge: number, maxAge: number) => [{ minAge, maxAge, matchable: false, label: "teen" }];
    expect(() => validatePack(withEligibility({ accountTiers: tier(NaN, 17) }))).toThrow(/age bounds/);
    expect(() => validatePack(withEligibility({ accountTiers: tier(17, 13) }))).toThrow(/age bounds/);
    expect(() => validatePack(withEligibility({ accountTiers: tier(13, 17) }))).not.toThrow();
  });

  test("duplicate objective ids are refused like duplicate lanes/rules", () => {
    const dup = pack({ ontology: { lanes: [{ id: "social", minors: "never" }], objectives: [{ id: "run" }, { id: "run" }] } });
    expect(() => validatePack(dup)).toThrow(/duplicate objective run/);
  });
});
