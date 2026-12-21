import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trapper gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a trapper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 trappers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two trappers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need trapping in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trapper work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trapper-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trapper working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trapperwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trapper_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a trapper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three trappers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no trappers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no trapping needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no trapper work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not trapping")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not trapper work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not trapper-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not trapperwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not trapper_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a trapperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need trappingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a trap in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a trapper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two trappers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a trapper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
