import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a guitarronist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a guitarronist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 guitarronists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a guitarron player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a guitarrón player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two guitarrón players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("guitarronist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two guitarronists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a guitarronist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no guitarronists needed").category).toBeUndefined();
  expect(isGigCommand("need a guitarronist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a guitarrón player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 guitarronists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a guitarronist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
