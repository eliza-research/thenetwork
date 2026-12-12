import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an instructor gig reads as tutoring like a tutor gig", () => {
  expect(parseGigPosting("post a gig: need a yoga instructor, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 instructors for a workshop, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a coach, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need an instructorx, $50/hr").category).toBeUndefined();
});
