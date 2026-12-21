import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a colorist gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a colorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 colorists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two colorists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need color grading in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a colorist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three colorists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no colorists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coloristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need color in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need grading in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two colorists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a colorist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("British colourist/colour grading forms are creative (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a colourist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 colourists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need colour grading in Brooklyn, $50/hr").category).toBe("creative");
});
