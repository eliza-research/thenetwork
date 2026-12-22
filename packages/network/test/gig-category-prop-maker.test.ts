import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a prop maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a prop maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need prop makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a prop-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a propmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 prop makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two prop-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need prop making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need prop-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need propmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a prop maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three prop makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no prop makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no prop making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not prop-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: a prop maker is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: prop makers are not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: prop makers aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: prop makers are no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: prop making is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: prop-making isn't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: propmaking is no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a prop makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need prop makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a prop in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a prop maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need prop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for prop-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a prop maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring prop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 prop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two prop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two prop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a prop maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, prop makers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: prop makers no longer required").category).toBeUndefined();
});
