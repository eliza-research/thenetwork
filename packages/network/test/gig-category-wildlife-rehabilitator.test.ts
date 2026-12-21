import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wildlife rehabilitator gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a wildlife rehabilitator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wildlife rehabilitators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wildlife rehabilitators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need wildlife rehabilitation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife-rehabilitation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife_rehabilitation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildliferehabilitation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife rehabilitator work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife-rehabilitator-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife rehabilitator working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildliferehabilitatorwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife rehab in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wildlife-rehab in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wildlife rehabilitator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wildlife rehabilitators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wildlife rehabilitators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wildlife rehabilitation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wildlife rehabilitator work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not wildlife rehabilitation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not wildlife-rehabilitation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not wildliferehabilitation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not wildlife_rehabilitation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no wildlife rehab needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not wildlife rehab")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need wildlife rehabx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wildlife rehabilitatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wildlife rehabilitationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wildlife in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a rehabilitator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a wildlife rehabilitator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two wildlife rehabilitators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wildlife rehabilitator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
