import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a foundry worker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a foundry worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 foundry workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two foundry workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a foundryworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a foundryman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 foundrymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need foundry work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundrywork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a foundry worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three foundry workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no foundry workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no foundry work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no foundry-work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not foundry work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not foundry-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not foundrywork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not foundry_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a foundryworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need foundryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a foundry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a foundry worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a foundry worker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
