import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a formworker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a formworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need formworkers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a form worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a form-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 form workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two form workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need formworking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need form-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need formwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need form-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a form worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three form workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no form workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no formworking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no form-working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no formwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not formworking").toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not form-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a formworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need formworkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a form in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a form worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a formworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two form workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a form worker?")).toBe(false);
});

test("bare-plural formworker requests supply a title", () => {
  expect(parseGigPosting("post a gig: need formworkers in Brooklyn, $50/hr").title).toBe("formworkers");
  expect(parseGigPosting("post a gig: need form workers in Brooklyn, $50/hr").title).toBe("form workers");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring a formworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring form workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need formworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need form workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for form workers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: form workers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: formworking is not needed").category).toBeUndefined();
});
