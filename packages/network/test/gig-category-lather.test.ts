import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lather gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a lather in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need lathers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a metal lather in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lathers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two lathers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need lathing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lather")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lathers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lathers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lathing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not lathing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a latherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need lathingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lath in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a lather in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lather?")).toBe(false);
});

test("hiring and postposed-refusal lather forms", () => {
  expect(isGigCommand("hiring a lather in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring lathers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: lathers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lathing is not needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
