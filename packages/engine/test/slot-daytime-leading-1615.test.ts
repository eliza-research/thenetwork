import { fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { slotOverlapScore } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

function overlap(aValue: string, bValue: string): number | undefined {
  const input = emptyInput(NOW);
  input.members.push(baseMember("u1", { homeCity: "nyc" }), baseMember("u2", { homeCity: "nyc" }));
  input.facets.push(
    { id: "av1", memberId: "u1", kind: "availability_pattern", value: aValue, tags: [], scope: "matchable", confidence: 1, provenance: "said" },
    { id: "av2", memberId: "u2", kind: "availability_pattern", value: bValue, tags: [], scope: "matchable", confidence: 1, provenance: "said" },
  );
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
  return slotOverlapScore(w, ["u1", "u2"]);
}

describe("availability slot mask", () => {
  test("a leading daytime keeps only morning and afternoon", () => {
    expect(overlap("daytime tue", "tue evening")).toBe(0);
    expect(overlap("day tue", "tue evening")).toBe(0);
    expect(overlap("daytime tue", "tue morning")).toBeGreaterThan(0);
    expect(overlap("tue daytime", "tue evening")).toBe(0);
  });
});
