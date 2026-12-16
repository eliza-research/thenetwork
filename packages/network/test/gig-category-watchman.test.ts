import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a watchman gig reads as labor_moving like a handyman or mover gig", () => {
  expect(parseGigPosting("post a gig: need a watchman in Brooklyn, $50/hr").category).toBe("labor_moving");
  const counted = parseGigPosting("post a gig: need 2 watchmen in Brooklyn, $50/hr");
  expect(counted.category).toBe("labor_moving");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("needing a watchman starts a gig, singular and counted", () => {
  expect(isGigCommand("need a watchman in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for a watchman in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 watchmen in Brooklyn")).toBe(true);
  expect(isGigCommand("need two watchmen in Brooklyn")).toBe(true);
});

test("watch alone or a watchman lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a watch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a watchmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need watchmenx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a watch in Brooklyn")).toBe(false);
});
