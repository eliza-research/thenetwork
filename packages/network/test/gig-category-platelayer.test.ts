import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a platelayer gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a platelayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need platelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plate-layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need plate-layers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plate layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need plate layers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 platelayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two plate-layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a platelayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring platelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 platelayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for platelayers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need platelaying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need plate-laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need plate laying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a platelayer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three platelayers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no platelayers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no platelaying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no plate-laying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not platelaying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: platelayers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelayers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a platelayer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a plate-layer isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelaying is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: plate-laying isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelaying is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelaying not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: platelaying will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a platelayerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need platelayingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a plate in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a layer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a platelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need platelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for plate-layers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a platelayer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring platelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 platelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two platelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two platelayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a platelayer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
