import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { parseOntologyTags } from "../src/packs/network/ontology.ts";
const facet = (tags: string[]): Facet => ({ id: "f1", memberId: "m1", kind: "preference", value: "x", tags, scope: "matchable", provenance: "stated", confidence: 1 });
describe("parseOntologyTags padded values", () => {
  test("a space after the colon does not void spend, stage, guild or language tags", () => {
    const out = parseOntologyTags([facet(["spend: low", "stage: student", "guild: chess club ", "lang_native: spanish"])]);
    expect(out.spendTier).toBe("low");
    expect(out.lifeStage).toBe("student");
    expect(out.guilds).toEqual(["chess club"]);
    expect(out.nativeLanguages).toEqual(["spanish"]);
  });
});
