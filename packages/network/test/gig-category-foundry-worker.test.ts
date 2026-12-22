import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a foundry worker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a foundry worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a foundry-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 foundry workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two foundry-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need foundry work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need foundry-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a foundry worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three foundry workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no foundry workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no foundry work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not foundry work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: foundry workers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: foundry workers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: foundry workers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a foundry worker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: foundry work is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: foundry-work isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: foundry-work is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a foundry workerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need foundry workx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a foundry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a foundry worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for foundry-workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a foundry worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two foundry workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a foundry worker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
