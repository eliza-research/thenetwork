import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a violin maker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a violin maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need violin makers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a violin-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a violinmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 violin makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two violin makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need violin making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need violin-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need violinmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a violin maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three violin makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no violin makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no violin making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no violin-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not violin making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not violin-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a violin makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need violin makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a violin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a violin maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a violin-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two violin makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a violin maker?")).toBe(false);
});

test("hiring, bare-plural and postposed-refusal violin maker forms", () => {
  expect(isGigCommand("hiring a violin maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring violin makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need violin makers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: violin makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: violin making is not needed").category).toBeUndefined();
});

test("we-need bare-plural and counted hiring violin maker forms", () => {
  expect(isGigCommand("we need violin makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 violin makers in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
