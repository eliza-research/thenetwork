import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { candidateOf } from "../src/packs/business/profile.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function world(seniorities: { level: number; provenance: "said" | "connected_source" }[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "Candidate", ["peon:entity:candidate", "peon:family:software_engineer"]));
  seniorities.forEach((s, i) => {
    input.facets.push({ ...facet("m1", i + 1, "fact", "Seniority", [`peon:seniority:${s.level}`]), provenance: s.provenance });
  });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("business candidate seniority evidence", () => {
  test("a self-claimed seniority does not override a reviewed seniority", () => {
    const w = world([
      { level: 2, provenance: "connected_source" },
      { level: 5, provenance: "said" },
    ]);
    const cand = candidateOf(w, "m1");
    expect(cand?.seniority).toBe(2);
    expect(cand?.seniorityReviewedIn).toBe("m1-f1");
    expect(cand?.seniorityFacetId).toBe("m1-f1");
  });

  test("a reviewed seniority still replaces an earlier claim, and same-tier updates win", () => {
    expect(candidateOf(world([
      { level: 5, provenance: "said" },
      { level: 2, provenance: "connected_source" },
    ]), "m1")?.seniority).toBe(2);
    expect(candidateOf(world([
      { level: 2, provenance: "said" },
      { level: 5, provenance: "said" },
    ]), "m1")?.seniority).toBe(5);
    expect(candidateOf(world([
      { level: 2, provenance: "connected_source" },
      { level: 3, provenance: "connected_source" },
    ]), "m1")?.seniority).toBe(3);
  });
});
