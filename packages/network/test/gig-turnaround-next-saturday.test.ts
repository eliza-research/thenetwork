import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a next-weekend event day is not a this-week turnaround", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event next Saturday").turnaround).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event next Sunday").turnaround).toBeUndefined();
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday next week").turnaround).toBeUndefined();
});

test("a this-week event day is unchanged", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event Saturday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event this Saturday").turnaround).toBe("this_week");
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr, event this weekend").turnaround).toBe("this_week");
});

test("other next-weekend phrasings are not a this-week turnaround", () => {
  for (const when of ["event following Saturday", "event Saturday after next", "event Saturday of next week", "event the Saturday after next", "event a week from Saturday", "event Saturday week", "event following Sunday", "event a week from Sunday"])
    expect(parseGigPosting(`need a bartender in Brooklyn, $50/hr, ${when}`).turnaround).toBeUndefined();
});
