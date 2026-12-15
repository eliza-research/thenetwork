import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a whitesmith gig reads as labor_moving like a handyman or painter gig", () => {
  expect(parseGigPosting("post a gig: need a whitesmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 whitesmiths in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a whitesmith lookalike does not read as labor_moving and other categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a whitesmithx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});
