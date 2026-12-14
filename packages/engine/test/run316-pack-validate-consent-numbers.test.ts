import { describe, expect, test } from "vitest";
import { validatePack } from "../src/pack.ts";

describe("pack-validate-consent-numbers", () => {
  test("pack-validate-consent-numbers", () => {
    const pack = { id: "ntwrk", eligibility: { minMatchAge: 18, accountTiers: [], memberRules: [], pairRules: [], candidatePreRules: [], candidatePostRules: [] }, ontology: { lanes: [], objectives: [] }, generators: [], consent: { default: { kind: "double_opt_in", blind: true, revealOn: "mutual_yes", expiresHours: Number.NaN }, byKind: {} } } as never;
    expect(() => validatePack(pack)).toThrow(/expiresHours/);
  });
});
