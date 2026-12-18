import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bonangist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a bonangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bonangists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a bonang player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two bonang players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the requested worker still wins over a bonangist audience", () => {
  expect(parseGigPosting("post a gig: need a tutor for bonangists in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not a bonangist, in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a bare bonang or a bonangist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bonang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bonangistx in Brooklyn, $50/hr").category).toBeUndefined();
});
