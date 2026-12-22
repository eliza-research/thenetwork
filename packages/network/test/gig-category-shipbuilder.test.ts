import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shipbuilder gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a shipbuilder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shipbuilders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ship builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ship-builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ship builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ship builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need shipbuilding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ship building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ship-building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ship builder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ship builders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ship builders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shipbuilding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ship building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ship building")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ship-building").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a shipbuilderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ship buildingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ship in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a builder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ship builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a shipbuilder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ship builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ship builder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare-plural shipbuilder requests start a gig", () => {
  expect(isGigCommand("need shipbuilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for ship builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring shipbuilders in Brooklyn, $50/hr")).toBe(true);
});
