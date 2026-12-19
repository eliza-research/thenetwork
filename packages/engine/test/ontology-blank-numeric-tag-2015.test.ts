import { expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { parseOntologyTags } from "../src/packs/network/ontology.ts";

const facet = (tags: string[]): Facet => ({
  id: "f1",
  memberId: "m1" as Facet["memberId"],
  kind: "trait",
  value: "profile",
  tags,
  scope: "matchable",
  provenance: "said",
  confidence: 1,
});

test("a blank numeric ontology tag does not erase a stated hint", () => {
  const parsed = parseOntologyTags([facet([
    "econ_tier:0.8", "econ_tier:",
    "publicity_tier:0.7", "publicity_tier: ",
    "discretion:0.6", "discretion:",
    "extraction_risk:0.2", "extraction_risk:",
    "rung:music:",
  ])]);
  expect(parsed.economicHint).toBe(0.8);
  expect(parsed.publicityHint).toBe(0.7);
  expect(parsed.discretionHint).toBe(0.6);
  expect(parsed.extractionHint).toBe(0.2);
  expect(parsed.domainRungs).toEqual({});
});

test("an explicit zero numeric ontology tag still counts", () => {
  const parsed = parseOntologyTags([facet(["econ_tier:0", "rung:music:0"])]);
  expect(parsed.economicHint).toBe(0);
  expect(parsed.domainRungs).toEqual({ music: 0 });
});
