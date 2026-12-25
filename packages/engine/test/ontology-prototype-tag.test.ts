import { describe, expect, test } from "vitest";
import type { Facet, MemberId } from "@thenetwork/core";
import { parseOntologyTags } from "../src/packs/network/ontology.ts";

const facet = (tags: string[]): Facet => ({
  id: "f1", memberId: "m1" as MemberId, kind: "desire", value: "wants to meet people",
  tags, scope: "shareable", confidence: 1, provenance: "said",
});

describe("parseOntologyTags prototype-named tag values", () => {
  test("a tag value naming an Object member is unmapped, not inherited", () => {
    const out = parseOntologyTags([facet([
      "hv:spend:free", "hv:spend:constructor",
      "hv:stage:__proto__", "hv:humor:constructor", "hv:depth:__proto__",
      "hv:conn:constructor", "transition:constructor", "hv:rung:craft:constructor",
    ])]);
    expect(out.spendTier).toBe("free");
    expect(out.lifeStage).toBeUndefined();
    expect(out.humor).toEqual([]);
    expect(out.depthHint).toBeUndefined();
    expect(out.statedConnections).toEqual([]);
    expect(out.transitions).toEqual(["constructor"]);
    expect(out.domainRungs).toEqual({});
  });

  test("real mapped values still parse", () => {
    const out = parseOntologyTags([facet(["hv:spend:low", "hv:depth:deepsalon", "transition:bereavement"])]);
    expect(out.spendTier).toBe("low");
    expect(out.depthHint).toBe(0.85);
    expect(out.transitions).toEqual(["bereavement"]);
  });
});
