import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trail builder gig reads as labor_moving like a groundskeeper gig", () => {
  expect(parseGigPosting("post a gig: need a trail builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trail builders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a trail-builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trail-builders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 trail builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two trail-builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a trail builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring trail builders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 trail builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two trail builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for trail builders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trail building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trail-building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a trail builder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three trail builders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no trail builders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no trail building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no trail-building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not trail building")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: trail builders are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a trail builder is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a trail-builder isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail builders won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail building is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail-building isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trail building is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a trail builderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need trail buildingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a trail in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a builder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a trail builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for trail-builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a trail builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a trail builder?")).toBe(false);
});

test("one-word trailbuilder spelling reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a trailbuilder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trailbuilders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: trailbuilders are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: trailbuilding is not required").category).toBeUndefined();
});

test("spelled-out counts and one-word forms are gig commands for trail builders", () => {
  expect(isGigCommand("hiring two trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two trail builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a trailbuilder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need trailbuilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring trailbuilders in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
