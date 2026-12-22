import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sandhog gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a sandhog in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sandhogs in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a sand-hog in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sand-hogs in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a sand hog in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sand hogs in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 sandhogs in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two sand-hogs in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a sandhog in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring sandhogs in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 sandhogs in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for sandhogs in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sandhogging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sand-hogging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sand hogging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sandhog")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sandhogs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sandhogs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sandhogging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sand-hogging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not sandhogging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: sandhogs are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sandhogs aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sandhogs are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a sandhog is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a sand-hog isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sandhogging is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sand-hogging isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: sandhogging is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sandhogx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sandhoggingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sand in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hog in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a sandhog in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need sandhogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for sand-hogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a sandhog in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring sandhogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 sandhogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two sandhogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sandhogs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sandhog?")).toBe(false);
});

test("sandhogs named as the audience do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper to help three sandhogs in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: looking for three sandhogs in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
