import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ajaengist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an ajaengist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ajaengists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ajaengists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted ajaengists start a gig and a refused ajaengist does not supply the category", () => {
  expect(isGigCommand("need 2 ajaengists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ajaengists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two ajaengists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not an ajaengist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no ajaengists needed").category).toBeUndefined();
});

test("a bare ajaeng or an ajaengist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an ajaeng in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ajaengistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
