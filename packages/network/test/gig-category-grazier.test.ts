import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a grazier gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a grazier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 graziers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two graziers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need grazing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazingwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazier work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazier-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a grazier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three graziers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no graziers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no grazing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no grazing work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not grazing work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not grazing-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not grazingwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not grazing_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need grazing table setup in Brooklyn, $50/hr").category).not.toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a grazing board stylist in Brooklyn, $50/hr").category).not.toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing tables in Brooklyn, $50/hr").category).not.toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing boards in Brooklyn, $50/hr").category).not.toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grazing platters in Brooklyn, $50/hr").category).not.toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a grazierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need grazingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need graze in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a grazier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two graziers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a grazier?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
