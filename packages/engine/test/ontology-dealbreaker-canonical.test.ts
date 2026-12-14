import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { networkConstraints } from "../src/packs/network/ontology.ts";

const facet = (tags: string[]): Facet => ({
  id: "f1", memberId: "m1", kind: "boundary", value: "x", tags,
  scope: "agent_private", provenance: "stated", confidence: 1,
});

describe("networkConstraints dealbreaker tags", () => {
  test("a padded or capitalised dealbreaker tag still names its dealbreaker, once", () => {
    const out = networkConstraints([facet([
      " Dealbreaker:Smoking ", "dealbreaker:smoking", "dealbreaker:", "dealbreaker:  ", "dealbreaker:dogs",
    ])]);
    expect(out.dealbreakers).toEqual(["smoking", "dogs"]);
  });
  test("a duplicated romance is/seeks value is kept once", () => {
    const out = networkConstraints([facet([
      "romance:is:woman", "romance:is:woman", "romance:seeks:man", "romance:seeks:man",
    ])]);
    expect(out.romance?.is).toEqual(["woman"]);
    expect(out.romance?.seeks).toEqual(["man"]);
  });
});
