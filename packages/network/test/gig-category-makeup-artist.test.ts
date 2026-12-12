import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a makeup artist gig reads as creative like a stylist", () => {
  expect(parseGigPosting("post a gig: need a makeup artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: makeup for a shoot in Brooklyn, $50/hr").category).toBe("creative");
});

test("existing gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need movers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need makeup exam help in Brooklyn, $50/hr").category).not.toBe("creative");
  expect(parseGigPosting("post a gig: need makeup class help in Brooklyn, $50/hr").category).not.toBe("creative");
  expect(parseGigPosting("post a gig: need makeup work help in Brooklyn, $50/hr").category).not.toBe("creative");
});

test("hyphenated and open makeup spellings read as creative too", () => {
  expect(parseGigPosting("need a make-up artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("need a make up artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need make-up exam help in Brooklyn, $50/hr").category).not.toBe("creative");
});
