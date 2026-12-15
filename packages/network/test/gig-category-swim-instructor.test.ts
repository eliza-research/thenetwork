import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a swim instructor gig reads as tutoring like a tutor or coach gig", () => {
  expect(parseGigPosting("post a gig: need a swim instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 swim instructors in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a swimming instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 swimming instructors in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a swimming coach in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a bare instructor, a bare swim, or a swim instructor lookalike does not read as tutoring", () => {
  expect(parseGigPosting("post a gig: need an instructor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a swim in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a swim instructorx in Brooklyn, $50/hr").category).toBeUndefined();
});
