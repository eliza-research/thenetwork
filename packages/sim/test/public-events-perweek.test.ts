import { describe, expect, it } from "vitest";
import { publicEvents } from "../src/snapshot.ts";
const snap = {
  now: 0,
  members: [{ id: "a", homeCity: "nyc", age: 30 }],
  facets: [{ memberId: "a", kind: "interest", tags: ["hiking"] }],
} as never;
describe("publicEvents perWeek", () => {
  it("floors a fractional cadence and refuses a non-finite one", () => {
    const whole = publicEvents(snap, 2).length;
    expect(publicEvents(snap, 2.5).length).toBe(whole);
    expect(publicEvents(snap, Number.NaN)).toEqual([]);
    expect(publicEvents(snap, -1)).toEqual([]);
  });
});
