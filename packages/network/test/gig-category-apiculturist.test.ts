import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an apiculturist gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need an apiculturist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need apiculturists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 apiculturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two apiculturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need apiculture in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need api-culture in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need api culture in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an apiculturist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three apiculturists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no apiculturists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no apiculture needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not apiculture")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not api-culture").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: apiculturists are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: apiculturists aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: apiculturists are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: apiculture is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: apiculture isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: api-culture is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an apiculturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need apiculturex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an api in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need culture in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an apiculturist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring an apiculturist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two apiculturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an apiculturist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, apiculturists not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: apiculturists no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: apiculturists no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, apiculturists no longer needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: apiculturists not required").category).toBeUndefined();
});
