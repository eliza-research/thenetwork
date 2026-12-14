import { describe, expect, test } from "vitest";
import { parseOntologyTags } from "../src/packs/network/ontology.ts";

describe("eng-ontology-empty-hint-tier", () => {
  test("eng-ontology-empty-hint-tier", () => {
    const facet = (tags: string[]) => [{ kind: "fact", provenance: "said", value: "", scope: "matchable", tags }] as never;
    expect(parseOntologyTags(facet(["econ_tier:0.5", "econ_tier:"])).economicHint).toBe(0.5);
    expect(parseOntologyTags(facet(["econ_tier:80"])).economicHint).toBe(0.8); expect(parseOntologyTags(facet(["publicity_tier:0.4", "publicity_tier: "])).publicityHint).toBe(0.4);
  });
});
