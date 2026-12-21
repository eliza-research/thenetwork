import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a manuscript illuminator gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a manuscript illuminator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 manuscript illuminators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two manuscript illuminators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need manuscript illuminating in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need manuscript illumination in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a manuscript illuminator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three manuscript illuminators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no manuscript illuminators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a manuscript illuminatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an illuminator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two manuscript illuminators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a manuscript illuminator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
