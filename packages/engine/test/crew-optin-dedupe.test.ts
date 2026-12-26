import { describe, expect, test } from "vitest";
import { crewOptIn, type Crew } from "../src/plans.ts";
const crew = (members: string[]): Crew => ({
  id: "crew1", activityId: "coffee_crawl", city: "nyc", members,
  cadenceDays: 7, hostRotation: ["a", "a", "b", "c"], sessions: [], handedOff: false,
  slot: { start: Date.UTC(2026, 9, 10, 16) },
});
describe("crewOptIn duplicates", () => {
  test("a duplicated member counts once toward the floor and rotation", () => {
    expect(crewOptIn(crew(["a", "a", "b"]), ["a", "b"])).toBeNull();
    const out = crewOptIn(crew(["a", "a", "b", "c"]), ["a", "b", "c"]);
    expect(out?.members).toEqual(["a", "b", "c"]);
    expect(out?.hostRotation).toEqual(["a", "b", "c"]);
  });
});
