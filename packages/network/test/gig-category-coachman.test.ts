import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a coachman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a coachman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coachmen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a coach or a coachman lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a coach in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a coachmanx in Brooklyn, $50/hr").category).toBeUndefined();
});
