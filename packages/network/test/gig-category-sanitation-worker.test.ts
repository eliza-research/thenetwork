import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sanitation worker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a sanitation worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a sanitation-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 sanitation workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two sanitation-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a sanitation worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring sanitation workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 sanitation workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two sanitation workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for sanitation workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sanitation-working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sanitation worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sanitation workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sanitation workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sanitation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sanitation-working needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not sanitation work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: sanitation workers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a sanitation worker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a sanitation-worker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation workers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation-working isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sanitation work is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sanitation workerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sanitationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a sanitation worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need sanitation workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for sanitation-workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a sanitation worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring sanitation workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 sanitation workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two sanitation workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sanitation workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sanitation worker?")).toBe(false);
});

test("audience-only sanitation workers do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two sanitation workers").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("audience sanitation workers with a determiner do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for the sanitation workers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for our sanitation workers").category).toBeUndefined();
});
