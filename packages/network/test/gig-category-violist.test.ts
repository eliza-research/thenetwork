import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a violist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a violist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 violists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need violists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted violist requests start a gig and read as slots, digit or spelled", () => {
  expect(isGigCommand("need a violist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 violists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two violists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 violists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need two freelance violists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a violist in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a refused violist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a violist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two violists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no violists needed").category).toBeUndefined();
});

test("questions and prices are not violist gig requests or headcounts", () => {
  expect(isGigCommand("Need a violist?")).toBe(false);
  expect(isGigCommand("Do you need two violists?")).toBe(false);
  expect(parseGigPosting("post a gig: $75 violist in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 violists in Brooklyn").slots).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
