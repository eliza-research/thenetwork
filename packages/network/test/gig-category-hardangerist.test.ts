import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hardangerist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a hardangerist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two hardangerists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hardanger fiddler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two hardanger fiddlers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig roles keep their categories", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
