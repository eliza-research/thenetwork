import { describe, expect, it } from "vitest";
import { parseOntologyTags } from "../src/packs/network/ontology.ts";

const facet = (tags: string[]) =>
  ({ kind: "fact", provenance: "inferred", value: "", tags }) as unknown as Parameters<typeof parseOntologyTags>[0][number];

describe("parseOntologyTags blank numeric tags", () => {
  it("does not read a blank tier or rung as zero", () => {
    const parsed = parseOntologyTags([facet(["econ_tier:", "publicity_tier:", "discretion:", "extraction_risk:", "rung:craft:"])]);
    expect(parsed.economicHint).toBeUndefined();
    expect(parsed.publicityHint).toBeUndefined();
    expect(parsed.discretionHint).toBeUndefined();
    expect(parsed.extractionHint).toBeUndefined();
    expect(parsed.domainRungs.craft).toBeUndefined();
  });
  it("still reads real values, including a real zero", () => {
    const parsed = parseOntologyTags([facet(["econ_tier:0", "rung:craft:7"])]);
    expect(parsed.economicHint).toBe(0);
    expect(parsed.domainRungs.craft).toBe(7);
  });
});
