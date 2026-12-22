import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a guitar maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a guitar maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need guitar makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a guitar-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need guitar-makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 guitar makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two guitar-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a guitar maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring guitar makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 guitar makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for guitar makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need guitar making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need guitar-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a guitar maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three guitar makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no guitar makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no guitar making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no guitar-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not guitar making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: guitar makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: guitar makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: guitar makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a guitar maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a guitar-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: guitar making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: guitar-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: guitar making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a guitar makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need guitar makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a guitar in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a guitar maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need guitar makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for guitar-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a guitar maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring guitar makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 guitar makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two guitar makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two guitar makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a guitar maker?")).toBe(false);
});

test("guitar makers named as the audience do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper to help three guitar makers in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: looking for three guitar makers in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});
