import { describe, expect, test } from "vitest";
import { crewSessionPlan, type Crew } from "../src/plans.ts";
const crew = (over: Partial<Crew> = {}): Crew => ({
  id: "crew1", activityId: "coffee_crawl", city: "nyc", members: ["a", "b", "c"],
  cadenceDays: 7, hostRotation: ["a", "b"], sessions: [], handedOff: false,
  slot: { start: Date.UTC(2026, 9, 10, 16) }, ...over,
});
describe("crewSessionPlan guards", () => {
  test("bad cadence or clock returns null before reading the world", () => {
    const w = {} as never;
    for (const cadenceDays of [0, -7, NaN, Infinity]) {
      expect(crewSessionPlan(w, crew({ cadenceDays }), Date.UTC(2026, 9, 11), undefined)).toBeNull();
    }
    expect(crewSessionPlan(w, crew(), NaN, undefined)).toBeNull();
    expect(crewSessionPlan(w, crew({ slot: { start: NaN } }), Date.UTC(2026, 9, 11), undefined)).toBeNull();
  });
});
