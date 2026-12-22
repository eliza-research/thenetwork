import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an impersonator gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need an impersonator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need impersonators in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 impersonators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two impersonators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need impersonation in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need impersonating in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an impersonator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three impersonators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no impersonators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no impersonation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no impersonating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not impersonation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not impersonating").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an impersonatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need impersonationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an impersonator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two impersonators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an impersonator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring an impersonator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring impersonators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need impersonators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for impersonators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: impersonators are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: impersonation is not needed").category).toBeUndefined();
});
