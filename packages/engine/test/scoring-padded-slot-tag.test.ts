import { fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { slotOverlapScore } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";
const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");
describe("padded availability slot tag", () => {
  test("a padded free: tag on a non-availability facet counts", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("u1", { homeCity: "nyc" }), baseMember("u2", { homeCity: "nyc" }));
    input.facets.push(
      { id: "av1", memberId: "u1", kind: "interest", value: "", tags: [" free:mon_eve "], scope: "matchable", confidence: 1, provenance: "said" },
      { id: "av2", memberId: "u2", kind: "availability_pattern", value: "mon_eve", tags: ["free:mon_eve"], scope: "matchable", confidence: 1, provenance: "said" },
    );
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
    expect(slotOverlapScore(w, ["u1", "u2"])).toBe(1);
  });
});
