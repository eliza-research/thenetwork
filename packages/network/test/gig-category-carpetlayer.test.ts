import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a carpet layer gig reads as labor_moving like a tiler gig", () => {
  expect(parseGigPosting("post a gig: need a carpetlayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpetlayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpet layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpet-layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 carpet layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two carpet layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need carpetlaying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need carpet-laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a carpet layer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three carpet layers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpet layers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpetlaying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no carpet laying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not carpet laying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not carpet-laying").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a carpetlayerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need carpet layingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a carpet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a layer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a carpet layer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a carpetlayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two carpet layers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a carpet layer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
