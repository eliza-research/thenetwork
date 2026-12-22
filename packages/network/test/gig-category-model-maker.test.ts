import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a model maker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a model maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need model makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a model-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need model-makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a modelmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 model makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two model-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a model maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring model makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 model makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two model makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for model makers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need model making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need model-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need modelmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a model maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three model makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no model makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no model making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no model-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not model making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: model makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a model maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a model-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model makers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: model making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a model makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need model makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a model in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a model maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need model makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for model-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a model maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring model makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 model makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two model makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two model makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a model maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("audience-only model makers do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for two model makers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for the model makers").category).toBeUndefined();
});
