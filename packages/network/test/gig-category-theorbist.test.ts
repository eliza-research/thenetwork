import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a theorbist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a theorbist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 theorbists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a theorbo player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused theorbist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two theorbists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a theorbist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a theorbist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no theorbists needed").category).toBeUndefined();
  expect(isGigCommand("need a theorbist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 theorbists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a theorbist?")).toBe(false);
  expect(isGigCommand("We don't need a theorbist in Brooklyn, $50/hr")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
