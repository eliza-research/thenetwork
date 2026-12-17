import { describe, expect, test } from "vitest";
import { DAY, EngineRng, fromLocal } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { newcomerWelcome } from "../src/packs/network/generators.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

// A newcomer, an eligible host, one ineligible guest who ranks into the
// welcome group, and two eligible guests behind them.
function welcomeWorld(ineligible: "only_when_asked" | "unanswered_proactive") {
  const input = emptyInput(NOW);
  const joinedOld = NOW - 90 * DAY;
  input.members.push(
    baseMember("n1", { homeCity: "nyc", state: "open", joinedAt: NOW - DAY }),
    baseMember("h1", { homeCity: "nyc", state: "open", joinedAt: joinedOld }),
    baseMember("a1", {
      homeCity: "nyc", state: "open", joinedAt: joinedOld,
      ...(ineligible === "only_when_asked" ? { prefs: { onlyWhenAsked: true } } : { unansweredProactive: 2 }),
    }),
    baseMember("g1", { homeCity: "nyc", state: "open", joinedAt: joinedOld }),
    baseMember("g2", { homeCity: "nyc", state: "open", joinedAt: joinedOld }),
  );
  for (const id of ["n1", "h1", "a1", "g1", "g2"]) {
    input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["williamsburg"] });
    input.facets.push(facet(id, 0, "interest", "jazz", ["jazz", "coffee"]));
  }
  input.facets.push(facet("h1", 1, "skill", "hosting", ["host"]));
  return new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
}

describe("newcomerWelcome guest eligibility", () => {
  test.each(["only_when_asked", "unanswered_proactive"] as const)(
    "an ineligible guest (%s) does not take a welcome seat from eligible guests",
    (ineligible) => {
      const w = welcomeWorld(ineligible);
      const groups = newcomerWelcome({ w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set<string>() });
      expect(groups).toHaveLength(1);
      expect(groups[0]!.participants).not.toContain("a1");
      expect(groups[0]!.participants).toEqual(expect.arrayContaining(["n1", "h1", "g1", "g2"]));
    },
  );
});
