import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("plural instrument lessons read as tutoring gigs like the singular", () => {
  expect(parseGigPosting("post a gig: guitar lesson in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: guitar lessons in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: piano lessons in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: music lessons in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: drum lessons in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: violin lessons in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
