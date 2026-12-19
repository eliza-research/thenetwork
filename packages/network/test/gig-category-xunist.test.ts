import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a xunist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a xunist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 xunists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, singular-start and refused xunist forms follow the gig role pattern", () => {
  expect(parseGigPosting("post a gig: need two xunists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need a xunist in Brooklyn, $50/hr")).toMatchObject({ category: "creative", title: "xunist" });
  expect(isGigCommand("need a xunist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two xunists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two xunists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a xunist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no xunists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three xunists").slots).toBeUndefined();
});
