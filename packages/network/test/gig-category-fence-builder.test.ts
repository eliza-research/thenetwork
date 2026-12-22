import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fence builder gig reads as labor_moving like a tiler gig", () => {
  expect(parseGigPosting("post a gig: need a fence builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a fence-builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a fence_builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 fence builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two fence builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need fence building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fence-building work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fence_building_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need fence builder work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fence builder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fence builders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fence builders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fence building work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fence-builder work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fence building work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a fence builderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fence buildingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fence in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fencing in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fence builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a fence-builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fence builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fence builder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
