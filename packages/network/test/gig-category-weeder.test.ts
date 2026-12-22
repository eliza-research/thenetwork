import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a weeder gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a weeder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need weeders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 weeders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two weeders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a weeder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring weeders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 weeders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two weeders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for weeders in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need weeding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a weeder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three weeders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two weeders").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two weeders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no weeders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no weeding needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not weeding")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: weeders are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a weeder is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a weeder isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders never required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders will never be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeders won't ever be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeding is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeding isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: weeding is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three weeders in Brooklyn aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three weeders in Brooklyn aren't needed").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three weeders in Brooklyn are needed").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a weederx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need weedingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a weed in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a weeder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need weeder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need weeding in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a weeder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two weeders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a weeder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
