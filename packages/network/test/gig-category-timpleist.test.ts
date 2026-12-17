import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a timpleist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a timpleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 timpleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a timple player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two timple players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("timpleist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two timpleists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a timpleist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no timpleists needed").category).toBeUndefined();
  expect(isGigCommand("need a timpleist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 timpleists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a timpleist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
