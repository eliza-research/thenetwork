import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mezzo-soprano gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a mezzo-soprano in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mezzo soprano in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mezzosoprano in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mezzo-sopranos in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("mezzo-soprano counts, start commands, and refusals are read", () => {
  expect(parseGigPosting("post a gig: need 2 mezzo-sopranos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mezzo sopranos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a mezzo-soprano in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a mezzosoprano in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 mezzo-sopranos in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mezzo-soprano?")).toBe(false);
  expect(parseGigPosting("post a gig: not two mezzo-sopranos, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no mezzo-sopranos needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for mezzo-sopranos").category).toBe("tutoring");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
