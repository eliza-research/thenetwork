import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a keycutter gig reads as labor_moving like a locksmith gig", () => {
  expect(parseGigPosting("post a gig: need a keycutter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 keycutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two keycutters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a keycutter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three keycutters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no keycutters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a keycutterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two keycutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a keycutter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("key cutting activity form is labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need key cutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need keycutting help in Brooklyn, $50/hr").category).toBe("labor_moving");
});
