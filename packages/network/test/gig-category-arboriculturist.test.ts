import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an arboriculturist gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need an arboriculturist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 arboriculturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two arboriculturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need arboriculture in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need arboriculture work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need arboriculture-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need arboriculture_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need arboricultural work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need arboriculturist work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an arboriculturist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three arboriculturists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no arboriculturists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no arboriculture work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no arboriculturist work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not arboriculture work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not arboricultural-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an arboriculturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need arboriculturex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an arbor in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an arboriculturist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two arboriculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an arboriculturist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
