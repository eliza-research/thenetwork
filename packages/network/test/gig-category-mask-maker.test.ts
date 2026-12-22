import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mask maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a mask maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mask makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mask-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mask-makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a maskmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mask makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mask-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a mask maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring mask makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 mask makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two mask makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for mask makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mask making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mask-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need maskmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mask maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mask makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mask makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mask making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mask-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not mask making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: mask makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a mask maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a mask-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask makers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mask making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mask makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mask makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mask in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mask maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need mask makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for mask-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a mask maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring mask makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 mask makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two mask makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mask makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mask maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
