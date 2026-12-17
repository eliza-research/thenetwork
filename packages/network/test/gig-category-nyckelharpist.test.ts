import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a nyckelharpist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a nyckelharpist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 nyckelharpists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two nyckelharpists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("nyckelharpist start, counted, and refused forms", () => {
  expect(isGigCommand("need a nyckelharpist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 nyckelharpists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a nyckelharpist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a nyckelharpist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no nyckelharpists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
