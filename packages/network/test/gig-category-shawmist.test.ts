import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shawmist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a shawmist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 shawmists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a shawm in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused shawmist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two shawmists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a shawmist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a shawmist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no shawmists needed").category).toBeUndefined();
  expect(isGigCommand("need a shawmist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 shawmists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shawmist?")).toBe(false);
  expect(isGigCommand("We don't need a shawmist in Brooklyn, $50/hr")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
