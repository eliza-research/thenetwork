import { describe, expect, test } from "vitest";
import { validatePack } from "../src/pack.ts";

describe("pack-validate-blank-ids", () => {
  test("pack-validate-blank-ids", () => {
    const pack = { id: "ntwrk", eligibility: { minMatchAge: 18, accountTiers: [], memberRules: [], pairRules: [], candidatePreRules: [], candidatePostRules: [] }, ontology: { lanes: [], objectives: [] }, generators: [{ name: "  " }], consent: { default: { kind: "probe_first", order: "wanter_first", reveal: "confirm", anonymousProbe: true }, byKind: {} } } as never;
    expect(() => validatePack(pack)).toThrow(/blank generator/);
  });
});
