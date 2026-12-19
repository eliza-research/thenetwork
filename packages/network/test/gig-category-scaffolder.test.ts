import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a scaffolder gig reads as labor_moving like a roofer or tiler gig", () => {
  expect(parseGigPosting("post a gig: need a scaffolder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 scaffolders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 scaffolder, $50/hr, Brooklyn")).toMatchObject({ category: "labor_moving", slots: 1 });
  expect(parseGigPosting("post a gig: need two scaffolders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a scaffolder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for scaffolders").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three scaffolders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for scaffolders")).toMatchObject({ category: "labor_moving", slots: 3 });
  expect(parseGigPosting("post a gig: no scaffolders needed").category).toBeUndefined();
  expect(isGigCommand("Do you need two scaffolders?")).toBe(false);
});
