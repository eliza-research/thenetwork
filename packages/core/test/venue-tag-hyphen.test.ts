import { describe, expect, test } from "vitest";
import { fromLocal, rankVenuesForMatch, seedVenuesForCity, type MemberVenuePrefs } from "../src/index.ts";

function prefs(memberId: string, hobby: string): MemberVenuePrefs {
  return {
    memberId, age: 29, drinksAlcohol: true, vegetarian: false, vegan: false,
    wheelchairNeeded: false, maxBudgetTier: 3, maxTravelMinutes: 45,
    visitedVenueIds: [], rejectedVenueIds: [], hobbies: [hobby],
  };
}
function hexScore(hobby: string): number {
  const startMs = fromLocal(2026, 11, 18, 14, "America/New_York");
  const ranked = rankVenuesForMatch(seedVenuesForCity("nyc"), {
    city: "nyc",
    memberAreas: ["Flatiron", "Flatiron"],
    members: [prefs("a", hobby), prefs("b", hobby)],
    startMs,
    mode: "date",
    app: "slop",
    targetHobbies: [hobby],
  }, startMs);
  return ranked.find(c => c.venue.id === "nyc-hex-and-co-union")?.score ?? -1;
}
describe("rankVenuesForMatch hyphenated hobby tags", () => {
  test("board-games scores like board games against the board_games venue tag", () => {
    expect(hexScore("board-games")).toBe(hexScore("board games"));
    expect(hexScore("board-games")).toBeGreaterThan(hexScore("surfing"));
  });
});
