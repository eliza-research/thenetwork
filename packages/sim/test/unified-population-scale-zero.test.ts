import { expect, it } from "vitest";
import { UnifiedSimCoordinator } from "../src/index.ts";

it("an explicit zero or NaN populationScale seeds no initial members, not a full population", () => {
  for (const populationScale of [0, -2, Number.NaN]) {
    const sim = new UnifiedSimCoordinator({ scenario: "city_launch", seed: 1, responseMode: "canned", populationScale });
    expect(sim.world.personaList()).toHaveLength(0);
  }
});
