import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an igilist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an igilist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 igilists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need an igil player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two igil players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("igilist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two igilists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not an igilist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no igilists needed").category).toBeUndefined();
  expect(isGigCommand("need an igilist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 igilists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an igilist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
